/**
 * Deliverable packaging for dsh-sync-folder.
 *
 * Session logs record presented output files in `deliverables/presented`
 * events. Those files normally live in the workspace (for example a generated
 * .docx + .pdf), not in DSH's attachment store. This module packs the current
 * bytes of those files into the sync pack, validates them on import, restores
 * them into the local workspace, and remaps the recorded paths.
 *
 * Workspace-contained files keep their workspace-relative path. Files outside
 * the workspace (a common case when the user moved a finished document to a
 * project folder on another drive) go under `deliverables-sync/<sessionId>/`.
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, stat as fsStat, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const MAX_DELIVERABLE_BYTES = 128 * 1024 * 1024
const MAX_TOTAL_DELIVERABLE_BYTES = 512 * 1024 * 1024
const MAX_DELIVERABLES = 500
const SESSION_ID_RE = /^[A-Za-z0-9._-]+$/
const SHA256_RE = /^[a-f0-9]{64}$/

function errorMessage(error) {
  return error instanceof Error ? error.message || String(error) : String(error)
}
function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex')
}
function pathKey(p) {
  return resolve(String(p)).toLowerCase()
}
function isInsideRoot(root, target) {
  const rel = relative(resolve(root), resolve(target))
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}
function safeRelativePath(value) {
  if (typeof value !== 'string') return undefined
  const normalized = value.replace(/\\/g, '/')
  if (normalized === '' || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return undefined
  const parts = normalized.split('/')
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..') return undefined
    if (/[<>:"|?*\u0000-\u001f\u007f]/.test(part)) return undefined
    if (/[. ]$/.test(part)) return undefined
    if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)) return undefined
  }
  return parts.join('/')
}
function sanitizeExternalBase(value) {
  let name = String(value || 'file').replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '_').replace(/[. ]+$/g, '')
  if (name === '' || name === '.' || name === '..') name = 'file'
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) name = `_${name}`
  if (name.length > 180) {
    const ext = extname(name).slice(0, 20)
    name = name.slice(0, Math.max(1, 180 - ext.length)) + ext
  }
  return name
}
function uniquePath(path, used) {
  const key = path.toLowerCase()
  if (!used.has(key)) { used.add(key); return path }
  const ext = extname(path)
  const stem = path.slice(0, path.length - ext.length)
  for (let i = 2; i < 10000; i += 1) {
    const candidate = `${stem}-${i}${ext}`
    if (!used.has(candidate.toLowerCase())) { used.add(candidate.toLowerCase()); return candidate }
  }
  throw new Error('无法为成果文件分配不冲突的路径')
}

/** Paths listed by `deliverables/presented` events, in first-seen order. */
export function collectDeliverablePaths(events) {
  const out = []
  const seen = new Set()
  for (const event of events) {
    if (event?.type !== 'deliverables/presented') continue
    const files = Array.isArray(event.data?.files) ? event.data.files : []
    for (const file of files) {
      if (!file || typeof file.path !== 'string') continue
      const raw = file.path.trim()
      if (raw === '') continue
      const key = pathKey(raw)
      if (seen.has(key)) continue
      seen.add(key)
      out.push(raw)
    }
  }
  return out
}

/**
 * Pack the currently existing bytes of all presented deliverables.
 * @param sessions - [{ sessionId, events }]
 * @param workspaceRoot - local workspace root path
 * @returns `{ deliverables, zipEntries, totalBytes, missing }`
 */
export async function collectDeliverablesForPack(sessions, workspaceRoot) {
  const used = new Map() // sessionId -> Set of used target paths
  const items = []
  const zipEntries = []
  const missing = []
  let totalBytes = 0
  let count = 0

  for (const session of sessions) {
    const sessionId = String(session.sessionId)
    if (!SESSION_ID_RE.test(sessionId)) continue
    if (!used.has(sessionId)) used.set(sessionId, new Set())
    const sessionUsed = used.get(sessionId)
    const seenSource = new Set()
    for (const rawPath of collectDeliverablePaths(session.events)) {
      const skip = (reason) => missing.push({ sessionId, path: rawPath, reason })
      if (count >= MAX_DELIVERABLES) { skip('成果文件数量超过上限'); continue }
      let sourceAbs
      try { sourceAbs = isAbsolute(rawPath) ? resolve(rawPath) : resolve(workspaceRoot, rawPath) } catch { skip('路径无效'); continue }
      const sourceKey = pathKey(sourceAbs)
      if (seenSource.has(sourceKey)) continue
      seenSource.add(sourceKey)
      let st
      try { st = await fsStat(sourceAbs) } catch (error) {
        skip(error && error.code === 'ENOENT' ? '本机找不到该成果文件' : `读取成果文件失败: ${errorMessage(error)}`)
        continue
      }
      if (!st.isFile()) { skip('不是普通文件'); continue }
      if (st.size > MAX_DELIVERABLE_BYTES) { skip('成果文件超过单个 128MB 上限'); continue }
      if (totalBytes + st.size > MAX_TOTAL_DELIVERABLE_BYTES) { skip('本次成果文件总大小超过 512MB 上限'); continue }
      let data
      try { data = await readFile(sourceAbs) } catch (error) { skip(`读取成果文件失败: ${errorMessage(error)}`); continue }
      let targetRel
      try {
        if (isInsideRoot(workspaceRoot, sourceAbs)) {
          targetRel = safeRelativePath(relative(workspaceRoot, sourceAbs))
          if (targetRel === undefined) { skip('工作区内相对路径不安全'); continue }
          sessionUsed.add(targetRel.toLowerCase())
        } else {
          const base = sanitizeExternalBase(basename(sourceAbs))
          targetRel = uniquePath(`deliverables-sync/${sessionId}/${base}`, sessionUsed)
        }
      } catch (error) { skip(messageOfError(error)); continue }
      if (targetRel === undefined) { skip('目标路径无效'); continue }
      const entry = `deliverables/${sessionId}/${targetRel}`
      const item = {
        sessionId,
        path: targetRel,
        sourcePath: sourceAbs,
        entry,
        bytes: data.length,
        sha256: sha256(data),
      }
      items.push(item)
      zipEntries.push({ name: entry, data })
      totalBytes += data.length
      count += 1
    }
  }
  return { deliverables: items, zipEntries, totalBytes, missing }
}

/** Validate manifest deliverables and zip entries before importing anything. */
export function validatePackDeliverables(version, manifestDeliverables, entries) {
  if (version === 1) return []
  if (manifestDeliverables === undefined) return []
  if (!Array.isArray(manifestDeliverables)) throw new Error('清单 deliverables 不是数组')
  const out = []
  const seen = new Set()
  for (let i = 0; i < manifestDeliverables.length; i += 1) {
    const item = manifestDeliverables[i]
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error(`第 ${i + 1} 个成果文件清单项不是对象`)
    const sessionId = typeof item.sessionId === 'string' ? item.sessionId : ''
    if (!SESSION_ID_RE.test(sessionId)) throw new Error(`第 ${i + 1} 个成果文件所属会话 id 不合法`)
    const path = safeRelativePath(item.path)
    if (path === undefined) throw new Error(`第 ${i + 1} 个成果文件路径不安全`)
    const entry = `deliverables/${sessionId}/${path}`
    if (item.entry !== entry) throw new Error(`第 ${i + 1} 个成果文件的包内路径不合法`)
    if (!Number.isSafeInteger(item.bytes) || item.bytes < 0 || item.bytes > MAX_DELIVERABLE_BYTES) {
      throw new Error(`第 ${i + 1} 个成果文件大小不合法`)
    }
    const digest = typeof item.sha256 === 'string' ? item.sha256 : ''
    if (!SHA256_RE.test(digest)) throw new Error(`第 ${i + 1} 个成果文件的 sha256 不合法`)
    if (typeof item.sourcePath !== 'string' || item.sourcePath === '') throw new Error(`第 ${i + 1} 个成果文件缺少 sourcePath`)
    const key = `${sessionId.toLowerCase()}\u0000${path.toLowerCase()}`
    if (seen.has(key)) throw new Error(`成果文件 ${path} 在清单中重复`)
    seen.add(key)
    const raw = entries.get(entry)
    if (!raw) throw new Error(`压缩包缺少成果文件 ${entry}`)
    if (raw.length !== item.bytes) throw new Error(`成果文件 ${path} 的字节数与清单不一致`)
    if (sha256(raw) !== digest) throw new Error(`成果文件 ${path} 的 sha256 校验失败`)
    out.push({ sessionId, path, sourcePath: item.sourcePath, entry, bytes: raw.length, sha256: digest, data: raw })
  }
  return out
}

export function deliverablesForSessions(deliverables, sessionIds) {
  if (!Array.isArray(deliverables) || deliverables.length === 0) return []
  const wanted = new Set(sessionIds)
  return deliverables.filter((item) => wanted.has(item.sessionId))
}

function resolveTarget(workspaceRoot, relPath) {
  const target = resolve(workspaceRoot, ...relPath.split('/'))
  if (!isInsideRoot(workspaceRoot, target)) throw new Error(`成果文件目标路径越出工作区: ${relPath}`)
  return target
}

async function writeAtomicFile(path, data) {
  await mkdir(dirname(path), { recursive: true })
  const tmp = join(dirname(path), `.${basename(path)}.dshsf-${randomUUID()}.tmp`)
  try { await writeFile(tmp, data); await rename(tmp, path) }
  catch (error) { await unlink(tmp).catch(() => {}); throw error }
}

async function backupExisting(path, workspaceRoot, backupRoot, sessionId) {
  const rel = relative(workspaceRoot, path)
  const dir = join(backupRoot, `${Date.now()}-${sessionId}-deliverables-${randomUUID().slice(0, 8)}`)
  const dest = join(dir, rel)
  await mkdir(dirname(dest), { recursive: true })
  await writeFile(dest, await readFile(path))
  return dest
}

/**
 * Import validated deliverables into the local workspace. Missing files are
 * created; identical files are no-ops; differing existing files are backed up
 * first and then replaced atomically.
 * @returns `{ imported, overwritten, existing, failures, backups }`
 */
export async function importPackDeliverables(deliverables, workspaceRoot, backupRoot) {
  const result = { imported: 0, overwritten: 0, existing: 0, failures: [], backups: [] }
  for (const item of deliverables) {
    try {
      const target = resolveTarget(workspaceRoot, item.path)
      let current
      try { current = await readFile(target) } catch (error) {
        if (!error || error.code !== 'ENOENT') throw error
      }
      if (current !== undefined) {
        if (sha256(current) === item.sha256) { result.existing += 1; continue }
        const backup = await backupExisting(target, workspaceRoot, backupRoot, item.sessionId)
        result.backups.push(backup)
        await writeAtomicFile(target, item.data)
        result.overwritten += 1
      } else {
        await writeAtomicFile(target, item.data)
        result.imported += 1
      }
    } catch (error) {
      result.failures.push({ sessionId: item.sessionId, path: item.path, reason: errorMessage(error) })
    }
  }
  return result
}

function messageOfError(error) {
  return errorMessage(error)
}

/**
 * Map original source paths recorded in a session log to their local targets.
 * @returns Map keyed by lower-cased resolved source path -> absolute local path
 */
export function deliverablePathRewrites(packDeliverables, sessionId, workspaceRoot) {
  const map = new Map()
  for (const item of packDeliverables) {
    if (item.sessionId !== sessionId) continue
    const target = resolve(workspaceRoot, ...item.path.split('/'))
    if (!isInsideRoot(workspaceRoot, target)) continue
    map.set(pathKey(item.sourcePath), target)
  }
  return map
}

/** Rewrite only matching `deliverables/presented` paths; all other events are untouched. */
export function rewriteDeliverablePaths(events, rewrites) {
  if (!rewrites || rewrites.size === 0) return events
  return events.map((event) => {
    if (event?.type !== 'deliverables/presented' || !Array.isArray(event.data?.files)) return event
    let changed = false
    const files = event.data.files.map((file) => {
      if (!file || typeof file.path !== 'string') return file
      let key
      try { key = pathKey(file.path) } catch { return file }
      const target = rewrites.get(key)
      if (typeof target !== 'string' || key === pathKey(target)) return file
      changed = true
      return { ...file, path: target }
    })
    if (!changed) return event
    return { ...event, data: { ...event.data, files } }
  })
}
