/**
 * Attachment packaging for dsh-sync-folder.
 *
 * DSH keeps durable chat attachments under `DSH_HOME/attachments/v1`:
 *   - normalized images:   objects/<sha[:2]>/<sha>
 *   - file objects:        file-objects/<sha[:2]>/<sha>
 *   - named file aliases:  files/<sha[:2]>/<sha>/<name>
 *
 * Session logs only reference these immutable objects by `sha256:<digest>`.
 * The sync pack therefore carries the objects the sessions reference, while the
 * manifest records each object's kind and (for files) its safe display names.
 * Objects are content-addressed: importing an object that already exists is a
 * no-op, and importing a missing object can safely repair an already imported
 * session without touching its log.
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

const ATTACHMENT_ID_RE = /^sha256:([a-f0-9]{64})$/
const WINDOWS_DEVICE_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

export const ATTACHMENT_KINDS = Object.freeze(['image', 'file'])

function errorMessage(error) {
  return error instanceof Error ? error.message || String(error) : String(error)
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

/** Return the 64-char hex digest from a durable sha256:<hex> reference, or undefined. */
export function parseAttachmentId(value) {
  const m = ATTACHMENT_ID_RE.exec(typeof value === 'string' ? value : '')
  return m ? m[1] : undefined
}

/** Same leaf-name restrictions DSH's local file attachment store enforces. */
export function isSafeAttachmentFileName(name) {
  if (typeof name !== 'string' || name === '' || name === '.' || name === '..') return false
  if (name.length > 512) return false
  if (Buffer.byteLength(name, 'utf8') > 255) return false
  if (/[\\/:*?"<>|\u0000-\u001f\u007f]/.test(name)) return false
  if (/[. ]$/.test(name)) return false
  if (WINDOWS_DEVICE_NAME_RE.test(name)) return false
  return true
}

/** Canonical immutable-object path below attachments/v1. */
export function attachmentObjectPath(root, kind, hex) {
  if (kind === 'image') return join(root, 'objects', hex.slice(0, 2), hex)
  if (kind === 'file') return join(root, 'file-objects', hex.slice(0, 2), hex)
  throw new Error(`未知的附件类型: ${String(kind)}`)
}

/** Named alias DSH reads a file attachment through (root/files/<prefix>/<sha>/<name>). */
export function attachmentAliasPath(root, hex, name) {
  if (!isSafeAttachmentFileName(name)) throw new Error(`附件文件名不安全: ${String(name)}`)
  return join(root, 'files', hex.slice(0, 2), hex, name)
}

/** Zip entry name for one attachment object. Deterministic and derived only from validated values. */
export function attachmentEntryName(kind, hex) {
  if (kind === 'image') return `attachments/objects/${hex.slice(0, 2)}/${hex}`
  if (kind === 'file') return `attachments/file-objects/${hex.slice(0, 2)}/${hex}`
  throw new Error(`未知的附件类型: ${String(kind)}`)
}

/**
 * Collect durable attachment references from every event payload.
 * Only structured references with a valid sha256 id are considered. Image
 * refs carry `mediaType`; verbatim file refs carry `name`. A bare id falls
 * back to kind 'unknown' so upload can inspect both stores.
 */
export function collectAttachmentRefs(events) {
  const refs = new Map()
  function add(kind, hex, name) {
    const key = `${kind}:${hex}`
    let ref = refs.get(key)
    if (!ref) { ref = { kind, sha: hex, names: new Set() }; refs.set(key, ref) }
    if (kind === 'file' && isSafeAttachmentFileName(name)) ref.names.add(name)
  }
  function walk(node) {
    if (Array.isArray(node)) { for (const x of node) walk(x); return }
    if (!node || typeof node !== 'object') return
    if (typeof node.attachmentId === 'string') {
      const hex = parseAttachmentId(node.attachmentId)
      if (hex) {
        if (typeof node.mediaType === 'string' && node.mediaType.toLowerCase().startsWith('image/')) add('image', hex)
        else if (typeof node.name === 'string') add('file', hex, node.name)
        else add('unknown', hex)
      }
    }
    for (const value of Object.values(node)) walk(value)
  }
  for (const list of events) walk(list)
  return refs
}

async function readObjectIfPresent(path) {
  try { return await readFile(path) }
  catch (error) {
    if (error && error.code === 'ENOENT') return undefined
    throw error
  }
}

/**
 * Build the attachment portion of a sync pack.
 * @param eventsList - event arrays of all sessions included in the pack.
 * @param root - DSH local attachment store root (…/attachments/v1).
 * @returns `{ attachments, zipEntries, totalBytes, missing }`.
 *          Missing/corrupt local objects are skipped and listed in `missing`
 *          (a pre-existing broken session must not block syncing healthy ones).
 */
export async function collectAttachmentsForPack(eventsList, root) {
  const refs = collectAttachmentRefs(eventsList)
  const buckets = new Map() // kind:sha -> { kind, sha, data, names }
  const missing = new Map() // kind:sha -> { attachmentId, kind, reason }
  const failReasons = new Map()
  const markMissing = (kind, hex, reason) => {
    const key = `${kind}:${hex}`
    if (!missing.has(key)) missing.set(key, { attachmentId: `sha256:${hex}`, kind, reason })
  }

  for (const ref of refs.values()) {
    const candidates = ref.kind === 'unknown' ? ['image', 'file'] : [ref.kind]
    for (const kind of candidates) {
      const key = `${kind}:${ref.sha}`
      const existing = buckets.get(key)
      if (existing) {
        if (kind === 'file') for (const name of ref.names) existing.names.add(name)
        continue
      }
      const path = attachmentObjectPath(root, kind, ref.sha)
      const data = await readObjectIfPresent(path)
      if (data === undefined) {
        failReasons.set(key, '本机缺少该附件对象')
        continue
      }
      if (sha256(data) !== ref.sha) {
        failReasons.set(key, '本地附件对象校验失败（sha256 不匹配）')
        continue
      }
      const names = new Set(kind === 'file' ? ref.names : [])
      if (kind === 'file') {
        // Preserve existing aliases for this digest too (same object, other names).
        try {
          for (const name of await readdir(join(root, 'files', ref.sha.slice(0, 2), ref.sha))) {
            if (isSafeAttachmentFileName(name)) names.add(name)
          }
        } catch (error) {
          if (!error || error.code !== 'ENOENT') throw error
        }
        if (names.size === 0) {
          failReasons.set(key, '文件附件没有可安全恢复的文件名')
          continue
        }
      }
      buckets.set(key, { kind, sha: ref.sha, data, bytes: data.length, names })
    }
    const matched = candidates.some((kind) => buckets.has(`${kind}:${ref.sha}`))
    if (!matched) {
      const reportKind = ref.kind === 'unknown' ? 'attachment' : ref.kind
      let reason = '本机缺少该附件对象'
      for (const kind of candidates) reason = failReasons.get(`${kind}:${ref.sha}`) ?? reason
      markMissing(reportKind, ref.sha, reason)
    }
  }

  const keys = [...buckets.keys()].sort()
  const attachments = []
  const zipEntries = []
  let totalBytes = 0
  for (const key of keys) {
    const b = buckets.get(key)
    const entry = attachmentEntryName(b.kind, b.sha)
    const item = { attachmentId: `sha256:${b.sha}`, kind: b.kind, bytes: b.bytes, entry }
    if (b.kind === 'file') item.names = [...b.names].sort()
    attachments.push(item)
    zipEntries.push({ name: entry, data: b.data })
    totalBytes += b.bytes
  }
  return { attachments, zipEntries, totalBytes, missing: [...missing.values()] }
}

/**
 * Validate the pack's attachment manifest and zip entries before any write.
 * Version 1 packs predate attachments and are accepted with an empty list.
 * @throws on the first malformed or mismatched attachment entry.
 */
export function validatePackAttachments(version, manifestAttachments, entries) {
  if (version === 1) return []
  if (version !== 2) throw new Error(`不支持的同步包版本: ${String(version)}`)
  if (!Array.isArray(manifestAttachments)) throw new Error('清单缺少 attachments 列表')
  const seen = new Set()
  const out = []
  for (let i = 0; i < manifestAttachments.length; i += 1) {
    const item = manifestAttachments[i]
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error(`第 ${i + 1} 个附件清单项不是对象`)
    const hex = parseAttachmentId(item.attachmentId)
    if (hex === undefined) throw new Error(`第 ${i + 1} 个附件 id 不合法`)
    if (!ATTACHMENT_KINDS.includes(item.kind)) throw new Error(`附件 ${hex.slice(0, 12)}… 类型不支持: ${String(item.kind)}`)
    if (!Number.isSafeInteger(item.bytes) || item.bytes < 0) throw new Error(`附件 ${hex.slice(0, 12)}… 大小不合法`)
    const expected = attachmentEntryName(item.kind, hex)
    if (item.entry !== expected) throw new Error(`附件 ${hex.slice(0, 12)}… 的包内路径不合法`)
    const key = `${item.kind}:${hex}`
    if (seen.has(key)) throw new Error(`附件 ${hex.slice(0, 12)}… 在清单中重复`)
    seen.add(key)
    const raw = entries.get(expected)
    if (!raw) throw new Error(`压缩包缺少附件 ${expected}`)
    if (raw.length !== item.bytes) throw new Error(`附件 ${hex.slice(0, 12)}… 的字节数与清单不一致`)
    if (sha256(raw) !== hex) throw new Error(`附件 ${hex.slice(0, 12)}… 的 sha256 校验失败`)
    let names
    if (item.kind === 'file') {
      if (!Array.isArray(item.names) || item.names.length === 0) throw new Error(`文件附件 ${hex.slice(0, 12)}… 缺少文件名`)
      names = [...new Set(item.names)]
      for (const name of names) {
        if (!isSafeAttachmentFileName(name)) throw new Error(`文件附件 ${hex.slice(0, 12)}… 含不安全的文件名`)
      }
    }
    out.push({ attachmentId: item.attachmentId, kind: item.kind, hex, bytes: raw.length, entry: expected, ...(names ? { names } : {}), data: raw })
  }
  return out
}

async function existingDigest(path) {
  const data = await readObjectIfPresent(path)
  return data === undefined ? undefined : sha256(data)
}

async function writeAtomicFile(path, data) {
  await mkdir(dirname(path), { recursive: true })
  const tmp = join(dirname(path), `.${basename(path)}.dshsf-${randomUUID()}.tmp`)
  try {
    await writeFile(tmp, data)
    await rename(tmp, path)
  } catch (error) {
    await unlink(tmp).catch(() => {})
    throw error
  }
}

async function verifyFileDigest(path, hex) {
  const data = await readFile(path)
  if (sha256(data) !== hex) throw new Error(`写入后校验失败: ${basename(path)}`)
}

/**
 * Import validated content-addressed attachments into a local DSH store.
 * Existing matching objects are left untouched; missing objects/aliases are
 * written atomically. A corrupt local object with the same id is not
 * overwritten — it is reported as a failure so the source pack stays available.
 * @returns `{ imported, existing, failures }`.
 */
export async function importPackAttachments(attachments, root) {
  const result = { imported: 0, existing: 0, failures: [] }
  for (const item of attachments) {
    try {
      const hex = item.hex
      if (item.kind === 'image') {
        const path = attachmentObjectPath(root, 'image', hex)
        const digest = await existingDigest(path)
        if (digest === undefined) {
          await writeAtomicFile(path, item.data)
          await verifyFileDigest(path, hex)
          result.imported += 1
        } else if (digest === hex) {
          result.existing += 1
        } else {
          throw new Error('本机已有同 id 的图片附件，但内容不匹配；已保留原文件')
        }
        continue
      }
      if (item.kind === 'file') {
        const objectPath = attachmentObjectPath(root, 'file', hex)
        let wrote = false
        const digest = await existingDigest(objectPath)
        if (digest === undefined) {
          await writeAtomicFile(objectPath, item.data)
          await verifyFileDigest(objectPath, hex)
          wrote = true
        } else if (digest !== hex) {
          throw new Error('本机已有同 id 的文件附件对象，但内容不匹配；已保留原文件')
        }
        for (const name of item.names) {
          const alias = attachmentAliasPath(root, hex, name)
          const aliasDigest = await existingDigest(alias)
          if (aliasDigest === undefined) {
            await writeAtomicFile(alias, item.data)
            await verifyFileDigest(alias, hex)
            wrote = true
          } else if (aliasDigest !== hex) {
            throw new Error(`本机已有同名文件附件但内容不匹配: ${name}`)
          }
        }
        if (wrote) result.imported += 1
        else result.existing += 1
        continue
      }
      throw new Error(`未知的附件类型: ${String(item.kind)}`)
    } catch (error) {
      result.failures.push({ attachmentId: item.attachmentId, kind: item.kind, message: errorMessage(error) })
    }
  }
  return result
}
