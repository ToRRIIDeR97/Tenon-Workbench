import { EventStreamCodec } from "@smithy/eventstream-codec"
import { fromUtf8, toUtf8 } from "@smithy/util-utf8"
import { random } from "./generate-streams"

const codec = new EventStreamCodec(toUtf8, fromUtf8)
const encoder = new TextEncoder()

const LINES = [
  "",
  "",
  "",
  "data",
  "data:",
  "data: ",
  "data: [DONE]",
  "data:  two spaces",
  'data: {"a":"é 😀"}',
  "data: tail",
  "data:x:y",
  "event: ping",
  "event:",
  "id: 1",
  "id: \0",
  ": comment",
  "datax: 1",
  " data: 1",
  "\ufeffdata: marked",
  "other",
]
const RARE_LINES = ["retry: 5", "retry: ", "retry: 5a", "retry:05"]
const BYTES = [[0xff], [0xe2, 0x82], [0xed, 0xa0, 0x80], [0xef, 0xbb, 0xbf], [0]]
const PAYLOADS = [
  "",
  "{}",
  '{"p":"abc","role":"assistant"}',
  '{"b":1,"2":"é 😀","1":null,"p":1}',
  '{"nested":{"p":1}}',
  "\ufeff{}",
]
const BAD_PAYLOADS = ["{", " "]

export interface ChunkCase {
  readonly name: string
  readonly protocol: string
  readonly chunks: ReadonlyArray<string>
}

export const generateChunks = (protocol: string, seed: number): ChunkCase => {
  const next = random(seed)
  const pick = <T>(items: ReadonlyArray<T>) => items[Math.floor(next() * items.length)]!
  const some = (chance: number) => next() < chance
  const count = (max: number) => Math.floor(next() * (max + 1))

  const sse = () => [
    ...(some(0.1) ? BYTES[3]! : []),
    ...Array.from({ length: count(25) }, () => [
      ...encoder.encode(some(0.02) ? pick(RARE_LINES) : pick(LINES)),
      ...(some(0.05) ? pick(BYTES) : []),
      ...encoder.encode(pick(["\n", "\n", "\r\n", "\r"])),
    ]).flat(),
    ...(some(0.3) ? encoder.encode(pick(LINES)) : []),
  ]

  const message = () => {
    const encoded = codec.encode({
      headers: {
        ...(some(0.3) ? { flag: { type: "boolean", value: some(0.5) } } : {}),
        ...(some(0.95)
          ? { ":event-type": { type: "string", value: pick(["messageStart", "contentBlockDelta", "1"]) } }
          : some(0.5)
            ? { ":event-type": { type: "integer", value: 7 } }
            : {}),
        ...(some(0.2) ? { byte: { type: "byte", value: 1 }, short: { type: "short", value: 2 } } : {}),
        ...(some(0.2) ? { binary: { type: "binary", value: new Uint8Array([1, 2]) } } : {}),
        ...(some(0.2) ? { time: { type: "timestamp", value: new Date(1000) } } : {}),
        ...(some(0.2) ? { uuid: { type: "uuid", value: "01234567-89ab-cdef-0123-456789abcdef" } } : {}),
        ...(some(0.95) ? { ":message-type": { type: "string", value: some(0.93) ? "event" : "exception" } } : {}),
      },
      body: encoder.encode(some(0.03) ? pick(BAD_PAYLOADS) : pick(PAYLOADS)),
    })
    if (some(0.03)) encoded[4 + count(encoded.length - 5)]! ^= 1
    return [...encoded]
  }

  const bytes = Uint8Array.from(
    protocol === "bedrock-converse" ? Array.from({ length: count(6) }, message).flat() : sse(),
  )
  const cuts = Array.from({ length: count(6) }, () => count(bytes.length)).sort((a, b) => a - b)
  return {
    name: `chunks/${protocol}#${seed}`,
    protocol,
    chunks: [0, ...cuts].map((from, index) =>
      Buffer.from(bytes.subarray(from, cuts[index] ?? bytes.length)).toString("hex"),
    ),
  }
}

export const sharedChunks = (): ChunkCase[] => [
  {
    name: "two byte order marks",
    protocol: "openai-chat",
    chunks: [Buffer.from("\ufeff\ufeffdata: x\n\n").toString("hex")],
  },
  ...["openai-chat", "bedrock-converse"].flatMap((protocol) =>
    Array.from({ length: 80 }, (_, seed) => generateChunks(protocol, seed)),
  ),
]
