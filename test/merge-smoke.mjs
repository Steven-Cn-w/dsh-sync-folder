import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { planSyncWorkspace, syncWorkspace, uploadWorkspace, mergeSessionEvents, validateMergedSessionEvents } from '../index.js'
import { readZip } from '../lib/zip.js'

const root = await mkdtemp(join(tmpdir(), 'dsh-sync-merge-'))
const workspaceDir = join(root, 'workspace')
const syncFolder = join(root, 'sync-folder')
const sourceHome = join(root, 'source-home')
const targetHome = join(root, 'target-home')
await mkdir(workspaceDir, { recursive: true })
await mkdir(syncFolder, { recursive: true })

const mergeId = 'session-merge-test'
const otherId = 'session-other-test'
const probeId = 'session-target-probe'
const now = Date.now()
const headerFor = (id) => ({ type: 'session', version: 4, id, createdAt: now - 1000, cwd: workspaceDir, isSeeded: false, delegationDepth: 0 })
const titleAt = (time, title = '合并测试会话', data = {}) => ({
  type: 'session/title', seq: 0, time, data: { title, messageSeqs: [], source: { kind: 'user' }, ...data },
})

/** Build one valid V4 turn: turn/start → step/start → messages → step/end → turn/end. */
function makeTurn(turn, messages, startAt) {
  const out = []
  let time = startAt
  out.push({ type: 'turn/start', seq: 0, time, data: { turn } })
  out.push({ type: 'step/start', seq: 0, time, data: { turn, step: 1 } })
  for (const message of messages) {
    time += 1
    if (message.role === 'user') {
      out.push({
        type: 'user/message', seq: 0, time, surfaceOp: 'append',
        data: { content: [{ type: 'text', text: message.text }], role: 'user', source: { kind: 'user' }, id: message.id },
      })
    } else if (message.role === 'assistant') {
      out.push({
        type: 'assistant/message', seq: 0, time, surfaceOp: 'append',
        data: {
          turn, step: 1,
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          stream: [],
          message: {
            role: 'assistant',
            id: `msg-${turn}-${time}-text`,
            content: [{ type: 'text', text: message.text }],
            source: { kind: 'model', provider: 'test', model: 'test' },
          },
        },
      })
    } else if (message.role === 'tool-call') {
      out.push({
        type: 'assistant/message', seq: 0, time, surfaceOp: 'append',
        data: {
          turn, step: 1,
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          stream: [],
          message: {
            role: 'assistant',
            id: `msg-${turn}-${time}-tool`,
            content: [{ type: 'tool-call', id: message.id, name: message.name ?? 'dummy_tool', arguments: message.arguments ?? '{}' }],
            source: { kind: 'model', provider: 'test', model: 'test' },
          },
        },
      })
      out.push({
        type: 'tool/call', seq: 0, time, data: {
          turn, step: 1, callId: message.id, name: message.name ?? 'dummy_tool', arguments: message.arguments ?? '{}',
        },
      })
    } else if (message.role === 'tool-result') {
      out.push({
        type: 'tool/result', seq: 0, time, surfaceOp: 'append',
        data: {
          turn, step: 1,
          message: {
            role: 'tool', id: `msg-${turn}-${time}-result`, toolCallId: message.id,
            source: { kind: 'tool', callId: message.id },
            content: [{ type: 'text', text: message.text ?? 'ok' }],
          },
        },
      })
    }
  }
  out.push({ type: 'step/end', seq: 0, time: time + 1, data: { turn, step: 1 } })
  out.push({ type: 'turn/end', seq: 0, time: time + 1, data: { turn, reason: { kind: 'completed' } } })
  return out
}

function renumber(events) {
  const out = JSON.parse(JSON.stringify(events))
  for (let i = 0; i < out.length; i += 1) out[i].seq = i
  return out
}

const prefix = renumber([
  titleAt(now - 900),
  ...makeTurn(1, [
    { role: 'user', text: 'prefix-user', id: 'u-prefix' },
    { role: 'assistant', text: 'prefix-assistant' },
  ], now + 10),
])
const localEvents = renumber([
  ...prefix,
  ...makeTurn(2, [
    { role: 'user', text: 'local-branch-user', id: 'u-local' },
    { role: 'assistant', text: 'local-branch-assistant' },
  ], now + 30),
])
const packBase = [
  ...prefix,
  // A user-only turn used to disappear into the next turn and leave gaps in
  // the turn sequence. It must become its own valid merged turn.
  ...makeTurn(2, [{ role: 'user', text: 'pack-user-only', id: 'u-pack-only' }], now + 45),
  ...makeTurn(3, [
    { role: 'user', text: 'pack-branch-user', id: 'u-pack' },
    { role: 'assistant', text: 'pack-branch-assistant' },
  ], now + 50),
]
const packSeq = renumber(packBase)
const packUserSeq = packSeq.findIndex((e) => e.type === 'user/message' && e.data.id === 'u-pack')
packSeq.push({
  type: 'session/title', seq: packSeq.length, time: now + 70,
  data: { title: '合并测试会话', messageSeqs: [packUserSeq], source: { kind: 'provider', provider: 'test' } },
})
const packEvents = packSeq
const otherEvents = renumber([
  titleAt(now - 900),
  ...makeTurn(1, [{ role: 'user', text: 'other-only', id: 'u-other' }], now + 80),
])

function makeCtx(homeDir, { wsSessionIds = [] } = {}) {
  const sessionsDir = join(homeDir, 'sessions')
  const store = new Map()
  const cachePuts = []
  async function writeLog(id, header, events) {
    await mkdir(sessionsDir, { recursive: true })
    const file = join(sessionsDir, `${id}.jsonl`)
    const lines = [JSON.stringify(header), ...events.map((e) => JSON.stringify(e))]
    await writeFile(file, lines.join('\n') + '\n')
    store.set(id, { header, path: file })
  }
  async function readEvents(id) {
    const text = await readFile(store.get(id).path, 'utf8')
    const lines = text.split('\n').filter((line) => line.trim() !== '')
    return lines.slice(1).map((line) => JSON.parse(line))
  }
  const persistence = {
    async list() { return [...store.entries()].map(([id, s]) => ({ header: { ...s.header, id } })) },
    async stat(id) { const s = store.get(id); return s ? { header: s.header, formatStatus: 'current', location: { path: s.path } } : undefined },
    async open(id, mode) {
      if (mode !== 'read') throw new Error('mock only supports read')
      if (!store.has(id)) throw new Error('missing ' + id)
      return { inheritedEventCount: 0, async read(offset, limit) { return (await readEvents(id)).slice(offset, offset + limit) }, async close() {} }
    },
  }
  const live = new Map()
  const ws = { id: 'ws', path: workspaceDir, title: 'workspace', sessionIds: wsSessionIds, async attachSession() {} }
  const ctx = {
    get(name) {
      if (name === 'workspaceRegistry') return { list: async () => [ws], get: () => ws }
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
  return { ctx, store, writeLog, ws, cachePuts }
}

async function configure(homeDir) {
  await mkdir(join(homeDir, 'sync-folder'), { recursive: true })
  await writeFile(join(homeDir, 'sync-folder', 'config.json'), JSON.stringify({ folder: syncFolder }, null, 2))
}

let exitCode = 0
try {
  // Direct merge regression: tool calls get explicit tool/call and contiguous
  // turn/step coordinates, and a user-only turn stays a turn of its own.
  const toolLocal = renumber([
    ...prefix,
    ...makeTurn(2, [
      { role: 'user', text: 'local-tool-user', id: 'u-tool' },
      { role: 'tool-call', id: 'call_test_1' },
      { role: 'tool-result', id: 'call_test_1', text: 'tool-ok' },
      { role: 'assistant', text: 'local-tool-final' },
    ], now + 30),
  ])
  const toolPack = renumber([
    ...prefix,
    ...makeTurn(2, [
      { role: 'user', text: 'pack-normal', id: 'u-pack-normal' },
      { role: 'assistant', text: 'pack-normal-assistant' },
    ], now + 40),
  ])
  const toolMerged = mergeSessionEvents(toolLocal, toolPack)
  assert.equal(validateMergedSessionEvents(toolMerged), true)
  assert.deepEqual(toolMerged.filter((e) => e.type === 'turn/start').map((e) => e.data.turn), [1, 2, 3])
  const toolCall = toolMerged.find((e) => e.type === 'tool/call' && e.data.callId === 'call_test_1')
  assert.ok(toolCall, 'tool/call emitted for assistant tool-call block')
  assert.equal(toolCall.data.step, 1)
  const toolResult = toolMerged.find((e) => e.type === 'tool/result' && e.data.message.toolCallId === 'call_test_1')
  assert.deepEqual([toolResult.data.turn, toolResult.data.step], [toolCall.data.turn, toolCall.data.step])

  // Compaction regression: old raw messages shadowed by a compact checkpoint
  // must not be revived from the uncompacted branch (that is what bloated a
  // real session's context past its model window).
  function visibleUserTexts(events) {
    const surface = []
    for (const event of events) {
      const op = event.surfaceOp
      if (op === 'append') surface.push(event.seq)
      else if (op && op.op === 'replace') {
        const first = surface.indexOf(op.startSeq)
        const last = surface.indexOf(op.endSeq)
        if (first >= 0 && last >= first) surface.splice(first, last - first + 1, event.seq)
      }
    }
    return surface
      .map((seq) => events[seq])
      .filter((event) => event.type === 'user/message' && event.data?.source?.kind === 'user')
      .map((event) => event.data.content[0].text)
  }
  const oldLocalTurn = makeTurn(2, [
    { role: 'user', text: 'old-shadowed-user', id: 'u-old' },
    { role: 'assistant', text: 'old-shadowed-assistant' },
  ], now + 20)
  const beforeCheckpoint = renumber([...prefix, ...oldLocalTurn])
  const turn2FirstSeq = beforeCheckpoint.findIndex((e) => e.type === 'user/message' && e.data.id === 'u-old')
  const turn2LastSeq = beforeCheckpoint.length - 3
  const checkpoint = {
    type: 'user/message', seq: 0, time: now + 25,
    surfaceOp: { op: 'replace', startSeq: turn2FirstSeq, endSeq: turn2LastSeq },
    data: {
      role: 'user', id: 'checkpoint-old', source: { kind: 'compact-checkpoint', compactionId: 'test' },
      content: [{ type: 'text', text: 'old-shadowed-user and old-shadowed-assistant summary' }],
    },
  }
  const compactedLocal = renumber([
    ...beforeCheckpoint, checkpoint,
    ...makeTurn(3, [{ role: 'user', text: 'local-after-checkpoint', id: 'u-local-after' }], now + 60),
  ])
  const uncompactedPack = renumber([
    ...prefix, ...oldLocalTurn,
    ...makeTurn(3, [{ role: 'user', text: 'pack-new-after', id: 'u-pack-after' }], now + 70),
  ])
  const compactedMerged = mergeSessionEvents(compactedLocal, uncompactedPack)
  assert.equal(validateMergedSessionEvents(compactedMerged), true)
  assert.equal(compactedMerged.filter((e) => e.type === 'user/message' && e.data?.source?.kind === 'compact-checkpoint').length, 1)
  assert.deepEqual(visibleUserTexts(compactedMerged), ['prefix-user', 'local-after-checkpoint', 'pack-new-after'])
  assert.ok(compactedMerged.length < uncompactedPack.length + 30, 'shadowed old raw history was not revived')

  await configure(sourceHome)
  await configure(targetHome)
  const source = makeCtx(sourceHome, { wsSessionIds: [mergeId, otherId] })
  await source.writeLog(mergeId, headerFor(mergeId), packEvents)
  await source.writeLog(otherId, headerFor(otherId), otherEvents)
  const target = makeCtx(targetHome, { wsSessionIds: [probeId] })
  await target.writeLog(mergeId, headerFor(mergeId), localEvents)

  process.env.DSH_HOME = sourceHome
  const uploaded = await uploadWorkspace(source.ctx, mergeId, [mergeId, otherId])
  assert.equal(uploaded.ok, true)
  const zipPath = join(syncFolder, uploaded.fileName)
  const manifest = JSON.parse(readZip(await readFile(zipPath)).get('dsh-sync.json').toString('utf8'))
  assert.deepEqual(manifest.sessions.map((s) => s.id), [mergeId, otherId])

  process.env.DSH_HOME = targetHome
  const plan = await planSyncWorkspace(target.ctx, probeId)
  assert.equal(plan.ok, true)
  assert.deepEqual(plan.items.map((x) => [x.id, x.action]), [[mergeId, 'merge'], [otherId, 'create']])

  const result = await syncWorkspace(target.ctx, probeId, [{ file: uploaded.fileName, id: mergeId }])
  assert.equal(result.ok, true)
  assert.equal(result.processed.length, 1)
  assert.equal(result.processed[0].merged.length, 1, JSON.stringify(result.processed[0].failures ?? result.processed[0]))
  assert.equal(result.processed[0].merged[0].id, mergeId)
  assert.equal(result.processed[0].unselectedCount, 1)
  assert.equal(result.processed[0].deleted, false)
  assert.equal(existsSync(zipPath), true)
  const cachePut = target.cachePuts.find((entry) => entry.id === mergeId)
  assert.ok(cachePut, 'merge refreshed the projection row')
  assert.equal(cachePut.rows.title.val, '合并测试会话')
  assert.equal(cachePut.rows.sessionListMetadata.val.blank, false)
  assert.equal(cachePut.rows.turnBoundary.val.lastTurn, 4)

  const targetFile = target.store.get(mergeId).path
  const mergedLines = (await readFile(targetFile, 'utf8')).split('\n').filter((line) => line.trim() !== '')
  const mergedEvents = mergedLines.slice(1).map((line) => JSON.parse(line))
  assert.equal(validateMergedSessionEvents(mergedEvents), true)
  assert.deepEqual(mergedEvents.map((e) => e.seq), mergedEvents.map((_, i) => i))
  assert.deepEqual(mergedEvents.filter((e) => e.type === 'turn/start').map((e) => e.data.turn), [1, 2, 3, 4])
  assert.equal(mergedEvents.filter((e) => e.type === 'turn/end').length, 4)
  assert.equal(mergedEvents.filter((e) => e.type === 'step/start').length, mergedEvents.filter((e) => e.type === 'step/end').length)
  const texts = mergedEvents.filter((e) => e.type === 'user/message').map((e) => e.data.content[0].text)
  assert.deepEqual(texts, ['prefix-user', 'local-branch-user', 'pack-user-only', 'pack-branch-user'])
  const mergedTitle = mergedEvents.filter((e) => e.type === 'session/title').pop()
  assert.equal(mergedEvents[mergedTitle.data.messageSeqs[0]].data.id, 'u-pack')
  assert.equal(mergedTitle.data.source.kind, 'provider')

  const planAgain = await planSyncWorkspace(target.ctx, probeId)
  assert.deepEqual(planAgain.items.map((x) => [x.id, x.action]), [[mergeId, 'identical'], [otherId, 'create']])

  console.log('merge-smoke: PASS')
} catch (error) {
  exitCode = 1
  console.error('merge-smoke: FAIL')
  console.error(error)
} finally {
  process.env.DSH_HOME = sourceHome
  await rm(root, { recursive: true, force: true }).catch(() => {})
}
process.exit(exitCode)
