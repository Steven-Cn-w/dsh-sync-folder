/**
 * dsh-sync-folder — Host half.
 *
 * Exposes same-origin endpoints under /sync-folder:
 *   GET  /status?sessionId=…   current folder + workspace info
 *   GET  /plan?op=upload|sync&sessionId=…   selectable sessions
 *   POST /config               save the local sync folder
 *   POST /upload               pack the selected sessions into a ZIP in the folder
 *   POST /sync                 import selected sessions from matching ZIPs
 *
 * Sync rules: compare each session's history against the local copy.
 *   - no local session             → create it (same id, local title/history)
 *   - pack drills into local       → overwrite the local session (cold sessions only)
 *   - local already contains pack  → skip
 *   - diverged                     → merge messages into the same local session
 *                                    (cold V4 sessions only; rebuild lifecycle + validate)
 * Packs uploaded by this machine are never consumed here. A pack is deleted only
 * when every session in it was handled without failure.
 */
import { hostname } from 'node:os'
import { join, basename, resolve, dirname, isAbsolute } from 'node:path'
import { mkdir, readFile, writeFile, readdir, rename, unlink, copyFile, stat as fsStat } from 'node:fs/promises'
import { randomUUID, createHash } from 'node:crypto'
import { zstdCompressSync, constants as zc } from 'node:zlib'
import { pathToFileURL } from 'node:url'
import { createZip, readZip, MAX_ENTRIES as MAX_ZIP_ENTRIES } from './lib/zip.js'
import { collectAttachmentsForPack, validatePackAttachments, importPackAttachments, collectAttachmentRefs } from './lib/attachments.js'
import {
  collectDeliverablesForPack, validatePackDeliverables, deliverablesForSessions,
  importPackDeliverables, deliverablePathRewrites, rewriteDeliverablePaths,
} from './lib/deliverables.js'

export const name = 'dsh-sync-folder'
export const inject = ['webServer']

const ROUTE = '/sync-folder'
const FORMAT = 'dsh-sync-folder'
const FORMAT_VERSION = 2
const SUPPORTED_FORMAT_VERSIONS = new Set([1, FORMAT_VERSION])
const PAGE = 500
const MAX_EVENTS = 400_000
const MAX_BODY_BYTES = 256 * 1024
const SESSION_ID_RE = /^[A-Za-z0-9._-]+$/
const DELIVERY_MARKER_TYPES = new Set(['session-log-deepseek/delivery-accepted'])
const JOB_TYPES = new Set(['job/registered', 'job/settled'])

/* ------------------------------------------------------------------ */
/* Paths & config                                                      */
/* ------------------------------------------------------------------ */

function dshHome() {
  return process.env.DSH_HOME || join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh')
}
function dataDir() { return join(dshHome(), 'sync-folder') }
function configFile() { return join(dataDir(), 'config.json') }
function backupsDir() { return join(dataDir(), 'backups') }
function isSupportedFormatVersion(version) { return SUPPORTED_FORMAT_VERSIONS.has(version) }
function attachmentsRoot(ctx) {
  const store = ctx.get('attachments')
  if (store && typeof store.root === 'string' && store.root !== '') return store.root
  return join(dshHome(), 'attachments', 'v1')
}

async function loadConfig() {
  try {
    const parsed = JSON.parse(await readFile(configFile(), 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch { return {} }
}

async function saveConfig(patch) {
  const current = await loadConfig()
  const next = { ...current, ...patch }
  await mkdir(dataDir(), { recursive: true })
  const tmp = `${configFile()}.tmp-${randomUUID()}`
  await writeFile(tmp, JSON.stringify(next, null, 2), 'utf8')
  await rename(tmp, configFile())
  return next
}

async function ensureDeviceId() {
  const cfg = await loadConfig()
  if (typeof cfg.deviceId === 'string' && cfg.deviceId !== '') return cfg.deviceId
  const created = await saveConfig({ deviceId: `dev-${randomUUID()}` })
  return created.deviceId
}

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

function messageOf(error) {
  if (error instanceof Error) return error.message || String(error)
  return String(error)
}
function sha256(buf) { return createHash('sha256').update(buf).digest('hex') }
function normPath(p) { return resolve(String(p)).toLowerCase().replace(/[\\/]+$/, '') }
function sameWorkspacePath(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a === '' || b === '') return false
  return normPath(a) === normPath(b)
}
function sameTitle(a, b) {
  return typeof a === 'string' && typeof b === 'string' && a.trim().toLowerCase() === b.trim().toLowerCase() && a.trim() !== ''
}
function assertSessionId(id) {
  if (typeof id !== 'string' || !SESSION_ID_RE.test(id)) throw new Error(`会话 id 不合法: ${String(id)}`)
  return id
}
function assertContiguous(events) {
  for (let i = 0; i < events.length; i += 1) {
    const e = events[i]
    if (!e || typeof e !== 'object') throw new Error(`事件 ${i} 不是对象`)
    if (e.seq !== i) throw new Error(`事件日志不连续：第 ${i} 条的 seq 是 ${String(e.seq)}`)
  }
}

/* ------------------------------------------------------------------ */
/* Session persistence helpers                                         */
/* ------------------------------------------------------------------ */

async function resolveWorkspace(ctx, sessionId) {
  const registry = ctx.get('workspaceRegistry')
  if (!registry || typeof registry.list !== 'function') throw new Error('workspaceRegistry 服务不可用')
  const list = await Promise.resolve(registry.list())
  const item = (Array.isArray(list) ? list : []).find((w) => Array.isArray(w?.sessionIds) && w.sessionIds.includes(sessionId))
  if (item) {
    const ws = typeof registry.get === 'function' ? registry.get(item.id) : undefined
    return ws ?? item
  }
  const persistence = ctx.get('sessionPersistence')
  let cwd
  try { cwd = (await persistence.stat(sessionId))?.header?.cwd } catch { cwd = undefined }
  if (typeof cwd === 'string' && typeof registry.resolveByPath === 'function') {
    try {
      const ws = await Promise.resolve(registry.resolveByPath(cwd))
      if (ws) return ws
    } catch { /* fall through */ }
  }
  throw new Error('找不到该会话所属的工作区')
}

/**
 * Resolve the workspace's main directory on both generations of DSH:
 * 0.4.0+ stores directories on the workspace's default environment, while
 * 0.2.x/0.3.x exposed the directory directly as `ws.path`.
 */
function workspaceDirectory(ctx, ws) {
  const registry = ctx.get('workspaceRegistry')
  const envId = ws?.defaultEnvironmentId
  const environments = registry?.environments
  if (typeof envId === 'string' && envId !== '' && environments && typeof environments.mainDirectory === 'function') {
    const dir = environments.mainDirectory(envId)
    if (typeof dir === 'string' && dir !== '') return dir
    throw new Error('工作区默认环境没有主目录')
  }
  if (typeof ws?.path === 'string' && ws.path !== '') return ws.path
  throw new Error('无法确定工作区主目录')
}

/**
 * Saved-environment ids are local registry keys, not portable identifiers.
 * DSH 0.4+ sessions record the environment they follow in
 * `environment/change`; a pack therefore carries the source computer's id and
 * must be re-homed before it is stored under the receiving workspace. Earlier
 * DSH versions reject this event outright, so refuse to write it for them.
 */
function normalizePackEnvironmentEvents(events, targetEnvironmentId) {
  if (!Array.isArray(events) || !events.some((event) => event?.type === 'environment/change')) return events
  const target = typeof targetEnvironmentId === 'string' && targetEnvironmentId !== '' ? targetEnvironmentId : null
  if (target === null) throw new Error('此同步包来自 DSH 0.4 或更新版本，包含 environment/change 环境记录；请先升级接收端 DSH')
  let changed = false
  const normalized = events.map((event) => {
    if (event?.type !== 'environment/change' || event.data?.id === target) return event
    changed = true
    return { ...event, data: { ...(event.data && typeof event.data === 'object' ? event.data : {}), id: target } }
  })
  return changed ? normalized : events
}

/** The saved environment a local session already follows, if any. */
function followedEnvironmentId(events) {
  if (!Array.isArray(events)) return undefined
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (event?.type === 'environment/change' && typeof event.data?.id === 'string' && event.data.id !== '') return event.data.id
  }
  return undefined
}

function workspaceEnvironmentId(ws) {
  return typeof ws?.defaultEnvironmentId === 'string' && ws.defaultEnvironmentId !== '' ? ws.defaultEnvironmentId : undefined
}

async function flushLive(ctx, sessionId) {
  const sessions = ctx.get('sessions')
  const live = sessions?.get?.(sessionId)
  if (live !== undefined && typeof sessions?.flush === 'function') {
    try { await sessions.flush(live) } catch { /* best effort */ }
  }
  return live
}

async function readStoredLog(ctx, persistence, sessionId) {
  const live = await flushLive(ctx, sessionId)
  const handle = await persistence.open(sessionId, 'read')
  try {
    const events = []
    for (;;) {
      const page = await handle.read(events.length, PAGE)
      const batch = Array.isArray(page) ? page : Array.isArray(page?.events) ? page.events : []
      if (batch.length === 0) break
      events.push(...batch)
      if (events.length > MAX_EVENTS) throw new Error(`会话日志超过 ${MAX_EVENTS} 条事件`)
    }
    const inheritedEventCount = Number.isSafeInteger(handle?.inheritedEventCount) ? handle.inheritedEventCount : 0
    return { events, inheritedEventCount, live }
  } finally {
    try { await handle.close() } catch { /* ignore */ }
  }
}

async function localStat(persistence, sessionId) {
  try {
    const s = await persistence.stat(sessionId)
    return s ?? undefined
  } catch { return undefined }
}

function updatedAtOf(events, header) {
  let t = 0
  for (const e of events) if (typeof e?.time === 'number' && Number.isFinite(e.time) && e.time > t) t = e.time
  return t > 0 ? t : (Number.isFinite(header?.createdAt) ? header.createdAt : 0)
}

function titleOf(events) {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i]
    if (e?.type === 'session/title' && typeof e?.data?.title === 'string') return e.data.title
  }
  return undefined
}

function cachedTitleForHeader(ctx, header) {
  try {
    const cache = ctx.get('sessionProjectionCache')
    if (!cache || typeof cache.checkpointRowsForHeader !== 'function') return undefined
    const rows = cache.checkpointRowsForHeader(header, { acceptLowerFormatVersion: true })
    const title = rows?.title?.val
    return typeof title === 'string' && title.trim() !== '' ? title : undefined
  } catch { return undefined }
}

const MERGE_MESSAGE_TYPES = new Set(['user/message', 'assistant/message', 'tool/result'])

function mergeMessageKey(event) {
  let data = event?.data
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    if ('turn' in data || 'step' in data) {
      const { turn: _turn, step: _step, ...rest } = data
      data = rest
    }
  }
  return `${event?.type ?? ''}\u0000${event?.time ?? ''}\u0000${JSON.stringify(data)}`
}

function mergeMessageKeys(events) {
  const keys = new Set()
  for (const event of events) {
    if (MERGE_MESSAGE_TYPES.has(event?.type) && event?.surfaceOp === 'append') keys.add(mergeMessageKey(event))
  }
  return keys
}

function eventPrefixLength(localEvents, packEvents) {
  let n = 0
  const max = Math.min(localEvents.length, packEvents.length)
  while (n < max && JSON.stringify(localEvents[n]) === JSON.stringify(packEvents[n])) n += 1
  return n
}

function hasOpenTurnAt(events, endExclusive) {
  let open = false
  for (let i = 0; i < endExclusive; i += 1) {
    if (events[i]?.type === 'turn/start') open = true
    else if (events[i]?.type === 'turn/end') open = false
  }
  return open
}

/** Replay surface operations and return the seqs still visible to DSH. */
function finalSurfaceSequences(events) {
  const surface = []
  for (const event of events) {
    const op = event?.surfaceOp
    if (op === undefined || op === null) continue
    if (op === 'append') { surface.push(event.seq); continue }
    if (op && typeof op === 'object' && op.op === 'replace') {
      const first = surface.indexOf(op.startSeq)
      const last = surface.indexOf(op.endSeq)
      if (first < 0 || last < first) throw new Error(`会话 surface 替换范围无效（seq ${event.seq}）`)
      surface.splice(first, last - first + 1, event.seq)
      continue
    }
    throw new Error(`未知的会话 surface 操作（seq ${event.seq}）`)
  }
  return new Set(surface)
}

/** Real conversation only; DSH-injected context is regenerated per request. */
function isMergedConversationMessage(event) {
  if (!MERGE_MESSAGE_TYPES.has(event?.type)) return false
  if (event.type !== 'user/message') return true
  const kind = event.data?.source?.kind
  return kind === undefined || kind === 'user'
}

function mergeUnitSignature(unit) {
  return unit.events.map((event) => mergeMessageKey(event)).join('\n')
}

function latestVisibleTime(units) {
  let latest = 0
  for (const unit of units) {
    for (const event of unit.events) {
      if (Number.isFinite(event?.time) && event.time > latest) latest = event.time
    }
  }
  return latest
}

function unitChronologyIssues(units) {
  let issues = 0
  let previous = null
  for (const unit of units) {
    if (previous !== null && unit.startTime < previous) issues += 1
    previous = unit.startTime
  }
  return issues
}

function countCompactionSummaries(events) {
  let count = 0
  for (const event of events) if (event?.type === 'compaction/summary') count += 1
  return count
}

/**
 * Collect only the conversation events that remain on the final surface of a
 * branch. Events shadowed by compaction or pruned-away tool results must NOT
 * be revived: they were already replaced by a compact checkpoint summary (or
 * by replacement results), and reviving them balloons the context window.
 */
function collectVisibleConversationUnits(events) {
  const visible = finalSurfaceSequences(events)
  // A pruned tool result is kept on the surface as a replacement event whose
  // seq sits later in the log, not necessarily inside the turn that made the
  // call. Pair those replacement results back with their assistant tool-call
  // so rebuilt turns never contain an unfinished tool call.
  const replacementResults = new Map()
  for (const event of events) {
    if (!visible.has(event?.seq) || event.type !== 'tool/result' || event.surfaceOp === 'append') continue
    const callId = event.data?.message?.toolCallId
    if (typeof callId === 'string' && callId !== '' && !replacementResults.has(callId)) replacementResults.set(callId, event)
  }
  const isVisibleConversationEvent = (event) => {
    if (!visible.has(event?.seq) || !isMergedConversationMessage(event)) return false
    if (event.type === 'tool/result' && event.surfaceOp !== 'append') return false
    return true
  }
  const units = []
  let current = null
  let index = 0
  for (const event of events) {
    if (event?.type === 'turn/start') {
      current = { startTime: Number.isFinite(event.time) ? event.time : 0, events: [], index: index++, startSeq: event.seq }
      continue
    }
    if (current) {
      if (event?.type === 'turn/end') {
        if (current.events.length > 0) units.push(current)
        current = null
        continue
      }
      if (isVisibleConversationEvent(event)) current.events.push(event)
      continue
    }
    if (isVisibleConversationEvent(event)) {
      units.push({ startTime: Number.isFinite(event.time) ? event.time : 0, events: [event], index: index++, startSeq: event.seq })
    }
  }
  if (current && current.events.length > 0) units.push(current)
  const attached = new Set()
  for (const unit of units) {
    const knownResults = new Set(unit.events
      .filter((event) => event.type === 'tool/result')
      .map((event) => event.data?.message?.toolCallId)
      .filter((id) => typeof id === 'string'))
    const ordered = []
    for (const event of unit.events) {
      ordered.push(event)
      if (event.type !== 'assistant/message') continue
      const content = Array.isArray(event.data?.message?.content) ? event.data.message.content : []
      for (const block of content) {
        if (!block || block.type !== 'tool-call' || typeof block.id !== 'string') continue
        if (knownResults.has(block.id) || attached.has(block.id)) continue
        const replacement = replacementResults.get(block.id)
        if (!replacement) continue
        ordered.push(replacement)
        attached.add(block.id)
        knownResults.add(block.id)
      }
    }
    unit.events = ordered
  }
  return units
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value))
}

/**
 * Validate the merged stream with the same lifecycle rules DSH applies when
 * opening a V4 session. This catches turn gaps, step gaps, and unresolved
 * tool calls before the plugin writes a single byte to disk.
 */
function validateMergedSessionEvents(events) {
  if (!Array.isArray(events)) throw new Error('合并后的会话事件不是数组')
  let turn = null
  let step = null
  let nextTurn = 1
  let nextStep = 1
  const tools = new Map()
  const requireStep = (event, data) => {
    if (turn === null || step === null || data?.turn !== turn || data?.step !== step) {
      throw new Error(`合并后的 ${event.type} 不属于当前打开的轮次/步骤`)
    }
  }
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i]
    const data = event?.data
    if (!event || typeof event !== 'object') throw new Error(`合并后的事件 ${i} 不是对象`)
    if (event.seq !== i) throw new Error(`合并后的事件序号不连续：第 ${i} 条 seq=${String(event.seq)}`)
    switch (event.type) {
      case 'turn/start':
        if (turn !== null || data?.turn !== nextTurn) throw new Error(`合并后的 turn/start 不是预期的轮次 ${nextTurn}`)
        turn = nextTurn
        nextStep = 1
        tools.clear()
        break
      case 'turn/end':
        if (turn === null || data?.turn !== turn || step !== null || tools.size > 0) {
          throw new Error(`合并后的 turn/end 与打开的轮次不匹配（轮次 ${turn}）`)
        }
        turn = null
        nextTurn += 1
        break
      case 'step/start':
        if (turn === null || step !== null || data?.turn !== turn || data?.step !== nextStep) {
          throw new Error(`合并后的 step/start 不是预期的步骤（轮次 ${turn}，步骤 ${nextStep}）`)
        }
        step = nextStep
        break
      case 'step/end':
        requireStep(event, data)
        if (tools.size > 0) throw new Error(`合并后的 step/end 留下未完成的工具调用：${[...tools.keys()][0]}`)
        step = null
        nextStep += 1
        break
      case 'assistant/message': {
        requireStep(event, data)
        const content = Array.isArray(data?.message?.content) ? data.message.content : []
        for (const block of content) {
          if (!block || block.type !== 'tool-call') continue
          if (typeof block.id !== 'string' || block.id === '') throw new Error('合并后的助手消息包含没有 id 的工具调用')
          if (tools.has(block.id)) throw new Error(`合并后的助手消息重复声明工具调用 ${block.id}`)
          tools.set(block.id, { name: block.name, arguments: block.arguments, started: false })
        }
        break
      }
      case 'tool/call': {
        requireStep(event, data)
        const pending = tools.get(data?.callId)
        if (!pending || pending.started || pending.name !== data?.name || pending.arguments !== data?.arguments) {
          throw new Error(`合并后的 tool/call ${String(data?.callId)} 不匹配助手的工具声明`)
        }
        pending.started = true
        break
      }
      case 'tool/result': {
        if (event.surfaceOp !== 'append') {
          if (turn === null) throw new Error('合并后的替换版 tool/result 不在打开的轮次内')
          break
        }
        requireStep(event, data)
        const callId = data?.message?.toolCallId
        const pending = tools.get(callId)
        if (!pending) throw new Error(`合并后的 tool/result ${String(callId)} 没有对应的工具声明`)
        if (!pending.started) throw new Error(`合并后的 tool/result ${String(callId)} 没有先写入 tool/call`)
        tools.delete(callId)
        break
      }
      case 'session/title': {
        const refs = Array.isArray(data?.messageSeqs) ? data.messageSeqs : []
        const isUserTitle = data?.source?.kind === 'user'
        if ((refs.length === 0) !== isUserTitle) throw new Error('合并后的会话标题来源与 messageSeqs 不匹配')
        const seen = new Set()
        for (const seq of refs) {
          if (!Number.isInteger(seq) || seq < 0 || seq >= i || seen.has(seq)) throw new Error('合并后的会话标题引用了无效的消息序号')
          const source = events[seq]
          if (source?.type !== 'user/message' || source?.data?.source?.kind !== 'user') {
            throw new Error('合并后的会话标题必须引用更早的用户消息')
          }
          seen.add(seq)
        }
        break
      }
      default:
        break
    }
  }
  if (turn !== null || step !== null || tools.size > 0) throw new Error('合并后的日志结束时仍有未关闭的轮次或步骤')
  return true
}

function conversationPayloadSize(units) {
  let size = 0
  for (const unit of units) for (const event of unit.events) size += JSON.stringify(event).length
  return size
}

function surfacePayloadSize(events) {
  const visible = finalSurfaceSequences(events)
  let size = 0
  for (const seq of visible) size += JSON.stringify(events[seq]).length
  return size
}

/** Model-facing text size, used only as a merge safety estimate. */
function contentTextCharacters(value) {
  if (typeof value === 'string') return value.length
  if (Array.isArray(value)) {
    let total = 0
    for (const item of value) total += contentTextCharacters(item)
    return total
  }
  if (!value || typeof value !== 'object') return 0
  let total = 0
  for (const key of ['text', 'thinking', 'arguments']) {
    if (typeof value[key] === 'string') total += value[key].length
  }
  if (value.content !== undefined) total += contentTextCharacters(value.content)
  return total
}

function surfaceTextCharacters(events) {
  const visible = finalSurfaceSequences(events)
  let total = 0
  for (const seq of visible) {
    const event = events[seq]
    if (!event || typeof event.type !== 'string') continue
    if (event.type === 'user/message' || event.type === 'system/message' || event.type === 'developer/message') {
      total += contentTextCharacters(event.data?.content ?? event.data?.message?.content)
    } else if (event.type === 'assistant/message' || event.type === 'tool/result') {
      total += contentTextCharacters(event.data?.message?.content)
    }
  }
  return total
}

function mergeContextWindow(events) {
  let window = 0
  for (const event of events) {
    if (event?.type !== 'request/context') continue
    const value = Number(event.data?.contextWindow)
    if (Number.isFinite(value) && value >= 1_000) window = value
  }
  return window || 1_000_000
}

/**
 * Units from the other branch that the primary stored log does not already
 * account for. Checking raw append message keys (not only the primary's
 * currently visible keys) is important: a message that exists in primary's
 * history but was shadowed by a compaction summary is already represented by
 * that summary and must not be re-appended as raw history.
 */
function missingVisibleUnits(primaryEvents, primaryUnits, otherUnits) {
  const primaryVisibleKeys = new Set(primaryUnits.map(mergeUnitSignature))
  const rawKeys = mergeMessageKeys(primaryEvents)
  const rawCallIds = new Set()
  for (const event of primaryEvents) {
    if (event?.type !== 'assistant/message') continue
    const content = Array.isArray(event.data?.message?.content) ? event.data.message.content : []
    for (const block of content) if (block?.type === 'tool-call' && typeof block.id === 'string') rawCallIds.add(block.id)
  }
  const present = (event) => {
    if (rawKeys.has(mergeMessageKey(event))) return true
    if (event.type === 'tool/result' && event.surfaceOp !== 'append') {
      const callId = event.data?.message?.toolCallId
      if (typeof callId === 'string' && rawCallIds.has(callId)) return true
    }
    return false
  }
  return otherUnits.filter((unit) => {
    const signature = mergeUnitSignature(unit)
    if (primaryVisibleKeys.has(signature)) return false
    return !unit.events.every(present)
  })
}

function mergeCandidate(primaryEvents, primaryUnits, otherUnits) {
  const missing = missingVisibleUnits(primaryEvents, primaryUnits, otherUnits)
  const latest = latestVisibleTime(primaryUnits)
  return {
    primaryEvents,
    primaryUnits,
    missing,
    chronologyIssues: unitChronologyIssues(primaryUnits),
    orderingPenalty: missing.filter((unit) => unit.startTime < latest).length,
    compactionSummaries: countCompactionSummaries(primaryEvents),
    cost: surfacePayloadSize(primaryEvents) + conversationPayloadSize(missing),
  }
}

/** Small, serializable view of both merge candidates for diagnostics/tests. */
function inspectMergeCandidates(localEvents, packEvents) {
  const localUnits = collectVisibleConversationUnits(localEvents)
  const packUnits = collectVisibleConversationUnits(packEvents)
  const describe = (candidate) => ({
    units: candidate.primaryUnits.length,
    missing: candidate.missing.length,
    chronologyIssues: candidate.chronologyIssues,
    orderingPenalty: candidate.orderingPenalty,
    compactionSummaries: candidate.compactionSummaries,
    cost: candidate.cost,
    firstUnitTime: candidate.primaryUnits[0]?.startTime ?? null,
    lastUnitTime: candidate.primaryUnits.at(-1)?.startTime ?? null,
    missingTimes: candidate.missing.map((unit) => unit.startTime).sort((a, b) => a - b),
    missingUnits: candidate.missing.map((unit) => ({
      time: unit.startTime,
      text: (unit.events.find((event) => event.type === 'user/message')?.data?.content ?? [])
        .filter((block) => block?.type === 'text').map((block) => block.text).join(' ').slice(0, 36),
    })),
  })
  return { local: describe(mergeCandidate(localEvents, localUnits, packUnits)), pack: describe(mergeCandidate(packEvents, packUnits, localUnits)) }
}

/**
 * Merge two diverged histories of the same session without reviving compacted
 * history. One complete stored log is used as the base so its compaction
 * summaries, replacement tool results and surface state stay intact. A branch
 * whose visible turns are already out of chronological order is treated as
 * damaged and never chosen while a healthy base exists. Missing turn units
 * from the other branch are inserted at their chronological position: if all
 * of them are newer than the primary's last turn they are merely appended;
 * otherwise the primary's later tail is rebuilt from its final visible units
 * with the missing units inserted in order. This also handles the common
 * crash/repair shape where older turns were appended after a newer branch.
 * The result is validated before returning.
 */
function mergeSessionEvents(localEvents, packEvents) {
  if (hasOpenTurnAt(localEvents, localEvents.length) || hasOpenTurnAt(packEvents, packEvents.length)) {
    throw new Error('会话历史在不完整轮次内分叉，暂不支持自动合并')
  }
  const localUnits = collectVisibleConversationUnits(localEvents)
  const packUnits = collectVisibleConversationUnits(packEvents)
  const localCandidate = mergeCandidate(localEvents, localUnits, packUnits)
  const packCandidate = mergeCandidate(packEvents, packUnits, localUnits)
  let chosen
  // Chronology health is the strongest signal: appending an intact branch to
  // an already out-of-order log is what produced the 2026-12-30 regression
  // (3:18 AM old turns placed after a later branch, repeated compactions).
  if (localCandidate.chronologyIssues !== packCandidate.chronologyIssues) {
    chosen = localCandidate.chronologyIssues < packCandidate.chronologyIssues ? localCandidate : packCandidate
  } else if (localCandidate.orderingPenalty !== packCandidate.orderingPenalty) {
    chosen = localCandidate.orderingPenalty < packCandidate.orderingPenalty ? localCandidate : packCandidate
  } else if (localCandidate.compactionSummaries !== packCandidate.compactionSummaries) {
    chosen = localCandidate.compactionSummaries > packCandidate.compactionSummaries ? localCandidate : packCandidate
  } else if (localCandidate.cost !== packCandidate.cost) {
    chosen = localCandidate.cost < packCandidate.cost ? localCandidate : packCandidate
  } else if (localCandidate.missing.length !== packCandidate.missing.length) {
    chosen = localCandidate.missing.length < packCandidate.missing.length ? localCandidate : packCandidate
  } else if (latestVisibleTime(packUnits) > latestVisibleTime(localUnits)) {
    chosen = packCandidate
  } else {
    chosen = localCandidate
  }
  if (chosen.chronologyIssues > 0) {
    throw new Error('两份会话历史都存在时间顺序异常，已停止自动合并以免丢失压缩摘要')
  }
  const primaryEvents = chosen.primaryEvents
  const otherEvents = chosen === localCandidate ? packEvents : localEvents
  const primaryUnits = chosen.primaryUnits
  let missingUnits = chosen.missing
  missingUnits = [...missingUnits].sort((a, b) => a.startTime - b.startTime || a.index - b.index)

  // Find the earliest primary unit newer than any missing unit. Everything
  // from that point on is rebuilt, because whole turns cannot be spliced into
  // the middle of an already stored turn stream. With no such primary unit
  // this reduces to the old append-only path.
  let cutUnit = primaryUnits.length
  for (const unit of missingUnits) {
    const at = primaryUnits.findIndex((primary) => primary.startTime > unit.startTime)
    if (at >= 0 && at < cutUnit) cutUnit = at
  }
  const suffixUnits = primaryUnits.slice(cutUnit)
  let cutEventIndex = primaryEvents.length
  if (suffixUnits.length > 0) {
    const suffixStart = suffixUnits[0].startSeq
    const located = primaryEvents.findIndex((event) => event?.type === 'turn/start' && event.seq === suffixStart)
    if (located < 0) throw new Error('无法定位待重建分支在后缀中的起始位置')
    cutEventIndex = located
    const suffixRaw = primaryEvents.slice(cutEventIndex)
    if (suffixRaw.some((event) => typeof event?.type === 'string' && (event.type.startsWith('compaction/') || event.type === 'compact-checkpoint'))) {
      throw new Error('待重建的主分支后缀包含压缩记录，无法安全地按时间插入（请在无压缩的后续分支上合并）')
    }
    const visibleStarts = new Set(suffixUnits.map((unit) => unit.startSeq))
    for (const event of suffixRaw) {
      if (event?.type === 'turn/start' && !visibleStarts.has(event.seq)) {
        throw new Error(`待重建的主分支后缀包含未完整可见的轮次（seq ${event.seq}），无法安全重建`)
      }
    }
  }

  const merged = primaryEvents.slice(0, cutEventIndex).map((event) => cloneJson(event))
  let sourceNextTurn = 0
  for (const event of merged) {
    if (event?.type === 'turn/start' && Number.isInteger(event.data?.turn)) sourceNextTurn = Math.max(sourceNextTurn, event.data.turn)
  }
  let appendTurn = Math.max(0, sourceNextTurn)
  const otherSeqMap = new Map()
  const primarySeqMap = new Map()
  for (let i = 0; i < cutEventIndex; i += 1) primarySeqMap.set(primaryEvents[i].seq, i)

  function appendMergedUnit(unit, seqMap) {
    appendTurn += 1
    const turn = appendTurn
    const emit = (type, time, data) => { merged.push({ type, time, data }) }
    const events = unit.events
    const firstTime = Number.isFinite(unit.startTime) ? unit.startTime : (Number.isFinite(events[0]?.time) ? events[0].time : 0)
    emit('turn/start', firstTime, { turn })
    let stepOpen = false
    let stepNo = 0
    let nextStep = 1
    let lastOldStep
    let lastTime = firstTime
    let pendingUsers = []

    const remember = (original) => { seqMap.set(original.seq, merged.length - 1) }
    const startStep = (time) => {
      stepNo = nextStep
      nextStep += 1
      emit('step/start', time, { turn, step: stepNo })
      stepOpen = true
    }
    const endStep = (time) => {
      if (!stepOpen) return
      emit('step/end', time, { turn, step: stepNo })
      stepOpen = false
    }
    const pushUser = (original) => {
      const copy = cloneJson(original)
      copy.surfaceOp = 'append'
      delete copy.sourceEventSeqs
      if (copy.data && typeof copy.data === 'object') {
        delete copy.data.turn
        delete copy.data.step
      }
      merged.push(copy)
      remember(original)
    }
    const pushAssistantOrResult = (original, step) => {
      const copy = cloneJson(original)
      copy.surfaceOp = 'append'
      delete copy.sourceEventSeqs
      if (copy.data && typeof copy.data === 'object') {
        copy.data.turn = turn
        copy.data.step = step
      }
      merged.push(copy)
      remember(original)
      if (original.type === 'assistant/message') {
        const content = Array.isArray(copy.data?.message?.content) ? copy.data.message.content : []
        for (const block of content) {
          if (!block || block.type !== 'tool-call') continue
          emit('tool/call', copy.time, { turn, step, callId: block.id, name: block.name, arguments: block.arguments })
        }
      }
    }

    for (const original of events) {
      const time = Number.isFinite(original.time) ? original.time : lastTime
      if (original.type === 'user/message') {
        if (stepOpen) pushUser(original)
        else pendingUsers.push(original)
        lastTime = time
        continue
      }
      const oldStep = Number.isInteger(original.data?.step) ? original.data.step : null
      if (stepOpen && oldStep !== lastOldStep) endStep(time)
      if (!stepOpen) {
        const firstUserTime = pendingUsers.find((event) => Number.isFinite(event?.time))?.time
        startStep(Number.isFinite(firstUserTime) ? firstUserTime : time)
        for (const pending of pendingUsers) pushUser(pending)
        pendingUsers = []
      }
      pushAssistantOrResult(original, stepNo)
      lastOldStep = oldStep
      lastTime = time
    }
    if (pendingUsers.length > 0) {
      if (!stepOpen) {
        const firstUserTime = pendingUsers.find((event) => Number.isFinite(event?.time))?.time
        startStep(Number.isFinite(firstUserTime) ? firstUserTime : lastTime)
      }
      for (const pending of pendingUsers) {
        pushUser(pending)
        if (Number.isFinite(pending.time)) lastTime = pending.time
      }
      pendingUsers = []
    }
    if (!stepOpen) startStep(lastTime)
    endStep(lastTime)
    emit('turn/end', lastTime, { turn, reason: { kind: 'completed' } })
  }

  const rebuildQueue = [
    ...suffixUnits.map((unit) => ({ unit, fromOther: false })),
    ...missingUnits.map((unit) => ({ unit, fromOther: true })),
  ].sort((a, b) => a.unit.startTime - b.unit.startTime
    || (a.fromOther === b.fromOther ? a.unit.index - b.unit.index : (a.fromOther ? -1 : 1)))
  for (const item of rebuildQueue) appendMergedUnit(item.unit, item.fromOther ? otherSeqMap : primarySeqMap)

  function latestTitleIn(events) {
    let latest
    for (const event of events) {
      if (event?.type !== 'session/title' || typeof event?.data?.title !== 'string') continue
      if (!latest || (event.time ?? 0) >= (latest.time ?? 0)) latest = event
    }
    return latest
  }
  const primaryTitle = latestTitleIn(primaryEvents)
  const otherTitle = latestTitleIn(otherEvents)
  let titleEvent = primaryTitle
  let titleFromOther = false
  if (otherTitle && (!titleEvent || (otherTitle.time ?? 0) > (titleEvent.time ?? 0))) {
    titleEvent = otherTitle
    titleFromOther = true
  }
  const prefixTitle = latestTitleIn(primaryEvents.slice(0, cutEventIndex))
  // Only the newest title needs to survive. If it belongs to the rebuilt
  // suffix or to the other branch, append it after remapping its message refs.
  if (titleEvent && (!prefixTitle || (titleEvent.time ?? 0) > (prefixTitle.time ?? 0))) {
    const copy = cloneJson(titleEvent)
    delete copy.surfaceOp
    delete copy.sourceEventSeqs
    const seqMap = titleFromOther ? otherSeqMap : primarySeqMap
    const oldRefs = Array.isArray(copy.data?.messageSeqs) ? copy.data.messageSeqs : []
    let mapped = []
    let refsOk = oldRefs.length > 0
    for (const oldSeq of oldRefs) {
      const newSeq = seqMap.get(oldSeq)
      if (!Number.isInteger(newSeq) || newSeq < 0 || newSeq >= merged.length) { refsOk = false; break }
      mapped.push(newSeq)
    }
    const unique = new Set(mapped)
    if (!refsOk || unique.size !== mapped.length || mapped.some((seq) => merged[seq]?.type !== 'user/message' || merged[seq]?.data?.source?.kind !== 'user')) {
      mapped = []
      if (copy.data && typeof copy.data === 'object') copy.data.source = { kind: 'user' }
    }
    if (copy.data && typeof copy.data === 'object') {
      copy.data.messageSeqs = mapped
      if ((mapped.length === 0) !== (copy.data.source?.kind === 'user')) {
        copy.data.messageSeqs = []
        copy.data.source = { kind: 'user' }
      }
    }
    merged.push(copy)
  }
  for (let i = 0; i < merged.length; i += 1) merged[i].seq = i
  validateMergedSessionEvents(merged)
  // Valid event indices are not enough: raw missing turns can still be far
  // larger than the model window. This happened after the 0.7.2 chronology
  // fix merged two days of tool output into a healthy compacted branch.
  // Reserve headroom using a deliberately conservative text/2.5 estimate.
  // If the merged context cannot fit, fail closed and leave the local log
  // untouched; the user can compact either branch and retry.
  const contextWindow = mergeContextWindow(primaryEvents)
  const maximumCharacters = Math.floor(contextWindow * 2)
  const mergedCharacters = surfaceTextCharacters(merged)
  if (mergedCharacters > maximumCharacters) {
    const estimatedTokens = Math.ceil(mergedCharacters / 2.5)
    const safeTokens = Math.floor(contextWindow * 0.8)
    throw new Error(`合并后上下文约 ${estimatedTokens} tokens，超过模型窗口的安全预算 ${safeTokens}（模型窗口 ${contextWindow}）；已停止自动合并并保留本机会话，请先在任一台电脑压缩会话后再同步`)
  }
  return merged
}

/**
 * Current on-disk header line (DSH format v4). Only these fields belong in the
 * physical header; `type` is on-disk-only and `delegationDepth` is required
 * even when the logical header omits it.
 */
function physicalHeader(header, cwd) {
  const src = header && typeof header === 'object' ? header : {}
  const out = {
    type: 'session',
    version: Number.isSafeInteger(src.version) ? src.version : 4,
    id: src.id,
    createdAt: src.createdAt,
  }
  const dir = typeof cwd === 'string' ? cwd : src.cwd
  if (typeof dir === 'string') out.cwd = dir
  if (typeof src.parentSession === 'string') out.parentSession = src.parentSession
  out.isSeeded = src.isSeeded === true
  if (typeof src.origin === 'string') out.origin = src.origin
  out.delegationDepth = Number.isSafeInteger(src.delegationDepth) ? src.delegationDepth : 0
  if (typeof src.agentPreset === 'string') out.agentPreset = src.agentPreset
  return out
}

/** Strip the on-disk-only `type` before handing a header to sessionPersistence.create. */
function logicalHeader(header) {
  if (!header || typeof header !== 'object') return header
  const { type, ...rest } = header
  return rest
}

function canonicalLog(header, events) {
  const lines = [JSON.stringify(physicalHeader(header))]
  for (const e of events) lines.push(JSON.stringify(e))
  return Buffer.from(`${lines.join('\n')}\n`, 'utf8')
}

function parseCanonical(buf) {
  const text = buf.toString('utf8')
  const lines = text.split('\n').filter((l) => l.trim() !== '')
  if (lines.length === 0) throw new Error('会话文件为空')
  const header = JSON.parse(lines[0])
  if (!header || typeof header !== 'object' || header.type !== 'session' || typeof header.id !== 'string') {
    throw new Error('会话 header 无效')
  }
  const events = lines.slice(1).map((l, i) => {
    try { return JSON.parse(l) } catch { throw new Error(`第 ${i + 1} 条事件不是合法 JSON`) }
  })
  return { header, events }
}

function zstdLog(header, events) {
  const opts = { params: { [zc.ZSTD_c_checksumFlag]: 1 } }
  const frames = [zstdCompressSync(Buffer.from(`${JSON.stringify(physicalHeader(header))}\n`, 'utf8'), opts)]
  for (let offset = 0; offset < events.length; offset += 100) {
    const chunk = events.slice(offset, offset + 100).map((e) => JSON.stringify(e)).join('\n') + '\n'
    frames.push(zstdCompressSync(Buffer.from(chunk, 'utf8'), opts))
  }
  return Buffer.concat(frames)
}

/** Write the same physical encoding as the JSONL artifact we are replacing. */
function encodeStoredLog(path, header, events) {
  return path.toLowerCase().endsWith('.zstd') ? zstdLog(header, events) : canonicalLog(header, events)
}

/**
 * Run DSH's own strict current-format restore when the host bundles it.
 * This is the same validation the app performs when opening a V4 session, so
 * a merge that passes here will not fail with "stored log is corrupt" on open.
 * Outside the desktop host (unit tests / Node) this is skipped.
 */
async function validateMergedWithDshIfAvailable(header, events) {
  let catalog
  try {
    const resources = process.resourcesPath
    if (typeof resources !== 'string' || resources === '') return false
    const modulePath = join(resources, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-session-format-catalog', 'lib', 'index.js')
    const loaded = await import(pathToFileURL(modulePath).href)
    catalog = loaded.sessionFormatCatalog
    if (!catalog || typeof catalog.createRestore !== 'function') return false
  } catch {
    return false
  }
  const restore = catalog.createRestore(physicalHeader(header, header?.cwd), { recovery: 'strict', validation: 'current' })
  for (const event of events) restore.decodeRow(event)
  restore.finish()
  return true
}

/**
 * Refresh projections after a session log is imported or replaced.
 * DSH 0.2.x had SessionProjectionCache.coldSnapshot(); 0.3.0 removed it.
 * On 0.3.0 write the small set of rows the sidebar reads (title, list
 * metadata, turn boundary) so the session never appears as 「未命名」 until it
 * is opened. Missing keys are cold-folded from the log by DSH. Older caches
 * fall back to deleting the stale row through the same table invalidation
 * dsh-session-manager uses.
 */
function buildMinimalProjectionRows(events) {
  const lastSeq = events.length - 1
  if (lastSeq < 0) return {}
  const rows = {}
  let title
  let meta = { blank: true, lastPromptAt: null }
  let boundary = { openTurnStartSeq: null, lastStepStartSeq: null, lastStepBoundary: null, lastTurn: 0 }
  for (const event of events) {
    const data = event?.data
    if (event?.type === 'session/title' && typeof data?.title === 'string') title = data.title
    if (event?.type === 'turn/start') {
      meta.blank = false
      boundary = { ...boundary, openTurnStartSeq: event.seq, lastTurn: data?.turn }
    } else if (event?.type === 'turn/end') boundary = { ...boundary, openTurnStartSeq: null }
    else if (event?.type === 'step/start') boundary = { ...boundary, lastStepStartSeq: event.seq, lastStepBoundary: { kind: 'start', seq: event.seq } }
    else if (event?.type === 'step/end') boundary = { ...boundary, lastStepBoundary: { kind: 'end', seq: event.seq } }
    if (event?.type === 'user/message' && data?.source?.kind === 'user') meta.lastPromptAt = event.time
  }
  if (title !== undefined) rows.title = { ver: 1, seq: lastSeq, val: title }
  rows.sessionListMetadata = { ver: 1, seq: lastSeq, val: meta }
  rows.turnBoundary = { ver: 2, seq: lastSeq, val: boundary }
  return rows
}

async function refreshProjectionCache(ctx, sessionId, header, inheritedEventCount, events) {
  const cache = ctx.get('sessionProjectionCache')
  if (!cache) return false
  if (typeof cache.coldSnapshot === 'function') {
    try { await Promise.resolve(cache.coldSnapshot(header, inheritedEventCount, events)); return true } catch { /* try table invalidation */ }
  }
  if (typeof cache.put === 'function' && header && Number.isSafeInteger(header.version)) {
    try {
      const identity = {
        formatVersion: header.version,
        createdAt: header.createdAt,
        ...(header.cwd === undefined ? {} : { cwd: header.cwd }),
        isSeeded: Boolean(header.isSeeded),
        inheritedEventCount: Number.isSafeInteger(inheritedEventCount) ? inheritedEventCount : 0,
      }
      await Promise.resolve(cache.put(sessionId, identity, buildMinimalProjectionRows(events)))
      return true
    } catch { /* fall through to deleting the stale row */ }
  }
  try {
    const table = typeof cache.requireTable === 'function' ? cache.requireTable() : cache.table
    if (table && typeof table.delete === 'function') {
      await Promise.resolve(table.delete(sessionId))
      return true
    }
  } catch { /* cache refresh is best effort */ }
  return false
}

async function verifyStored(ctx, persistence, sessionId, expectedCount, options = {}) {
  try {
    const { events } = await readStoredLog(ctx, persistence, sessionId)
    if (events.length !== expectedCount) return false
    assertContiguous(events)
    if (options.validateMerged) {
      validateMergedSessionEvents(events)
      if (options.header) await validateMergedWithDshIfAvailable(options.header, events)
    }
    return true
  } catch { return false }
}

async function appendAll(handle, events) {
  for (let offset = 0; offset < events.length; offset += PAGE) {
    await handle.append(events.slice(offset, offset + PAGE))
  }
}

function buildExportHeader(sourceHeader, id, cwd, idMap) {
  const header = { ...logicalHeader(physicalHeader(sourceHeader, cwd)), id, cwd }
  if (typeof header.parentSession === 'string' && idMap.has(header.parentSession)) {
    header.parentSession = idMap.get(header.parentSession)
  }
  return header
}

/** Rewrite the session's own id inside events when the copy gets a new id. */
function retargetEvents(events, oldId, newId, inheritedEventCount) {
  if (newId === oldId) return events
  return events.map((event) => {
    if (event?.seq < inheritedEventCount) return event
    const data = event?.data
    if (!data || typeof data !== 'object' || Array.isArray(data)) return event
    if (DELIVERY_MARKER_TYPES.has(event.type) && data.sessionId === oldId) {
      return { ...event, data: { ...data, sessionId: newId } }
    }
    if (JOB_TYPES.has(event.type) && data.owner === oldId) {
      return { ...event, data: { ...data, owner: newId } }
    }
    return event
  })
}

/* ------------------------------------------------------------------ */
/* Pack                                                                */
/* ------------------------------------------------------------------ */

async function collectPackSessions(ctx, ws) {
  const persistence = ctx.get('sessionPersistence')
  if (!persistence) throw new Error('sessionPersistence 服务不可用')
  const rootIds = [...new Set(Array.isArray(ws.sessionIds) ? ws.sessionIds.filter((x) => typeof x === 'string') : [])]
  let allSnaps = []
  try { allSnaps = await Promise.resolve(persistence.list()) } catch { allSnaps = [] }
  if (!Array.isArray(allSnaps)) allSnaps = []

  const byParent = new Map()
  const known = new Set()
  for (const snap of allSnaps) {
    const header = snap?.header
    if (!header || typeof header.id !== 'string') continue
    known.add(header.id)
    if (header.origin === 'subagent' && typeof header.parentSession === 'string') {
      const list = byParent.get(header.parentSession) ?? []
      list.push(header.id)
      byParent.set(header.parentSession, list)
    }
  }

  const ordered = []
  const seen = new Set()
  const queue = [...rootIds]
  while (queue.length > 0) {
    const id = queue.shift()
    if (typeof id !== 'string' || seen.has(id)) continue
    seen.add(id)
    ordered.push(id)
    for (const child of byParent.get(id) ?? []) if (!seen.has(child)) queue.push(child)
  }
  return { ids: ordered, missing: rootIds.filter((id) => !known.has(id) && !seen.has(id)) }
}

async function planUploadWorkspace(ctx, sessionId) {
  const cfg = await loadConfig()
  const folder = typeof cfg.folder === 'string' ? cfg.folder.trim() : ''
  if (folder === '') return { ok: false, code: 'no-folder', message: '还没有设置同步文件夹' }
  const ws = await resolveWorkspace(ctx, sessionId)
  const workspacePath = workspaceDirectory(ctx, ws)
  const persistence = ctx.get('sessionPersistence')
  if (!persistence) return { ok: false, code: 'no-persistence', message: 'sessionPersistence 服务不可用' }
  const { ids } = await collectPackSessions(ctx, ws)
  const rootSet = new Set(Array.isArray(ws.sessionIds) ? ws.sessionIds : [])
  const items = []
  for (const id of ids) {
    let st
    try {
      assertSessionId(id)
      st = await localStat(persistence, id)
    } catch { st = undefined }
    if (!st || !st.header) continue
    items.push({
      id,
      title: cachedTitleForHeader(ctx, st.header) ?? null,
      createdAt: Number.isFinite(st.header.createdAt) ? st.header.createdAt : null,
      root: rootSet.has(id),
      origin: typeof st.header.origin === 'string' ? st.header.origin : null,
      parentSession: typeof st.header.parentSession === 'string' ? st.header.parentSession : null,
      isSubagent: st.header.origin === 'subagent',
    })
  }
  return { ok: true, folder, workspace: { title: ws.title, path: workspacePath }, items }
}

async function uploadWorkspace(ctx, sessionId, sessionIds, includeDeliverables = false) {
  const cfg = await loadConfig()
  const folder = typeof cfg.folder === 'string' ? cfg.folder.trim() : ''
  if (folder === '') return { ok: false, code: 'no-folder', message: '还没有设置同步文件夹' }
  const ws = await resolveWorkspace(ctx, sessionId)
  const workspacePath = workspaceDirectory(ctx, ws)
  const persistence = ctx.get('sessionPersistence')
  const deviceId = await ensureDeviceId()

  const { ids } = await collectPackSessions(ctx, ws)
  const rootSet = new Set(Array.isArray(ws.sessionIds) ? ws.sessionIds : [])
  let chosenIds = ids
  if (Array.isArray(sessionIds)) {
    const wanted = new Set(sessionIds.filter((id) => typeof id === 'string'))
    chosenIds = ids.filter((id) => wanted.has(id))
    if (chosenIds.length === 0) return { ok: false, code: 'no-selection', message: '未选择可上传的会话' }
  }
  if (chosenIds.length === 0) return { ok: false, code: 'no-sessions', message: '当前工作区没有可打包的会话' }

  const entries = []
  const sessions = []
  const allEvents = []
  const deliverableSessions = []
  for (const id of chosenIds) {
    try { assertSessionId(id) } catch (e) { return { ok: false, code: 'bad-id', message: messageOf(e) } }
    const st = await localStat(persistence, id)
    if (!st || !st.header) continue
    const { events, inheritedEventCount } = await readStoredLog(ctx, persistence, id)
    assertContiguous(events)
    allEvents.push(events)
    deliverableSessions.push({ sessionId: id, events })
    const canonical = canonicalLog(st.header, events)
    const title = titleOf(events)
    sessions.push({
      id,
      title: title ?? null,
      createdAt: Number.isFinite(st.header.createdAt) ? st.header.createdAt : null,
      updatedAt: updatedAtOf(events, st.header),
      eventCount: events.length,
      inheritedEventCount,
      sha256: sha256(canonical),
      origin: typeof st.header.origin === 'string' ? st.header.origin : null,
      parentSession: typeof st.header.parentSession === 'string' ? st.header.parentSession : null,
      root: rootSet.has(id),
    })
    entries.push({ name: `sessions/${id}.jsonl`, data: canonical })
  }
  if (sessions.length === 0) return { ok: false, code: 'no-sessions', message: '当前工作区没有可打包的会话' }

  let attachmentPack
  try {
    attachmentPack = await collectAttachmentsForPack(allEvents, attachmentsRoot(ctx))
  } catch (error) {
    return { ok: false, code: 'attachment-read-failed', message: `读取本地附件失败: ${messageOf(error)}` }
  }
  for (const entry of attachmentPack.zipEntries) entries.push(entry)

  let deliverablePack = { deliverables: [], zipEntries: [], totalBytes: 0, missing: [] }
  if (includeDeliverables === true) {
    try {
      deliverablePack = await collectDeliverablesForPack(deliverableSessions, workspacePath)
    } catch (error) {
      return { ok: false, code: 'deliverable-read-failed', message: `读取本地成果文件失败: ${messageOf(error)}` }
    }
    for (const entry of deliverablePack.zipEntries) entries.push(entry)
  }
  if (entries.length + 1 > MAX_ZIP_ENTRIES) {
    return { ok: false, code: 'too-many-entries', message: `会话、附件与成果文件条目共 ${entries.length + 1} 个，超过同步包 ${MAX_ZIP_ENTRIES} 个条目的上限` }
  }

  const manifest = {
    format: FORMAT,
    version: FORMAT_VERSION,
    createdAt: Date.now(),
    source: { deviceId, hostname: hostname() },
    workspace: {
      path: workspacePath,
      title: typeof ws.title === 'string' && ws.title !== '' ? ws.title : basename(workspacePath),
    },
    sessions,
    attachments: attachmentPack.attachments,
    deliverables: deliverablePack.deliverables,
  }
  entries.unshift({ name: 'dsh-sync.json', data: JSON.stringify(manifest, null, 2) })
  const zip = createZip(entries)

  await mkdir(folder, { recursive: true })
  const safeName = (basename(manifest.workspace.path || 'workspace') || 'workspace').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 48) || 'workspace'
  const fileName = `DSHsync_${safeName}.zip`
  const finalPath = join(folder, fileName)

  // One pack per workspace: overwrite our own previous upload. Never clobber a
  // pack another computer uploaded for this workspace before it is synced.
  let replaced = false
  const existingStat = await fsStat(finalPath).catch(() => undefined)
  if (existingStat) {
    let existingManifest
    try {
      const existing = readZip(await readFile(finalPath))
      const raw = existing.get('dsh-sync.json')
      existingManifest = raw ? JSON.parse(raw.toString('utf8')) : undefined
    } catch { existingManifest = undefined }
    if (!existingManifest || existingManifest.format !== FORMAT || !isSupportedFormatVersion(existingManifest.version)) {
      return { ok: false, code: 'existing-unreadable', message: `同步文件夹里的 ${fileName} 不是本插件的包，未覆盖` }
    }
    if (!workspaceMatches(existingManifest.workspace, ws, workspacePath)) {
      return { ok: false, code: 'name-conflict', message: `同步文件夹里的 ${fileName} 属于其他工作区，未覆盖` }
    }
    if (existingManifest?.source?.deviceId !== deviceId) {
      return { ok: false, code: 'other-device-pending', message: `同步文件夹里已有另一台电脑的包（${fileName}），请先同步它再上传` }
    }
    replaced = true
  }

  const tmpPath = `${finalPath}.part`
  await writeFile(tmpPath, zip)
  try {
    await renameWithRetry(tmpPath, finalPath)
  } catch (error) {
    await unlink(tmpPath).catch(() => {})
    return { ok: false, code: 'replace-failed', message: `写入同步包失败（文件可能正被同步软件占用，请稍后再试）: ${messageOf(error)}` }
  }

  // Clean up this device's legacy timestamped packs for the same workspace.
  let removedOld = 0
  try {
    for (const name of await readdir(folder)) {
      if (name === fileName || !name.toLowerCase().endsWith('.zip')) continue
      if (!name.startsWith(`DSHsync_${safeName}_`)) continue
      const full = join(folder, name)
      try {
        const existing = readZip(await readFile(full))
        const raw = existing.get('dsh-sync.json')
        if (!raw) continue
        const oldManifest = JSON.parse(raw.toString('utf8'))
        if (oldManifest?.format !== FORMAT || oldManifest?.source?.deviceId !== deviceId) continue
        if (!workspaceMatches(oldManifest.workspace, ws, workspacePath)) continue
        await unlink(full)
        removedOld += 1
      } catch { /* leave unrelated/unreadable files alone */ }
    }
  } catch { /* cleanup is best-effort */ }

  return {
    ok: true,
    fileName,
    replaced,
    removedOld,
    sessionCount: sessions.length,
    attachmentCount: attachmentPack.attachments.length,
    attachmentBytes: attachmentPack.totalBytes,
    missingAttachmentCount: attachmentPack.missing.length,
    deliverablesRequested: includeDeliverables === true,
    deliverableCount: deliverablePack.deliverables.length,
    deliverableBytes: deliverablePack.totalBytes,
    missingDeliverableCount: deliverablePack.missing.length,
    bytes: zip.length,
    folder,
    workspace: { title: manifest.workspace.title, path: manifest.workspace.path },
  }
}

/* ------------------------------------------------------------------ */
/* Sync                                                                */
/* ------------------------------------------------------------------ */

function workspaceMatches(manifestWorkspace, ws, workspacePath) {
  if (!manifestWorkspace || typeof manifestWorkspace !== 'object') return false
  const targetPath = workspacePath
  const targetTitle = ws.title || basename(String(workspacePath || ''))
  if (sameWorkspacePath(manifestWorkspace.path, targetPath)) return true
  if (sameTitle(manifestWorkspace.title, targetTitle)) return true
  return false
}

async function backupArtifact(path, sessionId) {
  const dir = join(backupsDir(), `${Date.now()}-${sessionId}`)
  await mkdir(dir, { recursive: true })
  const dest = join(dir, basename(path))
  await copyFile(path, dest)
  return dest
}

function delay(ms) { return new Promise((resolvePromise) => setTimeout(resolvePromise, ms)) }

const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY', 'EEXIST', 'EAGAIN'])

/**
 * Windows file sync clients (Baidu/OneDrive/…) briefly lock files they are
 * uploading. Retry renames instead of deleting the existing file first, so a
 * failed replacement never leaves the folder without a package.
 */
async function renameWithRetry(from, to, attempts = 15, maxDelay = 2000) {
  let last
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try { await rename(from, to); return }
    catch (error) {
      last = error
      if (!TRANSIENT_RENAME_CODES.has(error?.code)) throw error
      if (attempt < attempts - 1) await delay(Math.min(400 * (attempt + 1), maxDelay))
    }
  }
  throw last
}

async function writeAtomic(path, bytes) {
  const dir = dirname(path)
  const tmp = join(dir, `.${basename(path)}.tmp-${randomUUID()}`)
  await writeFile(tmp, bytes)
  try {
    await renameWithRetry(tmp, path, 5)
  } catch (error) {
    await unlink(tmp).catch(() => {})
    throw error
  }
}

function attachmentsForSessions(packAttachments, parsed) {
  if (packAttachments.length === 0 || parsed.length === 0) return []
  const refs = collectAttachmentRefs(parsed.map((item) => item.events))
  const wanted = new Set([...refs.values()].map((ref) => ref.sha))
  return packAttachments.filter((item) => wanted.has(item.hex))
}

async function describeSyncAction(ctx, persistence, item, ws) {
  try {
    const id = item.header.id
    const localInfo = await localStat(persistence, id)
    if (!localInfo || !localInfo.header) {
      const targetEnvironmentId = workspaceEnvironmentId(ws)
      normalizePackEnvironmentEvents(item.events, targetEnvironmentId)
      return { action: 'create', environmentId: targetEnvironmentId }
    }
    const local = await readStoredLog(ctx, persistence, id)
    const localEvents = local.events
    // Keep a session that already follows another local environment there;
    // otherwise make the workspace's default explicit. Both planning and
    // writing use this same target so a normalized pack cannot change action.
    const targetEnvironmentId = followedEnvironmentId(localEvents) ?? workspaceEnvironmentId(ws)
    const packEvents = normalizePackEnvironmentEvents(item.events, targetEnvironmentId)
    const common = eventPrefixLength(localEvents, packEvents)
    if (common === packEvents.length) return { action: 'identical', localInfo, environmentId: targetEnvironmentId }
    if (common === localEvents.length) {
      if (local.live !== undefined) return { action: 'skip-live', localInfo }
      if (typeof localInfo.formatStatus === 'string' && localInfo.formatStatus !== 'current') return { action: 'skip-format', localInfo }
      if (item.header.version !== 4 || (localInfo.header.version !== undefined && localInfo.header.version !== 4)) return { action: 'skip-format', localInfo }
      return { action: 'overwrite', localInfo, environmentId: targetEnvironmentId }
    }

    // Diverged event streams: first check whether one side's *visible*
    // conversation is already a superset of the other (normal after a merge).
    // Do not use raw events here: compacted/pruned messages are intentionally
    // not revived by a merge, so raw-key containment would misclassify a
    // completed merge as still divergent.
    const localKeys = new Set(collectVisibleConversationUnits(localEvents).map(mergeUnitSignature))
    const packKeys = new Set(collectVisibleConversationUnits(packEvents).map(mergeUnitSignature))
    const packContained = packKeys.size > 0 && [...packKeys].every((key) => localKeys.has(key))
    if (packContained) return { action: 'identical', localInfo, environmentId: targetEnvironmentId }
    const localContained = localKeys.size > 0 && [...localKeys].every((key) => packKeys.has(key))
    if (localContained) {
      if (local.live !== undefined) return { action: 'skip-live', localInfo }
      if (typeof localInfo.formatStatus === 'string' && localInfo.formatStatus !== 'current') return { action: 'skip-format', localInfo }
      if (item.header.version !== 4 || (localInfo.header.version !== undefined && localInfo.header.version !== 4)) return { action: 'skip-format', localInfo }
      return { action: 'overwrite', localInfo, environmentId: targetEnvironmentId }
    }

    if (local.live !== undefined) return { action: 'skip-live', localInfo }
    if (typeof localInfo.formatStatus === 'string' && localInfo.formatStatus !== 'current') return { action: 'skip-format', localInfo }
    if (item.header.version !== 4 || (localInfo.header.version !== undefined && localInfo.header.version !== 4)) return { action: 'skip-format', localInfo }
    if (localInfo.header.isSeeded === true || item.header.isSeeded === true || local.inheritedEventCount > 0 || item.inheritedEventCount > 0) {
      return { action: 'failed', message: 'fork/seed 会话暂不支持历史合并', localInfo }
    }
    // Fail fast during preflight if the two histories cannot be merged safely.
    mergeSessionEvents(localEvents, packEvents)
    return { action: 'merge', localInfo, environmentId: targetEnvironmentId }
  } catch (error) {
    return { action: 'failed', message: messageOf(error) }
  }
}

async function applyPack(ctx, ws, parsed, packAttachments = [], packDeliverables = []) {
  const persistence = ctx.get('sessionPersistence')
  const sessions = ctx.get('sessions')
  const workspacePath = workspaceDirectory(ctx, ws)
  const result = { imported: [], overwritten: [], merged: [], identical: [], failures: [], changed: false }
  result.attachmentCount = packAttachments.length
  result.attachmentsImported = 0
  result.attachmentsExisting = 0
  result.deliverableCount = packDeliverables.length
  result.deliverablesImported = 0
  result.deliverablesOverwritten = 0
  result.deliverablesExisting = 0
  result.deliverableBackups = []

  // Attachments are immutable and content-addressed. Import them before any
  // session write so a newly enabled session never references a missing object.
  if (packAttachments.length > 0) {
    const attachmentOutcome = await importPackAttachments(packAttachments, attachmentsRoot(ctx))
    result.attachmentsImported = attachmentOutcome.imported
    result.attachmentsExisting = attachmentOutcome.existing
    for (const failure of attachmentOutcome.failures) {
      result.failures.push({ id: failure.attachmentId, reason: `附件（${failure.kind}）: ${failure.message}` })
    }
    if (attachmentOutcome.imported > 0) result.changed = true
    if (attachmentOutcome.failures.length > 0) return result
  }

  // Deliverables are workspace files explicitly presented by the selected
  // sessions. Import them before the session loop so path rewrites can point
  // at files that already exist locally.
  if (packDeliverables.length > 0) {
    const deliverableOutcome = await importPackDeliverables(packDeliverables, workspacePath, backupsDir())
    result.deliverablesImported = deliverableOutcome.imported
    result.deliverablesOverwritten = deliverableOutcome.overwritten
    result.deliverablesExisting = deliverableOutcome.existing
    result.deliverableBackups = deliverableOutcome.backups
    for (const failure of deliverableOutcome.failures) {
      result.failures.push({ id: failure.path, reason: `成果文件（${failure.sessionId}）: ${failure.reason}` })
    }
    if (deliverableOutcome.imported + deliverableOutcome.overwritten > 0) result.changed = true
  }

  // Preflight: compare timestamps and pick an action for every session.
  const plan = []
  for (const item of parsed) {
    const pre = await describeSyncAction(ctx, persistence, item, ws)
    plan.push({ ...item, ...pre })
  }

  // Assign new ids for sessions that must be copies (local is newer).
  const idMap = new Map()
  for (const item of plan) {
    if (item.action !== 'newid') continue
    let nid
    for (let attempt = 0; attempt < 20; attempt += 1) {
      nid = `session-${randomUUID()}`
      if (await localStat(persistence, nid) === undefined && ![...idMap.values()].includes(nid)) break
      nid = undefined
    }
    if (nid === undefined) { item.action = 'failed'; item.message = '无法分配新的会话 id'; continue }
    idMap.set(item.header.id, nid)
  }

  for (const item of plan) {
    const oldId = item.header.id
    const rewrites = deliverablePathRewrites(packDeliverables, oldId, workspacePath)
    if (item.action === 'identical') {
      // A session can be textually identical while its recorded deliverable
      // paths still point at the source computer. Re-home those paths once the
      // files are present, without changing the conversation.
      try {
        if (rewrites.size > 0 && sessions?.get?.(oldId) === undefined) {
          const local = await readStoredLog(ctx, persistence, oldId)
          const rewritten = rewriteDeliverablePaths(local.events, rewrites)
          if (JSON.stringify(rewritten) !== JSON.stringify(local.events)) {
            const st = await localStat(persistence, oldId)
            const path = st?.location?.path
            if (typeof path !== 'string' || path === '') throw new Error('会话没有可写的日志文件')
            const newHeader = { ...logicalHeader(physicalHeader(st.header, workspacePath)), cwd: workspacePath }
            const backup = await backupArtifact(path, oldId)
            await writeAtomic(path, encodeStoredLog(path, newHeader, rewritten))
            const ok = await verifyStored(ctx, persistence, oldId, rewritten.length, { header: physicalHeader(st.header, workspacePath), validateMerged: false })
            if (!ok) {
              await copyFile(backup, path)
              throw new Error('成果文件路径改写后回读校验失败，已恢复原文件')
            }
            await refreshProjectionCache(ctx, oldId, newHeader, local.inheritedEventCount ?? 0, rewritten)
            result.changed = true
          }
        }
      } catch (error) {
        result.failures.push({ id: oldId, reason: `改写成果文件路径失败: ${messageOf(error)}` })
      }
      result.identical.push(oldId)
      continue
    }
    if (item.action === 'failed') { result.failures.push({ id: oldId, reason: item.message ?? '预检失败' }); continue }
    if (item.action === 'skip-live') { result.failures.push({ id: oldId, reason: '会话当前打开/运行中，未修改（切到别的会话后再同步）' }); continue }
    if (item.action === 'skip-format') { result.failures.push({ id: oldId, reason: '会话格式需要迁移，未覆盖' }); continue }

    try {
      if (item.action === 'merge') {
        if (sessions?.get?.(oldId) !== undefined) {
          result.failures.push({ id: oldId, reason: '会话当前打开/运行中，未合并（切到别的会话后再同步）' })
          continue
        }
        const st = await localStat(persistence, oldId)
        const path = st?.location?.path
        if (typeof path !== 'string' || path === '') throw new Error('会话没有可合并的日志文件')
        const local = await readStoredLog(ctx, persistence, oldId)
        const packEvents = normalizePackEnvironmentEvents(item.events, item.environmentId)
        const mergedEvents = mergeSessionEvents(local.events, rewriteDeliverablePaths(packEvents, rewrites))
        if (mergedEvents.length > MAX_EVENTS) throw new Error('合并后的会话事件数超过上限')
        const physicalValidationHeader = physicalHeader(st.header, workspacePath)
        await validateMergedWithDshIfAvailable(physicalValidationHeader, mergedEvents)
        const newHeader = { ...logicalHeader(physicalValidationHeader), cwd: workspacePath }
        const bytes = encodeStoredLog(path, newHeader, mergedEvents)
        const backup = await backupArtifact(path, oldId)
        await writeAtomic(path, bytes)
        const ok = await verifyStored(ctx, persistence, oldId, mergedEvents.length, { header: physicalValidationHeader, validateMerged: true })
        if (!ok) {
          await copyFile(backup, path)
          throw new Error('合并后回读校验失败，已恢复原文件')
        }
        await refreshProjectionCache(ctx, oldId, newHeader, local.inheritedEventCount ?? 0, mergedEvents)
        result.merged.push({ id: oldId, backup, eventCount: mergedEvents.length })
        result.changed = true
        continue
      }

      if (item.action === 'overwrite') {
        if (sessions?.get?.(oldId) !== undefined) {
          result.failures.push({ id: oldId, reason: '会话当前打开/运行中，未覆盖（切到别的会话后再同步）' })
          continue
        }
        const st = await localStat(persistence, oldId)
        const path = st?.location?.path
        if (typeof path !== 'string' || path === '') throw new Error('会话没有可覆盖的日志文件')
        const newHeader = { ...logicalHeader(physicalHeader(item.header, workspacePath)), cwd: workspacePath }
        const packEvents = normalizePackEnvironmentEvents(item.events, item.environmentId)
        const rewrittenEvents = rewriteDeliverablePaths(packEvents, rewrites)
        const bytes = encodeStoredLog(path, newHeader, rewrittenEvents)
        const backup = await backupArtifact(path, oldId)
        await writeAtomic(path, bytes)
        const ok = await verifyStored(ctx, persistence, oldId, rewrittenEvents.length)
        if (!ok) {
          await copyFile(backup, path)
          throw new Error('覆盖后回读校验失败，已恢复原文件')
        }
        await refreshProjectionCache(ctx, oldId, newHeader, item.inheritedEventCount, rewrittenEvents)
        result.overwritten.push({ id: oldId, backup })
        result.changed = true
        continue
      }

      // create (absent locally) or newid (local newer)
      const targetId = item.action === 'newid' ? idMap.get(oldId) : oldId
      const header = buildExportHeader(item.header, targetId, workspacePath, idMap)
      const packEvents = normalizePackEnvironmentEvents(item.events, item.environmentId)
      const events = rewriteDeliverablePaths(retargetEvents(packEvents, oldId, targetId, item.inheritedEventCount), rewrites)
      const handle = await persistence.create(header, { inheritedEventCount: item.inheritedEventCount })
      try {
        await appendAll(handle, events)
        await handle.flush()
      } catch (error) {
        try { await handle.close() } catch { /* ignore */ }
        throw error
      }
      try { await handle.close() } catch { /* ignore */ }

      const ok = await verifyStored(ctx, persistence, targetId, events.length)
      if (!ok) throw new Error('导入后回读校验失败')

      const isSubagent = header.origin === 'subagent'
      if (!isSubagent && typeof ws.attachSession === 'function') {
        try { await ws.attachSession(targetId) } catch { /* session still exists even if attach fails */ }
      }
      await refreshProjectionCache(ctx, targetId, header, item.inheritedEventCount, events)
      result.imported.push({ sourceId: oldId, id: targetId, copy: item.action === 'newid' })
      result.changed = true
    } catch (error) {
      result.failures.push({ id: oldId, reason: messageOf(error) })
    }
  }
  return result
}

async function planSyncWorkspace(ctx, sessionId) {
  const cfg = await loadConfig()
  const folder = typeof cfg.folder === 'string' ? cfg.folder.trim() : ''
  if (folder === '') return { ok: false, code: 'no-folder', message: '还没有设置同步文件夹' }
  const ws = await resolveWorkspace(ctx, sessionId)
  const workspacePath = workspaceDirectory(ctx, ws)
  const persistence = ctx.get('sessionPersistence')
  if (!persistence) return { ok: false, code: 'no-persistence', message: 'sessionPersistence 服务不可用' }
  const deviceId = await ensureDeviceId()

  let files
  try { files = (await readdir(folder)).filter((f) => /\.zip$/i.test(f)).sort() } catch (error) {
    return { ok: false, code: 'read-folder-failed', message: `读取同步文件夹失败: ${messageOf(error)}` }
  }

  const items = []
  const skippedPackages = []
  for (const file of files) {
    const filePath = join(folder, file)
    let entries
    try { entries = readZip(await readFile(filePath)) } catch (error) {
      skippedPackages.push({ file, reason: 'zip-error', message: messageOf(error) })
      continue
    }
    let manifest
    try {
      const raw = entries.get('dsh-sync.json')
      if (!raw) throw new Error('缺少 dsh-sync.json')
      manifest = JSON.parse(raw.toString('utf8'))
    } catch (error) {
      skippedPackages.push({ file, reason: 'bad-manifest', message: messageOf(error) })
      continue
    }
    if (manifest?.format !== FORMAT || !isSupportedFormatVersion(manifest.version) || !Array.isArray(manifest.sessions)) {
      skippedPackages.push({ file, reason: 'bad-manifest', message: '压缩包格式或版本不支持' })
      continue
    }
    if (manifest?.source?.deviceId === deviceId) {
      skippedPackages.push({ file, reason: 'own-upload', message: '本机上传的包，跳过' })
      continue
    }
    if (!workspaceMatches(manifest.workspace, ws, workspacePath)) {
      skippedPackages.push({
        file,
        reason: 'other-workspace',
        message: `不是当前工作区的包（包内工作区: ${manifest.workspace?.title ?? '?'}）`,
      })
      continue
    }

    let packDeliverables
    try {
      validatePackAttachments(manifest.version, manifest.attachments, entries)
    } catch (error) {
      skippedPackages.push({ file, reason: 'bad-attachments', message: messageOf(error) })
      continue
    }
    try {
      packDeliverables = validatePackDeliverables(manifest.version, manifest.deliverables, entries)
    } catch (error) {
      skippedPackages.push({ file, reason: 'bad-deliverables', message: messageOf(error) })
      continue
    }

    const parsed = []
    let fatal
    for (const meta of manifest.sessions) {
      try {
        const id = assertSessionId(meta?.id)
        const raw = entries.get(`sessions/${id}.jsonl`)
        if (!raw) throw new Error('缺少会话文件')
        if (sha256(raw) !== meta.sha256) throw new Error('sha256 校验失败')
        const { header, events } = parseCanonical(raw)
        if (header.id !== id) throw new Error('header.id 与清单不一致')
        assertContiguous(events)
        if (events.length !== meta.eventCount) throw new Error('事件数与清单不一致')
        const inherited = Number.isSafeInteger(meta.inheritedEventCount) ? meta.inheritedEventCount : 0
        if (inherited < 0 || inherited > events.length) throw new Error('inheritedEventCount 超出范围')
        parsed.push({ meta, header, events, inheritedEventCount: inherited, updatedAt: updatedAtOf(events, header) })
      } catch (error) {
        fatal = `${String(meta?.id ?? '?')}: ${messageOf(error)}`
        break
      }
    }
    if (fatal !== undefined) {
      skippedPackages.push({ file, reason: 'bad-pack', message: fatal })
      continue
    }

    for (const item of parsed) {
      const pre = await describeSyncAction(ctx, persistence, item, ws)
      items.push({
        file,
        id: item.header.id,
        title: titleOf(item.events) ?? null,
        createdAt: Number.isFinite(item.header.createdAt) ? item.header.createdAt : null,
        updatedAt: item.updatedAt,
        eventCount: item.events.length,
        origin: typeof item.header.origin === 'string' ? item.header.origin : null,
        parentSession: typeof item.header.parentSession === 'string' ? item.header.parentSession : null,
        root: item.meta?.root === true,
        deliverableCount: packDeliverables.filter((deliverable) => deliverable.sessionId === item.header.id).length,
        action: pre.action,
        selectable: ['create', 'overwrite', 'merge', 'newid', 'identical'].includes(pre.action),
        ...(typeof pre.message === 'string' ? { message: pre.message } : {}),
        sourceHostname: typeof manifest?.source?.hostname === 'string' ? manifest.source.hostname : null,
      })
    }
  }
  return { ok: true, folder, workspace: { title: ws.title, path: workspacePath }, items, skippedPackages }
}

async function syncWorkspace(ctx, sessionId, selection) {
  const cfg = await loadConfig()
  const folder = typeof cfg.folder === 'string' ? cfg.folder.trim() : ''
  if (folder === '') return { ok: false, code: 'no-folder', message: '还没有设置同步文件夹' }
  const ws = await resolveWorkspace(ctx, sessionId)
  const workspacePath = workspaceDirectory(ctx, ws)
  const persistence = ctx.get('sessionPersistence')
  if (!persistence) return { ok: false, code: 'no-persistence', message: 'sessionPersistence 服务不可用' }
  const deviceId = await ensureDeviceId()
  const hasSelection = Array.isArray(selection)
  const selectedByFile = new Map()
  if (hasSelection) {
    for (const pair of selection) {
      if (!pair || typeof pair.file !== 'string' || typeof pair.id !== 'string') continue
      let set = selectedByFile.get(pair.file)
      if (!set) {
        set = new Set()
        selectedByFile.set(pair.file, set)
      }
      set.add(pair.id)
    }
    if (selectedByFile.size === 0) return { ok: false, code: 'no-selection', message: '未选择要同步的会话' }
  }

  let files
  try { files = (await readdir(folder)).filter((f) => /\.zip$/i.test(f)).sort() } catch (error) {
    return { ok: false, code: 'read-folder-failed', message: `读取同步文件夹失败: ${messageOf(error)}` }
  }

  const report = {
    ok: true,
    folder,
    workspace: { title: ws.title, path: workspacePath },
    processed: [],
    skippedPackages: [],
    deleted: 0,
    reload: false,
  }

  for (const file of files) {
    const filePath = join(folder, file)
    let entries
    try { entries = readZip(await readFile(filePath)) } catch (error) {
      report.skippedPackages.push({ file, reason: 'zip-error', message: messageOf(error) })
      continue
    }
    let manifest
    try {
      const raw = entries.get('dsh-sync.json')
      if (!raw) throw new Error('缺少 dsh-sync.json')
      manifest = JSON.parse(raw.toString('utf8'))
    } catch (error) {
      report.skippedPackages.push({ file, reason: 'bad-manifest', message: messageOf(error) })
      continue
    }
    if (manifest?.format !== FORMAT || !isSupportedFormatVersion(manifest.version) || !Array.isArray(manifest.sessions)) {
      report.skippedPackages.push({ file, reason: 'bad-manifest', message: '压缩包格式或版本不支持' })
      continue
    }
    if (manifest?.source?.deviceId === deviceId) {
      report.skippedPackages.push({ file, reason: 'own-upload', message: '本机上传的包，跳过' })
      continue
    }
    if (!workspaceMatches(manifest.workspace, ws, workspacePath)) {
      report.skippedPackages.push({
        file,
        reason: 'other-workspace',
        message: `不是当前工作区的包（包内工作区: ${manifest.workspace?.title ?? '?'}）`,
      })
      continue
    }

    // Validate every attachment and session in the pack before writing anything.
    let packAttachments
    let packDeliverables
    try {
      packAttachments = validatePackAttachments(manifest.version, manifest.attachments, entries)
    } catch (error) {
      report.skippedPackages.push({ file, reason: 'bad-attachments', message: messageOf(error) })
      continue
    }
    try {
      packDeliverables = validatePackDeliverables(manifest.version, manifest.deliverables, entries)
    } catch (error) {
      report.skippedPackages.push({ file, reason: 'bad-deliverables', message: messageOf(error) })
      continue
    }

    // Preflight every session in the pack before writing anything.
    const parsed = []
    let fatal
    for (const meta of manifest.sessions) {
      try {
        const id = assertSessionId(meta?.id)
        const raw = entries.get(`sessions/${id}.jsonl`)
        if (!raw) throw new Error('缺少会话文件')
        if (sha256(raw) !== meta.sha256) throw new Error('sha256 校验失败')
        const { header, events } = parseCanonical(raw)
        if (header.id !== id) throw new Error('header.id 与清单不一致')
        assertContiguous(events)
        if (events.length !== meta.eventCount) throw new Error('事件数与清单不一致')
        const inherited = Number.isSafeInteger(meta.inheritedEventCount) ? meta.inheritedEventCount : 0
        if (inherited < 0 || inherited > events.length) throw new Error('inheritedEventCount 超出范围')
        parsed.push({ meta, header, events, inheritedEventCount: inherited, updatedAt: updatedAtOf(events, header) })
      } catch (error) {
        fatal = `${String(meta?.id ?? '?')}: ${messageOf(error)}`
        break
      }
    }
    if (fatal !== undefined) {
      report.skippedPackages.push({ file, reason: 'bad-pack', message: fatal })
      continue
    }

    const fileSelection = hasSelection ? selectedByFile.get(file) : undefined
    if (hasSelection && (!fileSelection || fileSelection.size === 0)) continue
    const selectedParsed = hasSelection ? parsed.filter((item) => fileSelection.has(item.header.id)) : parsed
    if (selectedParsed.length === 0) continue
    const selectedIds = new Set(selectedParsed.map((item) => item.header.id))
    const selectedAttachments = hasSelection ? attachmentsForSessions(packAttachments, selectedParsed) : packAttachments
    const selectedDeliverables = hasSelection ? deliverablesForSessions(packDeliverables, [...selectedIds]) : packDeliverables
    const outcome = await applyPack(ctx, ws, selectedParsed, selectedAttachments, selectedDeliverables)
    const entry = { file, ...outcome, deleted: false }
    if (hasSelection) {
      entry.selectedCount = selectedParsed.length
      entry.unselectedCount = parsed.length - selectedParsed.length
    }
    report.processed.push(entry)
    if (outcome.changed) report.reload = true
    const allSelected = !hasSelection || parsed.every((item) => selectedIds.has(item.header.id))
    const handled = outcome.imported.length + outcome.overwritten.length + outcome.merged.length + outcome.identical.length
    const clean = allSelected && outcome.failures.length === 0 && handled > 0
    if (clean) {
      try {
        await unlink(filePath)
        entry.deleted = true
        report.deleted += 1
      } catch (error) {
        entry.deleteError = messageOf(error)
      }
    }
  }
  return report
}

/* ------------------------------------------------------------------ */
/* HTTP                                                                */
/* ------------------------------------------------------------------ */

function isAcceptableOrigin(request) {
  const origin = request.headers.origin
  if (origin === undefined) return true
  if (origin === 'null') return false
  try { return new URL(origin).host === request.headers.host } catch { return false }
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function readBody(req) {
  return new Promise((resolvePromise, reject) => {
    const chunks = []
    let size = 0
    const timer = setTimeout(() => { reject(new Error('请求体超时')); req.destroy() }, 20_000)
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) { clearTimeout(timer); reject(new Error('请求体过大')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => { clearTimeout(timer); resolvePromise(Buffer.concat(chunks).toString('utf8')) })
    req.on('error', (error) => { clearTimeout(timer); reject(error) })
  })
}

async function readJson(req) {
  const raw = await readBody(req)
  if (raw.trim() === '') return {}
  try { return JSON.parse(raw) } catch { throw new Error('请求体不是合法 JSON') }
}

export function apply(ctx) {
  const handler = async (req, res, peer) => {
    try {
      // DSH 0.3.0 passes the admitted Peer to authenticated HTTP handlers. Older
      // DSH versions pass nothing; only a present non-owner peer is rejected.
      if (peer !== undefined && peer?.principal?.kind !== 'owner') {
        return sendJson(res, 403, { ok: false, code: 'forbidden', message: '仅允许本机所有者操作' })
      }
      if (!isAcceptableOrigin(req)) return sendJson(res, 403, { ok: false, code: 'forbidden', message: '拒绝了跨站请求' })
      const url = new URL(req.url ?? '/', 'http://localhost')
      const path = url.pathname

      if (req.method === 'GET' && path === `${ROUTE}/status`) {
        const sessionId = url.searchParams.get('sessionId') ?? ''
        let ws
        let workspacePath
        try {
          ws = await resolveWorkspace(ctx, sessionId)
          workspacePath = workspaceDirectory(ctx, ws)
        } catch (error) {
          return sendJson(res, 404, { ok: false, code: 'workspace-not-found', message: messageOf(error) })
        }
        const cfg = await loadConfig()
        const folder = typeof cfg.folder === 'string' ? cfg.folder : ''
        return sendJson(res, 200, {
          ok: true,
          folder,
          configured: folder.trim() !== '',
          workspace: { id: ws.id ?? null, title: ws.title ?? '', path: workspacePath },
        })
      }

      if (req.method === 'GET' && path === `${ROUTE}/plan`) {
        const op = url.searchParams.get('op') ?? ''
        const sessionId = url.searchParams.get('sessionId') ?? ''
        if (op !== 'upload' && op !== 'sync') {
          return sendJson(res, 400, { ok: false, code: 'bad-op', message: 'op 必须是 upload 或 sync' })
        }
        const result = op === 'upload' ? await planUploadWorkspace(ctx, sessionId) : await planSyncWorkspace(ctx, sessionId)
        return sendJson(res, result.ok ? 200 : 400, result)
      }

      if (req.method === 'POST' && path === `${ROUTE}/config`) {
        const body = await readJson(req)
        const folderRaw = typeof body.folder === 'string' ? body.folder.trim() : ''
        if (folderRaw !== '') {
          if (!isAbsolute(folderRaw)) {
            return sendJson(res, 400, { ok: false, code: 'bad-path', message: '同步文件夹需要填绝对路径' })
          }
          try {
            await mkdir(folderRaw, { recursive: true })
            const st = await fsStat(folderRaw)
            if (!st.isDirectory()) throw new Error('不是目录')
          } catch (error) {
            return sendJson(res, 400, { ok: false, code: 'bad-folder', message: `同步文件夹不可用: ${messageOf(error)}` })
          }
        }
        const saved = await saveConfig({ folder: folderRaw === '' ? '' : resolve(folderRaw) })
        return sendJson(res, 200, { ok: true, folder: saved.folder })
      }

      if (req.method === 'POST' && path === `${ROUTE}/upload`) {
        const body = await readJson(req)
        const sessionIds = Array.isArray(body.sessionIds) ? body.sessionIds.filter((id) => typeof id === 'string') : undefined
        const result = await uploadWorkspace(ctx, typeof body.sessionId === 'string' ? body.sessionId : '', sessionIds, body.includeDeliverables === true)
        return sendJson(res, result.ok ? 200 : 400, result)
      }

      if (req.method === 'POST' && path === `${ROUTE}/sync`) {
        const body = await readJson(req)
        let selection
        if (body.selection !== undefined) {
          if (!Array.isArray(body.selection)) {
            return sendJson(res, 400, { ok: false, code: 'bad-selection', message: 'selection 必须是数组' })
          }
          selection = body.selection
            .filter((pair) => pair && typeof pair.file === 'string' && typeof pair.id === 'string')
            .map((pair) => ({ file: pair.file, id: pair.id }))
        }
        const result = await syncWorkspace(ctx, typeof body.sessionId === 'string' ? body.sessionId : '', selection)
        return sendJson(res, 200, result)
      }

      return sendJson(res, 404, { ok: false, code: 'not-found', message: `unknown route ${req.method} ${path}` })
    } catch (error) {
      if (!res.headersSent) sendJson(res, 500, { ok: false, code: 'internal', message: messageOf(error) })
      else res.destroy()
    }
  }

  const dispose = ctx.webServer.register({ kind: 'prefix', path: ROUTE, auth: 'required', handler })
  ctx.effect(() => dispose, 'dsh-sync-folder: http')
}

// Exported for host-side integration tests; the Cordis entry point remains apply().
export { uploadWorkspace, syncWorkspace, planUploadWorkspace, planSyncWorkspace, mergeSessionEvents, validateMergedSessionEvents, inspectMergeCandidates }
