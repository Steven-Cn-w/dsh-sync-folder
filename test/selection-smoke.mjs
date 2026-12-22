import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { planSyncWorkspace, planUploadWorkspace, syncWorkspace, uploadWorkspace } from '../index.js'
import { readZip } from '../lib/zip.js'

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')
const root = await mkdtemp(join(tmpdir(), 'dsh-sync-select-'))
const sourceHome = join(root, 'source-home')
const targetHome = join(root, 'target-home')
const workspaceDir = join(root, 'workspace')
const syncFolder = join(root, 'sync-folder')
const sourceAttachments = join(sourceHome, 'attachments', 'v1')
const targetAttachments = join(targetHome, 'attachments', 'v1')
await mkdir(workspaceDir, { recursive: true })
await mkdir(syncFolder, { recursive: true })
await mkdir(sourceAttachments, { recursive: true })
await mkdir(targetAttachments, { recursive: true })

async function writeFileInDir(pathname, buf) {
  await mkdir(join(pathname, '..'), { recursive: true })
  await writeFile(pathname, buf)
}

const imageA = Buffer.from('fake-png-A')
const imageB = Buffer.from('fake-png-B')
const hexA = sha256(imageA)
const hexB = sha256(imageB)
await writeFileInDir(join(sourceAttachments, 'objects', hexA.slice(0, 2), hexA), imageA)
await writeFileInDir(join(sourceAttachments, 'objects', hexB.slice(0, 2), hexB), imageB)

const root1 = 'session-root-a'
const root2 = 'session-root-b'
const child1 = 'session-child-a'
const targetProbe = 'session-target-probe'
const now = Date.now()

function makeStore(homeDir, titles) {
  const sessionsDir = join(homeDir, 'sessions')
  const store = new Map()
  async function writeLog(s) {
    const lines = [JSON.stringify({ ...s.header, type: 'session' }), ...s.events.map((e) => JSON.stringify(e))]
    await mkdir(sessionsDir, { recursive: true })
    await writeFile(s.path, lines.join('\n') + '\n')
  }
  async function readEvents(s) {
    const text = await readFile(s.path, 'utf8')
    const lines = text.split('\n').filter((line) => line.trim() !== '')
    return lines.slice(1).map((line) => JSON.parse(line))
  }
  const persistence = {
    async list() { return [...store.values()].map((s) => ({ header: s.header })) },
    async stat(id) {
      const s = store.get(id)
      if (!s) return undefined
      return { header: s.header, formatStatus: 'current', location: { path: s.path } }
    },
    async open(id, mode) {
      if (mode !== 'read') throw new Error('mock only supports read opens')
      const s = store.get(id)
      if (!s) throw new Error('no such session: ' + id)
      return {
        inheritedEventCount: s.inheritedEventCount ?? 0,
        async read(offset, limit) { return (await readEvents(s)).slice(offset, offset + limit) },
        async close() {},
      }
    },
    async create(header, opts = {}) {
      const id = header.id
      const s = {
        header: { ...header, type: 'session' },
        events: [],
        inheritedEventCount: opts.inheritedEventCount ?? 0,
        path: join(sessionsDir, `${id}.jsonl`),
      }
      store.set(id, s)
      return {
        async append(events) { s.events.push(...events) },
        async flush() { await writeLog(s) },
        async close() {},
      }
    },
  }
  const live = new Map()
  const ws = {
    id: 'ws-test',
    path: workspaceDir,
    title: 'Test workspace',
    sessionIds: [],
    async attachSession(id) { if (!ws.sessionIds.includes(id)) ws.sessionIds.push(id) },
  }
  const ctx = {
    get(name) {
      if (name === 'workspaceRegistry') return { list: async () => [ws], get: () => ws }
      if (name === 'sessionPersistence') return persistence
      if (name === 'sessions') return live
      if (name === 'attachments') return { root: join(homeDir, 'attachments', 'v1') }
      if (name === 'sessionProjectionCache') {
        return {
          checkpointRowsForHeader(header) {
            const title = titles.get(header.id)
            return title ? { title: { ver: 1, seq: 0, val: title } } : undefined
          },
          requireTable() { return { delete: async () => {} } },
        }
      }
      return undefined
    },
  }
  return { ctx, ws, store, writeLog, persistence, sessionsDir }
}

function seed(env, id, title, events, extra = {}) {
  const s = {
    header: { type: 'session', version: 4, id, createdAt: now + id.length, cwd: workspaceDir, ...extra },
    events: [
      { type: 'session/title', seq: 0, time: now + 10, data: { title } },
      ...events.map((event, index) => ({ ...event, seq: index + 1, time: now + 20 + index })),
    ],
    inheritedEventCount: 0,
    path: join(env.sessionsDir, `${id}.jsonl`),
  }
  env.store.set(id, s)
  return s
}

async function setup() {
  const src = makeStore(sourceHome, new Map([[root1, '主会话 A'], [root2, '主会话 B'], [child1, '子会话 A1']]))
  src.ws.sessionIds = [root1, root2]
  const s1 = seed(src, root1, '主会话 A', [{
    type: 'user/message',
    data: { content: [{ type: 'image', attachmentId: `sha256:${hexA}`, mediaType: 'image/png', name: 'a.png' }] },
  }])
  await src.writeLog(s1)
  const s2 = seed(src, root2, '主会话 B', [{
    type: 'user/message',
    data: { content: [{ type: 'image', attachmentId: `sha256:${hexB}`, mediaType: 'image/png', name: 'b.png' }] },
  }])
  await src.writeLog(s2)
  const sc = seed(src, child1, '子会话 A1', [], { origin: 'subagent', parentSession: root1, delegationDepth: 1 })
  await src.writeLog(sc)

  const tgt = makeStore(targetHome, new Map())
  tgt.ws.sessionIds = [targetProbe]
  return { src, tgt }
}

function configure(homeDir, folder) {
  return writeFile(join(homeDir, 'sync-folder', 'config.json'), JSON.stringify({ folder }, null, 2)).catch(async (error) => {
    if (error.code !== 'ENOENT') throw error
    await mkdir(join(homeDir, 'sync-folder'), { recursive: true })
    await writeFile(join(homeDir, 'sync-folder', 'config.json'), JSON.stringify({ folder }, null, 2))
  })
}

let exitCode = 0
try {
  process.env.DSH_HOME = sourceHome
  const { src, tgt } = await setup()
  await configure(sourceHome, syncFolder)
  await configure(targetHome, syncFolder)

  const planUpload = await planUploadWorkspace(src.ctx, root1)
  assert.equal(planUpload.ok, true)
  assert.deepEqual(planUpload.items.map((item) => item.id), [root1, root2, child1])
  assert.deepEqual(planUpload.items.map((item) => item.title), ['主会话 A', '主会话 B', '子会话 A1'])
  assert.equal(planUpload.items[2].parentSession, root1)

  const uploaded = await uploadWorkspace(src.ctx, root1, [root1, child1])
  assert.equal(uploaded.ok, true)
  assert.equal(uploaded.sessionCount, 2)
  assert.equal(uploaded.attachmentCount, 1)
  const zipPath = join(syncFolder, uploaded.fileName)
  const entries = readZip(await readFile(zipPath))
  const manifest = JSON.parse(entries.get('dsh-sync.json').toString('utf8'))
  assert.deepEqual(manifest.sessions.map((s) => s.id), [root1, child1])
  assert.deepEqual(manifest.attachments.map((a) => a.attachmentId), [`sha256:${hexA}`])

  process.env.DSH_HOME = targetHome
  const planSync = await planSyncWorkspace(tgt.ctx, targetProbe)
  assert.equal(planSync.ok, true)
  assert.deepEqual(planSync.skippedPackages, [])
  assert.deepEqual(planSync.items.map((item) => item.id), [root1, child1])
  assert.deepEqual(planSync.items.map((item) => item.action), ['create', 'create'])
  assert.deepEqual(planSync.items.map((item) => item.title), ['主会话 A', '子会话 A1'])

  const first = await syncWorkspace(tgt.ctx, targetProbe, [{ file: uploaded.fileName, id: root1 }])
  assert.equal(first.ok, true)
  assert.equal(first.processed.length, 1)
  assert.deepEqual(first.processed[0].imported.map((x) => x.id), [root1])
  assert.equal(first.processed[0].unselectedCount, 1)
  assert.equal(first.processed[0].deleted, false)
  assert.equal(existsSync(zipPath), true)
  assert.equal(tgt.store.has(root1), true)
  assert.equal(tgt.store.has(child1), false)
  assert.equal(existsSync(join(targetAttachments, 'objects', hexA.slice(0, 2), hexA)), true)
  assert.equal(existsSync(join(targetAttachments, 'objects', hexB.slice(0, 2), hexB)), false)

  const planAgain = await planSyncWorkspace(tgt.ctx, targetProbe)
  assert.deepEqual(planAgain.items.map((item) => [item.id, item.action]), [[root1, 'identical'], [child1, 'create']])

  const second = await syncWorkspace(tgt.ctx, targetProbe, [
    { file: uploaded.fileName, id: root1 },
    { file: uploaded.fileName, id: child1 },
  ])
  assert.equal(second.ok, true)
  assert.deepEqual(second.processed[0].identical, [root1])
  assert.deepEqual(second.processed[0].imported.map((x) => x.id), [child1])
  assert.equal(second.processed[0].unselectedCount, 0)
  assert.equal(second.processed[0].deleted, true)
  assert.equal(existsSync(zipPath), false)
  assert.equal(tgt.store.has(child1), true)

  console.log('selection-smoke: PASS')
} catch (error) {
  exitCode = 1
  console.error('selection-smoke: FAIL')
  console.error(error)
} finally {
  process.env.DSH_HOME = sourceHome
  await rm(root, { recursive: true, force: true }).catch(() => {})
}
process.exit(exitCode)
