import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { planSyncWorkspace, syncWorkspace, uploadWorkspace } from '../index.js'
import { readZip } from '../lib/zip.js'

const root = await mkdtemp(join(tmpdir(), 'dsh-sync-deliverables-'))
const sourceHome = join(root, 'source-home')
const targetHome = join(root, 'target-home')
const sourceWs = join(root, 'source-workspace')
const targetWs = join(root, 'target-workspace')
const syncFolder = join(root, 'sync-folder')
const externalDir = join(root, 'external-project')
await mkdir(sourceWs, { recursive: true })
await mkdir(targetWs, { recursive: true })
await mkdir(syncFolder, { recursive: true })
await mkdir(externalDir, { recursive: true })

const id = 'session-deliv-test'
const probeId = 'session-target-probe'
const now = Date.now()
const insideName = '海底扫测服务技术标（响应方案）.docx'
const externalName = '成果表.xlsx'
const sourceInside = join(sourceWs, insideName)
const sourceExternal = join(externalDir, externalName)
await writeFile(sourceInside, 'docx-v1')
await writeFile(sourceExternal, 'xlsx-v1')

function makeEnv(homeDir, wsPath, title, environmentId = 'env-test') {
  const sessionsDir = join(homeDir, 'sessions')
  const store = new Map()
  async function writeLog(entry) {
    const lines = [JSON.stringify(entry.header), ...entry.events.map((e) => JSON.stringify(e))]
    await mkdir(sessionsDir, { recursive: true })
    await writeFile(entry.path, lines.join('\n') + '\n')
  }
  async function readEvents(entry) {
    const text = await readFile(entry.path, 'utf8')
    return text.split('\n').filter((line) => line.trim() !== '').slice(1).map((line) => JSON.parse(line))
  }
  const persistence = {
    async list() { return [...store.values()].map((s) => ({ header: s.header })) },
    async stat(sessionId) {
      const s = store.get(sessionId)
      return s ? { header: s.header, formatStatus: 'current', location: { path: s.path } } : undefined
    },
    async open(sessionId, mode) {
      if (mode !== 'read') throw new Error('mock only supports read opens')
      const s = store.get(sessionId)
      if (!s) throw new Error('no such session: ' + sessionId)
      return {
        inheritedEventCount: s.inheritedEventCount ?? 0,
        async read(offset, limit) { return (await readEvents(s)).slice(offset, offset + limit) },
        async close() {},
      }
    },
    async create(header, opts = {}) {
      const entry = {
        header: { ...header, type: 'session' },
        events: [],
        inheritedEventCount: opts.inheritedEventCount ?? 0,
        path: join(sessionsDir, `${header.id}.jsonl`),
      }
      store.set(header.id, entry)
      return {
        async append(events) { entry.events.push(...events) },
        async flush() { await writeLog(entry) },
        async close() {},
      }
    },
  }
  const live = new Map()
  const ws = {
    // DSH 0.4 workspace shape: no `path`; the main directory lives on its
    // default environment and is read through workspaceRegistry.environments.
    id: 'ws-test', defaultEnvironmentId: environmentId, title, sessionIds: [],
    async attachSession(sessionId) { if (!ws.sessionIds.includes(sessionId)) ws.sessionIds.push(sessionId) },
  }
  const ctx = {
    get(name) {
      if (name === 'workspaceRegistry') {
        return {
          list: async () => [ws],
          get: () => ws,
          environments: {
            mainDirectory(id) {
              assert.equal(id, ws.defaultEnvironmentId)
              return wsPath
            },
          },
        }
      }
      if (name === 'sessionPersistence') return persistence
      if (name === 'sessions') return live
      if (name === 'attachments') return { root: join(homeDir, 'attachments', 'v1') }
      if (name === 'sessionProjectionCache') return { async put() {}, requireTable() { return { delete: async () => {} } } }
      return undefined
    },
  }
  return { ctx, ws, rootPath: wsPath, store, persistence, sessionsDir, writeLog, readEvents }
}

function seed(env, sessionEvents) {
  const events = [
    { type: 'session/title', time: now, data: { title: '标书编辑', messageSeqs: [], source: { kind: 'user' } } },
    { type: 'environment/change', time: now, data: { id: env.ws.defaultEnvironmentId } },
    ...sessionEvents,
  ].map((event, index) => ({ ...event, seq: index }))
  const entry = {
    header: { type: 'session', version: 4, id, createdAt: now - 1000, cwd: env.rootPath, isSeeded: false, delegationDepth: 0 },
    events,
    inheritedEventCount: 0,
    path: join(env.sessionsDir, `${id}.jsonl`),
  }
  env.store.set(id, entry)
  env.ws.sessionIds = [id]
  return entry
}

async function configure(homeDir) {
  await mkdir(join(homeDir, 'sync-folder'), { recursive: true })
  await writeFile(join(homeDir, 'sync-folder', 'config.json'), JSON.stringify({ folder: syncFolder }, null, 2))
}

function displayedPaths(events) {
  const out = []
  for (const event of events) {
    if (event.type !== 'deliverables/presented') continue
    for (const file of event.data.files ?? []) out.push(file.path)
  }
  return out
}

let exitCode = 0
try {
  const src = makeEnv(sourceHome, sourceWs, '源工作区', 'env-source')
  const tgt = makeEnv(targetHome, targetWs, '源工作区')
  tgt.ws.sessionIds = [probeId]
  const session = seed(src, [
    {
      type: 'user/message', time: now + 1, surfaceOp: 'append',
      data: { role: 'user', source: { kind: 'user' }, id: 'u1', content: [{ type: 'text', text: '生成标书' }] },
    },
    {
      type: 'assistant/message', time: now + 2, surfaceOp: 'append',
      data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '已完成' }] } },
    },
    {
      type: 'deliverables/presented', time: now + 3,
      data: {
        turn: 1, callId: 'call-deliv',
        files: [
          { path: sourceInside, description: 'Word 定稿' },
          { path: sourceExternal, description: '成果表' },
        ],
      },
    },
  ])
  await src.writeLog(session)

  await configure(sourceHome)
  await configure(targetHome)
  process.env.DSH_HOME = sourceHome
  const uploaded = await uploadWorkspace(src.ctx, id, [id], true)
  assert.equal(uploaded.ok, true, JSON.stringify(uploaded))
  assert.equal(uploaded.sessionCount, 1)
  assert.equal(uploaded.deliverableCount, 2)
  assert.equal(uploaded.missingDeliverableCount, 0)
  assert.equal(uploaded.workspace.path, sourceWs)
  assert.equal(uploaded.fileName, 'DSHsync_source-workspace.zip')
  const zipPath = join(syncFolder, uploaded.fileName)
  const entries = readZip(await readFile(zipPath))
  const manifest = JSON.parse(entries.get('dsh-sync.json').toString('utf8'))
  assert.equal(manifest.workspace.path, sourceWs)
  assert.equal(manifest.workspace.title, '源工作区')
  assert.equal(manifest.deliverables.length, 2)
  const insideItem = manifest.deliverables.find((x) => x.path === insideName)
  const externalItem = manifest.deliverables.find((x) => x.path === `deliverables-sync/${id}/${externalName}`)
  assert.ok(insideItem && externalItem, JSON.stringify(manifest.deliverables))
  assert.equal(entries.get(insideItem.entry).toString(), 'docx-v1')
  assert.equal(entries.get(externalItem.entry).toString(), 'xlsx-v1')

  process.env.DSH_HOME = targetHome
  const plan = await planSyncWorkspace(tgt.ctx, probeId)
  assert.equal(plan.ok, true, JSON.stringify(plan))
  assert.deepEqual(plan.skippedPackages, [])
  assert.equal(plan.workspace.path, targetWs)
  assert.equal(plan.items[0].action, 'create')
  assert.equal(plan.items[0].deliverableCount, 2)

  const first = await syncWorkspace(tgt.ctx, probeId, [{ file: uploaded.fileName, id }])
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(first.workspace.path, targetWs)
  const firstPack = first.processed[0]
  assert.deepEqual(firstPack.imported.map((x) => x.id), [id])
  assert.equal(firstPack.deliverableCount, 2)
  assert.equal(firstPack.deliverablesImported, 2)
  assert.equal(firstPack.deliverablesExisting, 0)
  assert.equal(firstPack.deleted, true)
  assert.equal(await readFile(join(targetWs, insideName), 'utf8'), 'docx-v1')
  assert.equal(await readFile(join(targetWs, 'deliverables-sync', id, externalName), 'utf8'), 'xlsx-v1')
  const targetEntry = tgt.store.get(id)
  assert.equal(targetEntry.header.cwd, targetWs)
  const targetEvents = await tgt.readEvents(targetEntry)
  assert.deepEqual(targetEvents.filter((e) => e.type === 'environment/change').map((e) => e.data.id), ['env-test'])
  assert.deepEqual(session.events.filter((e) => e.type === 'environment/change').map((e) => e.data.id), ['env-source'])
  const targetPaths = displayedPaths(targetEvents)
  assert.deepEqual(targetPaths, [join(targetWs, insideName), join(targetWs, 'deliverables-sync', id, externalName)])
  assert.equal(targetPaths.some((p) => p.includes(sourceWs) || p.includes(externalDir)), false)

  // Second upload changes one deliverable while the session conversation is
  // identical; sync must still update the file and keep a backup.
  await writeFile(sourceInside, 'docx-v2')
  process.env.DSH_HOME = sourceHome
  const session2 = seed(src, session.events.slice(2))
  await src.writeLog(session2)
  const uploaded2 = await uploadWorkspace(src.ctx, id, [id], true)
  assert.equal(uploaded2.ok, true, JSON.stringify(uploaded2))
  assert.equal(uploaded2.deliverableCount, 2)
  process.env.DSH_HOME = targetHome
  const second = await syncWorkspace(tgt.ctx, probeId, [{ file: uploaded2.fileName, id }])
  assert.equal(second.ok, true, JSON.stringify(second))
  const secondPack = second.processed[0]
  assert.deepEqual(secondPack.identical, [id])
  assert.equal(secondPack.deliverablesOverwritten, 1)
  assert.equal(secondPack.deliverablesExisting, 1)
  assert.equal(await readFile(join(targetWs, insideName), 'utf8'), 'docx-v2')
  assert.equal((secondPack.deliverableBackups ?? []).length, 1)
  assert.equal(existsSync(secondPack.deliverableBackups[0]), true)

  // Without the option, no deliverable entries are packed.
  process.env.DSH_HOME = sourceHome
  const uploaded3 = await uploadWorkspace(src.ctx, id, [id])
  assert.equal(uploaded3.ok, true)
  assert.equal(uploaded3.deliverableCount, 0)
  assert.equal(uploaded3.deliverablesRequested, false)
  const manifest3 = JSON.parse(readZip(await readFile(join(syncFolder, uploaded3.fileName))).get('dsh-sync.json').toString('utf8'))
  assert.deepEqual(manifest3.deliverables, [])

  // A renamed workspace on another machine still matches the pack by the
  // environment directory resolved for the DSH 0.4 workspace shape.
  const renamed = makeEnv(join(root, 'renamed-home'), sourceWs, '源工作区（已改名）')
  renamed.ws.sessionIds = [probeId]
  await configure(join(root, 'renamed-home'))
  process.env.DSH_HOME = join(root, 'renamed-home')
  const renamedPlan = await planSyncWorkspace(renamed.ctx, probeId)
  assert.equal(renamedPlan.ok, true, JSON.stringify(renamedPlan))
  assert.equal(renamedPlan.workspace.path, sourceWs)
  assert.deepEqual(renamedPlan.skippedPackages, [])
  assert.equal(renamedPlan.items.length, 1)
  assert.equal(renamedPlan.items[0].id, id)
  assert.equal(renamedPlan.items[0].action, 'create')

  console.log('deliverables-smoke: PASS')
} catch (error) {
  exitCode = 1
  console.error('deliverables-smoke: FAIL')
  console.error(error)
} finally {
  process.env.DSH_HOME = sourceHome
  await rm(root, { recursive: true, force: true }).catch(() => {})
}
process.exit(exitCode)
