export * as ThreadPackCodec from "./thread-pack-codec"

import { promisify } from "node:util"
import { constants, zstdCompress, zstdDecompressSync } from "node:zlib"
import { sql, type SQLWrapper } from "drizzle-orm"

export type PackedEvent = {
  readonly id: string
  readonly seq: number
  readonly type: string
  readonly data: string
}

export type Pack = {
  readonly events: readonly PackedEvent[]
  readonly rows: readonly string[]
}

export type Encoded = { readonly data: Buffer; readonly events: Buffer }

type EventHeader = {
  readonly types: readonly string[]
  readonly events: readonly (readonly [id: string, seq: number, type: number, length: number])[]
}

const LEVEL = 6
const HEADER_LENGTH_BYTES = 4
const POINTER_MAGIC = Buffer.from("TNPK")
const POINTER_LENGTH = 15
const FLAG_OFFSET = 4
const PACK_OFFSET = 5
const ROW_OFFSET = 11
const PULL_LINK = /github\.com\/[^"\s]*\/pull\//i
const PACKED_TABLE = /\b(?:event|message|part|session_message)\b/i

export const readsPackedRows = (query: string) => PACKED_TABLE.test(query)

export const linked = (data: SQLWrapper) => sql`substr(${data}, ${sql.raw(String(FLAG_OFFSET + 1))}, 1) = x'01'`

const compress = promisify(zstdCompress)

function frame(header: unknown, bodies: readonly Buffer[]) {
  const encoded = Buffer.from(JSON.stringify(header))
  const length = Buffer.alloc(HEADER_LENGTH_BYTES)
  length.writeUInt32LE(encoded.byteLength)
  return Buffer.concat([length, encoded, ...bodies])
}

function unframe<Header>(raw: Buffer) {
  const start = HEADER_LENGTH_BYTES + raw.readUInt32LE(0)
  return { header: JSON.parse(raw.toString("utf8", HEADER_LENGTH_BYTES, start)) as Header, start }
}

export async function encode(pack: Pack): Promise<Encoded> {
  const types = [...new Set(pack.events.map((event) => event.type))]
  const rows = pack.rows.map((row) => Buffer.from(row))
  const bodies = pack.events.map((event) => Buffer.from(event.data))
  const data = frame(
    rows.map((row) => row.byteLength),
    rows,
  )
  const events = frame(
    {
      types,
      events: pack.events.map((event, index) => [
        event.id,
        event.seq,
        types.indexOf(event.type),
        bodies[index]!.byteLength,
      ]),
    } satisfies EventHeader,
    bodies,
  )
  const params = { [constants.ZSTD_c_compressionLevel]: LEVEL }
  const packedData = await compress(data, { params })
  const packedEvents = await compress(events, { params, dictionary: data })
  return { data: packedData, events: packedEvents }
}

export function decodeEvents(pack: { readonly data: Uint8Array; readonly events: Uint8Array }): PackedEvent[] {
  const raw = zstdDecompressSync(pack.events, { dictionary: zstdDecompressSync(pack.data) })
  const { header, start } = unframe<EventHeader>(raw)
  let offset = start
  return header.events.map(([id, seq, type, length]) => ({
    id,
    seq,
    type: header.types[type]!,
    data: raw.toString("utf8", offset, (offset += length)),
  }))
}

export function decodeRows(data: Uint8Array): (index: number) => string | undefined {
  const raw = zstdDecompressSync(data)
  const { header, start } = unframe<readonly number[]>(raw)
  const offsets = [start]
  for (const length of header) offsets.push(offsets.at(-1)! + length)
  return (index) => (index < header.length ? raw.toString("utf8", offsets[index], offsets[index + 1]) : undefined)
}

export function pointer(pack: number, row: number, text: string): Buffer {
  const value = Buffer.alloc(POINTER_LENGTH)
  POINTER_MAGIC.copy(value)
  value.writeUInt8(PULL_LINK.test(text) ? 1 : 0, FLAG_OFFSET)
  value.writeUIntLE(pack, PACK_OFFSET, 6)
  value.writeUInt32LE(row, ROW_OFFSET)
  return value
}

function parsePointer(value: unknown) {
  if (!(value instanceof Uint8Array) || value.byteLength !== POINTER_LENGTH) return
  const buffer = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  if (buffer.compare(POINTER_MAGIC, 0, POINTER_MAGIC.length, 0, POINTER_MAGIC.length) !== 0) return
  return { pack: buffer.readUIntLE(PACK_OFFSET, 6), row: buffer.readUInt32LE(ROW_OFFSET) }
}

const CACHED_PACKS = 4
const CACHE_IDLE_MS = 60_000

export function expander(load: (pack: number) => Uint8Array | undefined, idleAfter = CACHE_IDLE_MS) {
  const cache = new Map<number, (index: number) => string | undefined>()
  let idle: ReturnType<typeof setTimeout> | undefined
  const clear = () => {
    clearTimeout(idle)
    idle = undefined
    cache.clear()
  }
  const expire = () => {
    clearTimeout(idle)
    idle = setTimeout(clear, idleAfter)
    idle.unref?.()
  }
  const open = (pack: number) => {
    expire()
    const cached = cache.get(pack)
    if (cached) {
      cache.delete(pack)
      cache.set(pack, cached)
      return cached
    }
    const data = load(pack)
    if (!data) throw new Error(`Thread pack ${pack} is missing`)
    const rows = decodeRows(data)
    cache.set(pack, rows)
    if (cache.size > CACHED_PACKS) cache.delete(cache.keys().next().value!)
    return rows
  }
  const expand = (value: unknown) => {
    const target = parsePointer(value)
    if (!target) return value
    const text = open(target.pack)(target.row)
    if (text === undefined) throw new Error(`Thread pack ${target.pack} has no row ${target.row}`)
    return text
  }
  const rows = <Row extends Record<string, unknown> | unknown[]>(result: Row[]): Row[] => {
    for (const row of result as Record<string, unknown>[])
      for (const key in row) if (row[key] instanceof Uint8Array) row[key] = expand(row[key])
    return result
  }
  return { rows, clear }
}

export type Expander = ReturnType<typeof expander>
