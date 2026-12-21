/**
 * dsh-sync-folder — Host half.
 *
 * Exposes four same-origin endpoints under /sync-folder:
 *   GET  /status?sessionId=…   current folder + workspace info
 *   POST /config               save the local sync folder
 *   POST /upload               pack the workspace's sessions into a ZIP in the folder
 *   POST /sync                 import matching ZIPs from the folder
 *
 * Sync rules: compare each session's last event time against the local copy.
 *   - no local session             → create it (same id, local title/history)
 *   - pack newer                   → overwrite the local session (cold sessions only)
 *   - local newer                  → keep local, import the pack as a new session
 *   - equal                        → skip
 * Packs uploaded by this machine are never consumed here. A pack is deleted only
 * when every session in it was handled without failure.
 */
import { hostname } from 'node:os'
import { join, basename, resolve, dirname, isAbsolute } from 'node:path'
import { mkdir, readFile, writeFile, readdir, rename, unlink, copyFile, stat as fsStat } from 'node:fs/promises'
import { randomUUID, createHash } from 'node:crypto'
import { zstdCompressSync, constants as zc } from 'node:zlib'
import { createZip, readZip } from './lib/zip.js'

export const name = 'dsh-sync-folder'
export const inject = ['webServer']

const ROUTE = '/sync-folder'
const FORMAT = 'dsh-sync-folder'
const FORMAT_VERSION = 1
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
 * Refresh projections after a session log is imported or replaced.
 * DSH 0.2.x had SessionProjectionCache.coldSnapshot(); 0.3.0 removed it.
 * Its cache is derived data, so drop the stale row through the same table
 * invalidation dsh-session-manager uses; the next cold read refolds from the log.
 */
async function refreshProjectionCache(ctx, sessionId, header, inheritedEventCount, events) {
  const cache = ctx.get('sessionProjectionCache')
  if (!cache) return false
  if (typeof cache.coldSnapshot === 'function') {
    try { await Promise.resolve(cache.coldSnapshot(header, inheritedEventCount, events)); return true } catch { /* try table invalidation */ }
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

async function verifyStored(ctx, persistence, sessionId, expectedCount) {
  try {
    const { events } = await readStoredLog(ctx, persistence, sessionId)
    if (events.length !== expectedCount) return false
    assertContiguous(events)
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

async function uploadWorkspace(ctx, sessionId) {
  const cfg = await loadConfig()
  const folder = typeof cfg.folder === 'string' ? cfg.folder.trim() : ''
  if (folder === '') return { ok: false, code: 'no-folder', message: '还没有设置同步文件夹' }
  const ws = await resolveWorkspace(ctx, sessionId)
  const persistence = ctx.get('sessionPersistence')
  const deviceId = await ensureDeviceId()

  const { ids } = await collectPackSessions(ctx, ws)
  const rootSet = new Set(Array.isArray(ws.sessionIds) ? ws.sessionIds : [])
  if (ids.length === 0) return { ok: false, code: 'no-sessions', message: '当前工作区没有可打包的会话' }

  const entries = []
  const sessions = []
  for (const id of ids) {
    try { assertSessionId(id) } catch (e) { return { ok: false, code: 'bad-id', message: messageOf(e) } }
    const st = await localStat(persistence, id)
    if (!st || !st.header) continue
    const { events, inheritedEventCount } = await readStoredLog(ctx, persistence, id)
    assertContiguous(events)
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

  const manifest = {
    format: FORMAT,
    version: FORMAT_VERSION,
    createdAt: Date.now(),
    source: { deviceId, hostname: hostname() },
    workspace: {
      path: typeof ws.path === 'string' ? ws.path : '',
      title: typeof ws.title === 'string' ? ws.title : basename(String(ws.path || 'workspace')),
    },
    sessions,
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
    if (!existingManifest || existingManifest.format !== FORMAT || existingManifest.version !== FORMAT_VERSION) {
      return { ok: false, code: 'existing-unreadable', message: `同步文件夹里的 ${fileName} 不是本插件的包，未覆盖` }
    }
    if (!workspaceMatches(existingManifest.workspace, ws)) {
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
        if (!workspaceMatches(oldManifest.workspace, ws)) continue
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
    bytes: zip.length,
    folder,
    workspace: { title: manifest.workspace.title, path: manifest.workspace.path },
  }
}

/* ------------------------------------------------------------------ */
/* Sync                                                                */
/* ------------------------------------------------------------------ */

function workspaceMatches(manifestWorkspace, ws) {
  if (!manifestWorkspace || typeof manifestWorkspace !== 'object') return false
  const targetPath = ws.path
  const targetTitle = ws.title || basename(String(ws.path || ''))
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

async function applyPack(ctx, ws, parsed) {
  const persistence = ctx.get('sessionPersistence')
  const sessions = ctx.get('sessions')
  const result = { imported: [], overwritten: [], identical: [], failures: [], changed: false }

  // Preflight: compare timestamps and pick an action for every session.
  const plan = []
  for (const item of parsed) {
    const id = item.header.id
    let action
    let localInfo
    try {
      localInfo = await localStat(persistence, id)
      if (!localInfo || !localInfo.header) {
        action = 'create'
      } else {
        const local = await readStoredLog(ctx, persistence, id)
        const localUpdated = updatedAtOf(local.events, localInfo.header)
        if (item.updatedAt === localUpdated) action = 'identical'
        else if (item.updatedAt > localUpdated) {
          if (local.live !== undefined) action = 'skip-live'
          else if (typeof localInfo.formatStatus === 'string' && localInfo.formatStatus !== 'current') action = 'skip-format'
          else if (item.header.version !== 4 || (localInfo.header.version !== undefined && localInfo.header.version !== 4)) action = 'skip-format'
          else action = 'overwrite'
        } else {
          action = 'newid'
        }
      }
    } catch (error) {
      plan.push({ ...item, action: 'failed', message: messageOf(error) })
      continue
    }
    plan.push({ ...item, action, localInfo })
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
    if (item.action === 'identical') { result.identical.push(oldId); continue }
    if (item.action === 'failed') { result.failures.push({ id: oldId, reason: item.message ?? '预检失败' }); continue }
    if (item.action === 'skip-live') { result.failures.push({ id: oldId, reason: '会话当前打开/运行中，未覆盖（切到别的会话后再同步）' }); continue }
    if (item.action === 'skip-format') { result.failures.push({ id: oldId, reason: '会话格式需要迁移，未覆盖' }); continue }

    try {
      if (item.action === 'overwrite') {
        if (sessions?.get?.(oldId) !== undefined) {
          result.failures.push({ id: oldId, reason: '会话当前打开/运行中，未覆盖（切到别的会话后再同步）' })
          continue
        }
        const st = await localStat(persistence, oldId)
        const path = st?.location?.path
        if (typeof path !== 'string' || path === '') throw new Error('会话没有可覆盖的日志文件')
        const newHeader = { ...logicalHeader(physicalHeader(item.header, ws.path)), cwd: ws.path }
        const bytes = encodeStoredLog(path, newHeader, item.events)
        const backup = await backupArtifact(path, oldId)
        await writeAtomic(path, bytes)
        const ok = await verifyStored(ctx, persistence, oldId, item.events.length)
        if (!ok) {
          await copyFile(backup, path)
          throw new Error('覆盖后回读校验失败，已恢复原文件')
        }
        await refreshProjectionCache(ctx, oldId, newHeader, item.inheritedEventCount, item.events)
        result.overwritten.push({ id: oldId, backup })
        result.changed = true
        continue
      }

      // create (absent locally) or newid (local newer)
      const targetId = item.action === 'newid' ? idMap.get(oldId) : oldId
      const header = buildExportHeader(item.header, targetId, ws.path, idMap)
      const events = retargetEvents(item.events, oldId, targetId, item.inheritedEventCount)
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

async function syncWorkspace(ctx, sessionId) {
  const cfg = await loadConfig()
  const folder = typeof cfg.folder === 'string' ? cfg.folder.trim() : ''
  if (folder === '') return { ok: false, code: 'no-folder', message: '还没有设置同步文件夹' }
  const ws = await resolveWorkspace(ctx, sessionId)
  const persistence = ctx.get('sessionPersistence')
  if (!persistence) return { ok: false, code: 'no-persistence', message: 'sessionPersistence 服务不可用' }
  const deviceId = await ensureDeviceId()

  let files
  try { files = (await readdir(folder)).filter((f) => /\.zip$/i.test(f)).sort() } catch (error) {
    return { ok: false, code: 'read-folder-failed', message: `读取同步文件夹失败: ${messageOf(error)}` }
  }

  const report = {
    ok: true,
    folder,
    workspace: { title: ws.title, path: ws.path },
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
    if (manifest?.format !== FORMAT || manifest?.version !== FORMAT_VERSION || !Array.isArray(manifest.sessions)) {
      report.skippedPackages.push({ file, reason: 'bad-manifest', message: '压缩包格式或版本不支持' })
      continue
    }
    if (manifest?.source?.deviceId === deviceId) {
      report.skippedPackages.push({ file, reason: 'own-upload', message: '本机上传的包，跳过' })
      continue
    }
    if (!workspaceMatches(manifest.workspace, ws)) {
      report.skippedPackages.push({
        file,
        reason: 'other-workspace',
        message: `不是当前工作区的包（包内工作区: ${manifest.workspace?.title ?? '?'}）`,
      })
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

    const outcome = await applyPack(ctx, ws, parsed)
    const entry = { file, ...outcome, deleted: false }
    report.processed.push(entry)
    if (outcome.changed) report.reload = true
    const clean = outcome.failures.length === 0 && outcome.imported.length + outcome.overwritten.length + outcome.identical.length > 0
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
        try { ws = await resolveWorkspace(ctx, sessionId) } catch (error) {
          return sendJson(res, 404, { ok: false, code: 'workspace-not-found', message: messageOf(error) })
        }
        const cfg = await loadConfig()
        const folder = typeof cfg.folder === 'string' ? cfg.folder : ''
        return sendJson(res, 200, {
          ok: true,
          folder,
          configured: folder.trim() !== '',
          workspace: { id: ws.id ?? null, title: ws.title ?? '', path: ws.path ?? '' },
        })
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
        const result = await uploadWorkspace(ctx, typeof body.sessionId === 'string' ? body.sessionId : '')
        return sendJson(res, result.ok ? 200 : 400, result)
      }

      if (req.method === 'POST' && path === `${ROUTE}/sync`) {
        const body = await readJson(req)
        const result = await syncWorkspace(ctx, typeof body.sessionId === 'string' ? body.sessionId : '')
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
