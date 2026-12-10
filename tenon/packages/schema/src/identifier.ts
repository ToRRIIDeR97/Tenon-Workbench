const length = 26
const chars = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
let lastTimestamp = 0
let counter = 0
const randomBytes = new Uint8Array(4096)
let randomOffset = randomBytes.length

function takeRandom(count: number) {
  if (randomOffset + count > randomBytes.length) {
    crypto.getRandomValues(randomBytes)
    randomOffset = 0
  }
  const bytes = randomBytes.subarray(randomOffset, randomOffset + count)
  randomOffset += count
  return bytes
}

export function ascending() {
  return create(false)
}

export function descending() {
  return create(true)
}

export function create(descending: boolean, timestamp = Date.now()) {
  if (timestamp !== lastTimestamp) {
    lastTimestamp = timestamp
    counter = 0
  }
  counter++

  const current = BigInt(timestamp) * 0x1000n + BigInt(counter)
  const value = descending ? ~current : current
  const time = Array.from({ length: 6 }, (_, index) =>
    Number((value >> BigInt(40 - 8 * index)) & 0xffn)
      .toString(16)
      .padStart(2, "0"),
  ).join("")
  const bytes = takeRandom(length - 12)
  return time + Array.from(bytes, (byte) => chars[byte % 62]).join("")
}
