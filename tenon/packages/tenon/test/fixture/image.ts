import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

export async function noisyPng(input: { width: number; height: number; noisyRows: number; bytes?: number }) {
  const photon = await import("@silvia-odwyer/photon-node")
  const pixels = new Uint8Array(input.width * input.height * 4).fill(255)
  let seed = 0x2545f491
  for (let index = 0; index < input.width * input.noisyRows * 4; index++) {
    seed ^= seed << 13
    seed ^= seed >>> 17
    seed ^= seed << 5
    pixels[index] = index % 4 === 3 ? 255 : seed & 255
  }
  const image = new photon.PhotonImage(pixels, input.width, input.height)
  const png = Buffer.from(image.get_bytes())
  image.free()
  if (input.bytes === undefined) return png
  const padding = input.bytes - png.length - 12
  if (padding < 0) throw new Error(`generated png is ${png.length} bytes, over ${input.bytes}`)
  const chunk = Buffer.alloc(padding + 12)
  chunk.writeUInt32BE(padding, 0)
  chunk.write("tnPd", 4, "latin1")
  chunk.fill(0x20, 8, 8 + padding)
  chunk.writeUInt32BE(Bun.hash.crc32(chunk.subarray(4, 8 + padding)), 8 + padding)
  const end = png.length - 12
  return Buffer.concat([png.subarray(0, end), chunk, png.subarray(end)])
}

export const largePng = () => noisyPng({ width: 2560, height: 1422, noisyRows: 200 })

export async function writeLargePng() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tenon-large-image-"))
  const file = path.join(dir, "large-image.png")
  await fs.writeFile(file, await largePng())
  return file
}
