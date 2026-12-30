import assert from 'node:assert/strict'
import { mergeSessionEvents, validateMergedSessionEvents, inspectMergeCandidates } from '../index.js'

// Regression for the 2026-12-30 incident: a repaired session had completed
// branches appended in the wrong chronological order (newer turns, then an
// older computer's branch, then old rebuilt turns). Merging from that damaged
// base kept re-appending and dropping compaction. The merge must prefer the
// healthy branch, insert the missing branch at its real position, and rebuild
// only the healthy primary's later suffix.

const base = 1_800_000_000_000
const renumber = (events) => events.map((event, seq) => ({ ...event, seq }))

function makeTurn(turn, messages, startAt) {
  const out = []
  let time = startAt
  out.push({ type: 'turn/start', seq: 0, time, data: { turn } })
  out.push({ type: 'step/start', seq: 0, time, data: { turn, step: 1 } })
  messages.forEach((message, index) => {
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
          turn, step: 1, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, stream: [],
          message: {
            role: 'assistant', id: `msg-${message.id ?? message.text}-${index}`,
            content: [{ type: 'text', text: message.text }],
            source: { kind: 'model', provider: 'test', model: 'test' },
          },
        },
      })
    } else if (message.role === 'tool-call') {
      out.push({
        type: 'assistant/message', seq: 0, time, surfaceOp: 'append',
        data: {
          turn, step: 1, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, stream: [],
          message: {
            role: 'assistant', id: `msg-tool-${message.id}`, content: [{ type: 'tool-call', id: message.id, name: 'dummy_tool', arguments: '{}' }],
            source: { kind: 'model', provider: 'test', model: 'test' },
          },
        },
      })
      out.push({ type: 'tool/call', seq: 0, time, data: { turn, step: 1, callId: message.id, name: 'dummy_tool', arguments: '{}' } })
    } else if (message.role === 'tool-result') {
      out.push({
        type: 'tool/result', seq: 0, time, surfaceOp: 'append',
        data: {
          turn, step: 1,
          message: {
            role: 'tool', id: `msg-result-${message.id}`, toolCallId: message.id, source: { kind: 'tool', callId: message.id },
            content: [{ type: 'text', text: message.text ?? 'ok' }],
          },
        },
      })
    }
  })
  out.push({ type: 'step/end', seq: 0, time: time + 1, data: { turn, step: 1 } })
  out.push({ type: 'turn/end', seq: 0, time: time + 1, data: { turn, reason: { kind: 'completed' } } })
  return out
}

const specs = {
  prefix: { messages: [{ role: 'user', text: 'prefix-user', id: 'u-prefix' }, { role: 'assistant', text: 'prefix-assistant', id: 'a-prefix' }], startAt: base + 1000 },
  hiddenOld: { messages: [{ role: 'user', text: 'hidden-old-user', id: 'u-old' }, { role: 'assistant', text: 'hidden-old-assistant', id: 'a-old' }], startAt: base + 2000 },
  C: { messages: [{ role: 'user', text: 'C-rebuilt-old', id: 'u-C' }, { role: 'assistant', text: 'C-answer', id: 'a-C' }], startAt: base + 3000 },
  B: { messages: [{ role: 'user', text: 'B-other-computer', id: 'u-B' }, { role: 'assistant', text: 'B-answer', id: 'a-B' }], startAt: base + 4000 },
  A: { messages: [{ role: 'user', text: 'A-dec30-early', id: 'u-A' }, { role: 'assistant', text: 'A-answer', id: 'a-A' }], startAt: base + 5000 },
  D: { messages: [{ role: 'user', text: 'D-dec30-mid', id: 'u-D' }, { role: 'assistant', text: 'D-answer', id: 'a-D' }], startAt: base + 6000 },
  E1: { messages: [{ role: 'user', text: 'E1-dec30-late', id: 'u-E1' }, { role: 'assistant', text: 'E1-answer', id: 'a-E1' }], startAt: base + 7000 },
  E2: { messages: [{ role: 'user', text: 'E2-dec30-latest', id: 'u-E2' }, { role: 'assistant', text: 'E2-answer', id: 'a-E2' }], startAt: base + 8000 },
}
const turnUnit = (name, turn) => makeTurn(turn, specs[name].messages, specs[name].startAt)

const titleAt = (time, title, messageSeqs = []) => ({
  type: 'session/title', seq: 0, time, data: { title, messageSeqs, source: messageSeqs.length > 0 ? { kind: 'provider', provider: 'test' } : { kind: 'user' } },
})

// Shared compacted prefix: old raw turn was already shadowed by the checkpoint.
const prefixRaw = renumber([
  titleAt(base + 900, '旧标题'),
  ...turnUnit('prefix', 1),
  ...turnUnit('hiddenOld', 2),
])
const oldUserSeq = prefixRaw.findIndex((event) => event.type === 'user/message' && event.data.id === 'u-old')
const oldAssistantSeq = prefixRaw.findIndex((event) => event.type === 'assistant/message' && event.data.message.id === 'msg-a-old-1')
const checkpoint = {
  type: 'user/message', seq: 0, time: base + 2500,
  surfaceOp: { op: 'replace', startSeq: oldUserSeq, endSeq: oldAssistantSeq },
  data: {
    role: 'user', id: 'compact-checkpoint-c1', source: { kind: 'compact-checkpoint', compactionId: 'c1' },
    content: [{ type: 'text', text: 'SHADOWED HISTORY SUMMARY' }],
  },
}
const summary = { type: 'compaction/summary', seq: 0, time: base + 2600, data: { compactionId: 'c1', summary: 'SHADOWED HISTORY SUMMARY' } }

// Healthy backup: compacted prefix, then C -> A -> D -> E. Raw turn numbers
// remain contiguous even though C was originally rebuilt from old turns.
const packEvents = renumber([
  ...prefixRaw,
  checkpoint,
  summary,
  ...turnUnit('C', 3),
  ...turnUnit('A', 4),
  ...turnUnit('D', 5),
  ...turnUnit('E1', 6),
  ...turnUnit('E2', 7),
])
const e1Seq = packEvents.findIndex((event) => event.type === 'user/message' && event.data.id === 'u-E1')
packEvents.push({ ...titleAt(base + 8100, '修复后的最新标题', [e1Seq]) })
packEvents.forEach((event, seq) => { event.seq = seq })

// Damaged local copy: the same healthy units were appended after a different
// branch in the wrong order: A(5000) -> B(4000) -> C(3000) -> D -> E.
const localEvents = renumber([
  ...prefixRaw,
  checkpoint,
  summary,
  ...turnUnit('A', 3),
  ...turnUnit('B', 4),
  ...turnUnit('C', 5),
  ...turnUnit('D', 6),
  ...turnUnit('E1', 7),
  ...turnUnit('E2', 8),
])

function finalSurface(events) {
  const surface = []
  for (const event of events) {
    const op = event?.surfaceOp
    if (op === 'append') surface.push(event.seq)
    else if (op && typeof op === 'object' && op.op === 'replace') {
      const first = surface.indexOf(op.startSeq)
      const last = surface.indexOf(op.endSeq)
      if (first < 0 || last < first) throw new Error(`bad surface replace at seq ${event.seq}`)
      surface.splice(first, last - first + 1, event.seq)
    }
  }
  return surface
}
function visibleRealUsers(events) {
  return finalSurface(events).map((seq) => events[seq])
    .filter((event) => event.type === 'user/message' && (event.data?.source?.kind === undefined || event.data.source.kind === 'user'))
}

const candidates = inspectMergeCandidates(localEvents, packEvents)
assert.equal(candidates.local.units > candidates.pack.units, true)
assert.equal(candidates.pack.chronologyIssues, 0)
assert.ok(candidates.local.chronologyIssues > 0, 'damaged base is detected as out of order')
assert.equal(candidates.pack.missing, 1, 'only the absent B turn is missing from the healthy backup')
assert.equal(candidates.pack.missingUnits.length, 1)
assert.equal(candidates.pack.missingUnits[0].text, 'B-other-computer')

for (const merged of [mergeSessionEvents(localEvents, packEvents), mergeSessionEvents(packEvents, localEvents)]) {
  assert.equal(validateMergedSessionEvents(merged), true)
  assert.deepEqual(visibleRealUsers(merged).map((event) => event.data.content[0].text), [
    'prefix-user', 'C-rebuilt-old', 'B-other-computer', 'A-dec30-early', 'D-dec30-mid', 'E1-dec30-late', 'E2-dec30-latest',
  ])
  const visible = visibleRealUsers(merged)
  assert.equal(visible.some((event) => event.data.content[0].text.startsWith('hidden-old')), false, 'compacted raw history stays shadowed')
  for (let i = 1; i < visible.length; i += 1) assert.ok(visible[i].time > visible[i - 1].time, 'visible turns are chronological')
  assert.equal(merged.filter((event) => event.type === 'compaction/summary').length, 1, 'compaction summary survives suffix rebuild')
  assert.equal(merged.filter((event) => event.type === 'user/message' && event.data?.source?.kind === 'compact-checkpoint').length, 1)
  assert.deepEqual(merged.filter((event) => event.type === 'turn/start').map((event) => event.data.turn), [1, 2, 3, 4, 5, 6, 7, 8])
  const turns = merged.filter((event) => event.type === 'turn/start')
  for (let i = 1; i < turns.length; i += 1) assert.ok(turns[i].time >= turns[i - 1].time, 'raw stored turn order is chronological')
  const title = merged.filter((event) => event.type === 'session/title').at(-1)
  assert.equal(title.data.title, '修复后的最新标题')
  assert.equal(title.data.messageSeqs.length, 1)
  assert.equal(merged[title.data.messageSeqs[0]].data.id, 'u-E1', 'rebuilt suffix title reference is remapped')
  assert.equal(merged[title.data.messageSeqs[0]].data.content[0].text, 'E1-dec30-late')
}

assert.throws(() => mergeSessionEvents(localEvents, localEvents), /时间顺序异常/)

// A structurally valid merge must still fail closed when the incoming raw
// turns would overflow the model window. The tiny contextWindow makes the
// test independent of any tokenizer.
const tightPack = JSON.parse(JSON.stringify(packEvents))
tightPack.push({ type: 'request/context', seq: tightPack.length, time: base + 9000, data: { provider: 'test', model: 'test', contextWindow: 5000 } })
const hugeLocal = JSON.parse(JSON.stringify(localEvents))
hugeLocal.find((event) => event.type === 'user/message' && event.data?.id === 'u-B').data.content[0].text = 'x'.repeat(12_000)
assert.throws(() => mergeSessionEvents(hugeLocal, tightPack), /合并后上下文约 .* tokens，超过模型窗口的安全预算 .*已停止自动合并并保留本机会话/)
console.log('merge-chronology-smoke: PASS')
