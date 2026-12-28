import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { planSyncWorkspace, syncWorkspace, uploadWorkspace } from '../index.js'

const root = await mkdtemp(join(tmpdir(), 'dsh-sync-env-'))
const sourceWs = join(root, 'source-ws')
const targetWs = join(root, 'target-ws')
await mkdir(sourceWs, { recursive: true })
await mkdir(targetWs, { recursive: true })

const probeId = 'session-env-probe'
const now = Date.now()
const title = '环境迁移工作区'

function makeEnv(homeDir, wsPath, { environmentId, legacy = false }) {
  const sessionsDir = join(homeDir, 'sessions')
  const store = new Map()
  const cachePuts = []
  async function writeLog(entry) {
    const lines = [JSON.stringify(entry.header), ...entry.events.map((e) => JSON.stringify(e))]
    await mkdir(sessionsDir, { recursive: true })
    await writeFile(entry.path, lines.join('\n') + '\n')
  }
  async function readEvents(id) {
    const text = await readFile(store.get(id).path, 'utf8')
    return text.split('\n').filter((line) => line.trim() !== '').slice(1).map((line) => JSON.parse(line))
  }
  const persistence = {
    async list() { return [...store.values()].map((s) => ({ header: s.header })) },
    async stat(id) {
      const s = store.get(id)
      return s ? { header: s.header, formatStatus: 'current', location: { path: s.path } } : undefined
    },
    async open(id, mode) {
      if (mode !== 'read') throw new Error('mock only supports read')
      const s = store.get(id)
      if (!s) throw new Error('missing ' + id)
      return {
        inheritedEventCount: s.inheritedEventCount ?? 0,
        async read(offset, limit) { return (await readEvents(id)).slice(offset, offset + limit) },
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
  const ws = legacy
    ? { id: 'ws-legacy', title, path: wsPath, sessionIds: [probeId], async attachSession() {} }
    : {
        id: 'ws-040', title, defaultEnvironmentId: environmentId, sessionIds: [probeId],
        async attachSession(sessionId) { if (!ws.sessionIds.includes(sessionId)) ws.sessionIds.push(sessionId) },
      }
  const registry = {
    list: async () => [ws],
    get: () => ws,
    ...(legacy ? {} : { environments: { mainDirectory(id) {
      assert.equal(id, ws.defaultEnvironmentId)
      return wsPath
    } } }),
  }
  const ctx = {
    get(name) {
      if (name === 'workspaceRegistry') return registry
      if (name === 'sessionPersistence') return persistence
      if (name === 'sessions') return live
      if (name === 'attachments') return { root: join(homeDir, 'attachments', 'v1') }
      if (name === 'sessionProjectionCache') return {
        checkpointRowsForHeader() { return undefined },
        async put(id, identity, rows) { cachePuts.push({ id, identity, rows }) },
        requireTable() { return { delete: async () => {} } },
      }
      return undefined
    },
  }
  return { homeDir, ctx, ws, store, cachePuts, writeLog, readEvents }
}

async function configure(homeDir, syncFolder) {
  await mkdir(join(homeDir, 'sync-folder'), { recursive: true })
  await writeFile(join(homeDir, 'sync-folder', 'config.json'), JSON.stringify({ folder: syncFolder }, null, 2))
}

function renumber(events) {
  const out = JSON.parse(JSON.stringify(events))
  for (let i = 0; i < out.length; i += 1) out[i].seq = i
  return out
}

function titleAt(time = now - 900) {
  return { type: 'session/title', time, data: { title, messageSeqs: [], source: { kind: 'user' } } }
}
function environmentAt(id, time = now - 800) {
  return { type: 'environment/change', time, data: { id } }
}

/** One valid V4 turn: turn/start → step/start → messages → step/end → turn/end. */
function makeTurn(turn, messages, startAt) {
  const out = []
  let time = startAt
  out.push({ type: 'turn/start', time, data: { turn } })
  out.push({ type: 'step/start', time, data: { turn, step: 1 } })
  for (const message of messages) {
    time += 1
    if (message.role === 'user') {
      out.push({
        type: 'user/message', time, surfaceOp: 'append',
        data: { content: [{ type: 'text', text: message.text }], role: 'user', source: { kind: 'user' }, id: message.id },
      })
    } else {
      out.push({
        type: 'assistant/message', time, surfaceOp: 'append',
        data: {
          turn, step: 1,
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          stream: [],
          message: {
            role: 'assistant', id: `msg-${turn}-${time}-text`,
            content: [{ type: 'text', text: message.text }],
            source: { kind: 'model', provider: 'test', model: 'test' },
          },
        },
      })
    }
  }
  out.push({ type: 'step/end', time: time + 1, data: { turn, step: 1 } })
  out.push({ type: 'turn/end', time: time + 1, data: { turn, reason: { kind: 'completed' } } })
  return out
}

function user(role, text, id) { return { role, text, id } }

function seed(env, id, events) {
  const entry = {
    header: { type: 'session', version: 4, id, createdAt: now - 1000, cwd: env.ws.path ?? targetWsFor(env), isSeeded: false, delegationDepth: 0 },
    events: renumber(events),
    inheritedEventCount: 0,
    path: join(env.homeDir, 'sessions', `${id}.jsonl`),
  }
  env.store.set(id, entry)
  env.ws.attachSession(id)
  return entry
}

function targetWsFor(env) { return env === src ? sourceWs : targetWs }
let src
let tgt

async function upload(env, id, syncFolder) {
  await env.writeLog(env.store.get(id))
  await configure(env.homeDir, syncFolder)
  process.env.DSH_HOME = env.homeDir
  const uploaded = await uploadWorkspace(env.ctx, id, [id], false)
  assert.equal(uploaded.ok, true, JSON.stringify(uploaded))
  return uploaded
}

async function sync(env, uploaded, id, syncFolder) {
  await configure(env.homeDir, syncFolder)
  process.env.DSH_HOME = env.homeDir
  return syncWorkspace(env.ctx, probeId, [{ file: uploaded.fileName, id }])
}

function envIds(events) {
  return events.filter((e) => e.type === 'environment/change').map((e) => e.data.id)
}
function userTexts(events) {
  return events.filter((e) => e.type === 'user/message').map((e) => e.data.content[0].text)
}

let exitCode = 0
try {
  src = makeEnv(join(root, 'src-home'), sourceWs, { environmentId: 'env-source' })
  tgt = makeEnv(join(root, 'tgt-home'), targetWs, { environmentId: 'env-target' })

  // 1) New session: the pack carries the source machine's saved-environment id;
  // the imported log must follow the receiving workspace's environment.
  {
    const id = 'session-env-create'
    const folder = join(root, 'sync-create')
    const sourceEvents = [titleAt(), environmentAt('env-source'), ...makeTurn(1, [user('user', 'create-env', 'u-create'), user('assistant', 'created', null)], now + 10)]
    seed(src, id, sourceEvents)
    const uploaded = await upload(src, id, folder)
    const result = await sync(tgt, uploaded, id, folder)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.deepEqual(result.processed[0].imported.map((x) => x.id), [id], JSON.stringify(result.processed[0]))
    assert.deepEqual(envIds(await tgt.readEvents(id)), ['env-target'])
    assert.deepEqual(envIds(await src.readEvents(id)), ['env-source'], 'upload must not rewrite the source log')
  }

  // 2) Merge using the pack as primary: its normalized environment event is
  // the one that becomes the merged log's event. Here the pack branch is older
  // than the local branch, so choosing pack as primary is the lower-cost plan.
  {
    const id = 'session-env-merge-pack-primary'
    const folder = join(root, 'sync-merge-pack')
    const prefixBase = [titleAt(), ...makeTurn(1, [user('user', 'prefix-user', 'u-prefix'), user('assistant', 'prefix-assistant', null)], now + 10)]
    const sourceEvents = [
      ...prefixBase.slice(0, 1), environmentAt('env-source'), ...prefixBase.slice(1),
      ...makeTurn(2, [user('user', 'pack-branch-user', 'u-pack'), user('assistant', 'pack-branch-assistant', null)], now + 30),
    ]
    const localEvents = [
      ...prefixBase.slice(0, 1), environmentAt('env-target'), ...prefixBase.slice(1),
      ...makeTurn(2, [user('user', 'local-branch-user', 'u-local'), user('assistant', 'local-branch-assistant', null)], now + 50),
    ]
    seed(src, id, sourceEvents)
    seed(tgt, id, localEvents)
    await tgt.writeLog(tgt.store.get(id))
    const uploaded = await upload(src, id, folder)
    await configure(tgt.homeDir, folder)
    process.env.DSH_HOME = tgt.homeDir
    const plan = await planSyncWorkspace(tgt.ctx, probeId)
    assert.ok(plan.items.some((x) => x.id === id && x.action === 'merge'), JSON.stringify(plan.items))
    const result = await sync(tgt, uploaded, id, folder)
    assert.equal(result.processed[0].merged.length, 1, JSON.stringify(result.processed[0]))
    const merged = await tgt.readEvents(id)
    assert.deepEqual(envIds(merged), ['env-target'], 'pack-primary merge must not keep the source environment id')
    assert.deepEqual(userTexts(merged), ['prefix-user', 'pack-branch-user', 'local-branch-user'])
    assert.deepEqual(envIds(await src.readEvents(id)), ['env-source'])
  }

  // 3) Merge using the local log as primary: a session that explicitly follows
  // another local saved environment keeps that environment (not the workspace
  // default), and the imported branch is normalized to the same id.
  {
    const id = 'session-env-merge-local-primary'
    const folder = join(root, 'sync-merge-local')
    const prefixBase = [titleAt(), ...makeTurn(1, [user('user', 'prefix-user', 'u-prefix'), user('assistant', 'prefix-assistant', null)], now + 10)]
    const sourceEvents = [
      ...prefixBase.slice(0, 1), environmentAt('env-source'), ...prefixBase.slice(1),
      ...makeTurn(2, [user('user', 'pack-late-user', 'u-pack-late'), user('assistant', 'pack-late-assistant', null)], now + 50),
    ]
    const localEvents = [
      ...prefixBase.slice(0, 1), environmentAt('env-custom-local'), ...prefixBase.slice(1),
      ...makeTurn(2, [user('user', 'local-early-user', 'u-local-early'), user('assistant', 'local-early-assistant', null)], now + 20),
    ]
    seed(src, id, sourceEvents)
    seed(tgt, id, localEvents)
    await tgt.writeLog(tgt.store.get(id))
    const uploaded = await upload(src, id, folder)
    const result = await sync(tgt, uploaded, id, folder)
    assert.equal(result.processed[0].merged.length, 1, JSON.stringify(result.processed[0]))
    const merged = await tgt.readEvents(id)
    assert.deepEqual(envIds(merged), ['env-custom-local'])
    assert.deepEqual(userTexts(merged), ['prefix-user', 'local-early-user', 'pack-late-user'])
    assert.ok(tgt.cachePuts.some((x) => x.id === id), 'merge refreshed the projection cache')
  }

  // 4) Overwrite when local is a raw prefix of the normalized pack. Without
  // normalization the old env-event at the front would also cause overwrite,
  // so this additionally checks the written event id.
  {
    const id = 'session-env-overwrite'
    const folder = join(root, 'sync-overwrite')
    const prefixBase = [titleAt(), ...makeTurn(1, [user('user', 'prefix-user', 'u-prefix'), user('assistant', 'prefix-assistant', null)], now + 10)]
    const localEvents = [...prefixBase.slice(0, 1), environmentAt('env-target'), ...prefixBase.slice(1)]
    const sourceEvents = [
      ...prefixBase.slice(0, 1), environmentAt('env-source'), ...prefixBase.slice(1),
      ...makeTurn(2, [user('user', 'overwrite-new-user', 'u-overwrite'), user('assistant', 'overwrite-assistant', null)], now + 30),
    ]
    seed(src, id, sourceEvents)
    seed(tgt, id, localEvents)
    await tgt.writeLog(tgt.store.get(id))
    const uploaded = await upload(src, id, folder)
    const result = await sync(tgt, uploaded, id, folder)
    assert.equal(result.processed[0].overwritten.length, 1, JSON.stringify(result.processed[0]))
    const overwritten = await tgt.readEvents(id)
    assert.deepEqual(envIds(overwritten), ['env-target'])
    assert.deepEqual(userTexts(overwritten), ['prefix-user', 'overwrite-new-user'])
  }

  // 5) A pre-0.4 receiver has no environment registry and cannot interpret the
  // event. Refuse before writing anything rather than creating a broken log.
  {
    const legacyTarget = makeEnv(join(root, 'legacy-target-home'), targetWs, { legacy: true })
    const id = 'session-env-legacy-target'
    const folder = join(root, 'sync-legacy')
    const sourceEvents = [titleAt(), environmentAt('env-source'), ...makeTurn(1, [user('user', 'legacy-refused', 'u-legacy'), user('assistant', 'nope', null)], now + 10)]
    seed(src, id, sourceEvents)
    const uploaded = await upload(src, id, folder)
    await configure(legacyTarget.homeDir, folder)
    process.env.DSH_HOME = legacyTarget.homeDir
    const plan = await planSyncWorkspace(legacyTarget.ctx, probeId)
    const planned = plan.items.find((x) => x.id === id)
    assert.equal(planned?.action, 'failed', JSON.stringify(plan))
    assert.equal(planned?.selectable, false)
    assert.match(planned?.message ?? '', /environment\/change|0\.4/)
    const result = await syncWorkspace(legacyTarget.ctx, probeId, [{ file: uploaded.fileName, id }])
    assert.equal(result.processed.length, 1, JSON.stringify(result))
    assert.equal(result.processed[0].failures.length, 1, JSON.stringify(result.processed[0]))
    assert.match(result.processed[0].failures[0].reason, /environment\/change|0\.4/)
    assert.equal(legacyTarget.store.has(id), false)
    assert.equal(existsSync(join(legacyTarget.homeDir, 'sessions', `${id}.jsonl`)), false)
  }

  console.log('environment-smoke: PASS')
} catch (error) {
  exitCode = 1
  console.error('environment-smoke: FAIL')
  console.error(error)
} finally {
  if (src) process.env.DSH_HOME = src.homeDir
  await rm(root, { recursive: true, force: true }).catch(() => {})
}
process.exit(exitCode)
