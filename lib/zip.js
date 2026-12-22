/**
 * Minimal ZIP reader/writer used by dsh-sync-folder.
 *
 * Only what a session pack needs: store + deflate entries, CRC-32 checked on
 * read, bounded entry counts/sizes, and strict entry-name validation (no
 * absolute paths, drive letters, or `..`). ZIP64 is rejected explicitly.
 */
import { deflateRawSync, inflateRawSync } from 'node:zlib'

export const MAX_ENTRIES = 5000
const MAX_ENTRY_BYTES = 512 * 1024 * 1024
const MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

export function crc32(buffer) {
  let c = 0xffffffff
  for (let i = 0; i < buffer.length; i += 1) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function dosDateTime(date) {
  const year = Math.max(1980, date.getFullYear())
  const time = ((date.getHours() & 0x1f) << 11) | ((date.getMinutes() & 0x3f) << 5) | (Math.floor(date.getSeconds() / 2) & 0x1f)
  const day = (((year - 1980) & 0x7f) << 9) | (((date.getMonth() + 1) & 0x0f) << 5) | (date.getDate() & 0x1f)
  return { time, day }
}

function isSafeName(name) {
  if (typeof name !== 'string' || name === '' || name.length > 512) return false
  if (name.includes('\u0000') || name.includes('\\')) return false
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) return false
  const parts = name.split('/')
  return parts.every((part) => part !== '' && part !== '.' && part !== '..')
}

/** Create a ZIP buffer from `{ name, data }` entries. */
export function createZip(entries) {
  const chunks = []
  const central = []
  let offset = 0
  const now = new Date()

  for (const entry of entries) {
    const name = String(entry.name)
    if (!isSafeName(name)) throw new Error(`invalid zip entry name: ${name}`)
    const nameBuf = Buffer.from(name, 'utf8')
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data), 'utf8')
    const compressed = deflateRawSync(raw, { level: 6 })
    const useDeflate = compressed.length < raw.length
    const body = useDeflate ? compressed : raw
    const method = useDeflate ? 8 : 0
    const crc = crc32(raw)
    const { time, day } = dosDateTime(now)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(time, 10)
    local.writeUInt16LE(day, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)

    chunks.push(local, nameBuf, body)
    central.push({ nameBuf, method, crc, comp: body.length, raw: raw.length, offset, time, day })
    offset += 30 + nameBuf.length + body.length
  }

  const cdStart = offset
  for (const c of central) {
    const header = Buffer.alloc(46)
    header.writeUInt32LE(0x02014b50, 0)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(20, 6)
    header.writeUInt16LE(0x0800, 8)
    header.writeUInt16LE(c.method, 10)
    header.writeUInt16LE(c.time, 12)
    header.writeUInt16LE(c.day, 14)
    header.writeUInt32LE(c.crc, 16)
    header.writeUInt32LE(c.comp, 20)
    header.writeUInt32LE(c.raw, 24)
    header.writeUInt16LE(c.nameBuf.length, 28)
    header.writeUInt16LE(0, 30)
    header.writeUInt16LE(0, 32)
    header.writeUInt16LE(0, 34)
    header.writeUInt16LE(0, 36)
    header.writeUInt32LE(0, 38)
    header.writeUInt32LE(c.offset, 42)
    chunks.push(header, c.nameBuf)
    offset += 46 + c.nameBuf.length
  }

  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(central.length, 8)
  eocd.writeUInt16LE(central.length, 10)
  eocd.writeUInt32LE(offset - cdStart, 12)
  eocd.writeUInt32LE(cdStart, 16)
  eocd.writeUInt16LE(0, 20)
  chunks.push(eocd)
  return Buffer.concat(chunks)
}

/** Read a ZIP buffer into a Map of name → Buffer. Rejects unsafe/corrupt input. */
export function readZip(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input)
  if (buf.length < 22) throw new Error('zip: file too small')

  let eocd = -1
  const min = Math.max(0, buf.length - 22 - 65535)
  for (let i = buf.length - 22; i >= min; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(i + 20)
      if (i + 22 + commentLen === buf.length) { eocd = i; break }
    }
  }
  if (eocd < 0) throw new Error('zip: end of central directory not found')

  const count = buf.readUInt16LE(eocd + 10)
  const cdSize = buf.readUInt32LE(eocd + 12)
  const cdOffset = buf.readUInt32LE(eocd + 16)
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new Error('zip: ZIP64 is not supported')
  if (count > MAX_ENTRIES) throw new Error('zip: too many entries')
  if (cdOffset + cdSize > buf.length) throw new Error('zip: central directory out of range')

  const entries = new Map()
  let p = cdOffset
  let total = 0
  for (let n = 0; n < count; n += 1) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new Error('zip: bad central directory entry')
    const flags = buf.readUInt16LE(p + 8)
    const method = buf.readUInt16LE(p + 10)
    const crc = buf.readUInt32LE(p + 16)
    const compSize = buf.readUInt32LE(p + 20)
    const uncompSize = buf.readUInt32LE(p + 24)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const next = p + 46 + nameLen + extraLen + commentLen
    if (next > buf.length) throw new Error('zip: truncated central directory')
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString(flags & 0x800 ? 'utf8' : 'latin1')
    if (!isSafeName(name)) throw new Error(`zip: unsafe entry name: ${name}`)
    if (entries.has(name)) throw new Error(`zip: duplicate entry: ${name}`)
    if (uncompSize > MAX_ENTRY_BYTES) throw new Error(`zip: entry too large: ${name}`)
    total += uncompSize
    if (total > MAX_TOTAL_BYTES) throw new Error('zip: archive uncompressed size too large')

    const local = buf.readUInt32LE(p + 42)
    if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) throw new Error('zip: bad local header')
    const lNameLen = buf.readUInt16LE(local + 26)
    const lExtraLen = buf.readUInt16LE(local + 28)
    const dataStart = local + 30 + lNameLen + lExtraLen
    if (dataStart + compSize > buf.length) throw new Error('zip: truncated entry data')

    const compressed = buf.subarray(dataStart, dataStart + compSize)
    let data
    if (method === 0) data = Buffer.from(compressed)
    else if (method === 8) data = inflateRawSync(compressed, { maxOutputLength: MAX_ENTRY_BYTES })
    else throw new Error(`zip: unsupported compression method ${method}`)
    if (data.length !== uncompSize) throw new Error(`zip: size mismatch for ${name}`)
    if (crc32(data) !== crc) throw new Error(`zip: CRC mismatch for ${name}`)
    entries.set(name, data)
    p = next
  }
  return entries
}
