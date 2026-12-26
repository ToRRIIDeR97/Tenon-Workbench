export type SpeechFile = { name: string; url: string; size: number; sha256: string }
export type SpeechAssets = { version: string; engine: SpeechFile; files: SpeechFile[] }
export type SpeechUnsupported = "platform" | "macos_version"

const ENGINE = "0.10.2"
const MACOS_15_DARWIN = 24
const release = `https://github.com/gradium-ai/xn-ptts/releases/download/v${ENGINE}`
const model = "https://huggingface.co/gradium/phonon-31m-en/resolve/92741c5b07d085ff840e26fea8ce43110b87852f"
const voices = "https://huggingface.co/gradium/phonon-voices/resolve/48cc4f312168a83651a71485b58640f09ad4bc36/voices"

const ENGINES: Record<string, Omit<SpeechFile, "url">> = {
  "win32-x64": {
    name: `ptts-${ENGINE}-x86_64-pc-windows-msvc.zip`,
    size: 8_025_189,
    sha256: "d7f509b7fc8003a408def89df62c0bfdccdea14dd50e2f781b361ff9b8dfc583",
  },
  "darwin-arm64": {
    name: `ptts-${ENGINE}-aarch64-apple-darwin.tar.gz`,
    size: 8_772_646,
    sha256: "3211bcb6ab0b8774326c10fe2b0e6e0fe3f745962820e1d436bf93d25d48f05e",
  },
  "darwin-x64": {
    name: `ptts-${ENGINE}-x86_64-apple-darwin.tar.gz`,
    size: 8_999_786,
    sha256: "d94686374cd8d6c4eb3e1d6b11a0191c8b6bf2e512982b5fc10fc78c4e35f43f",
  },
}

const FILES: SpeechFile[] = [
  {
    name: "config.json",
    url: `${model}/config.json`,
    size: 4_634,
    sha256: "b5d0f88353638370d94035b7d73d7d6577c0554d78f8d7ecfd40490aae39ae85",
  },
  {
    name: "tokenizer.json",
    url: `${model}/tokenizer.json`,
    size: 277_967,
    sha256: "691a00068fa7b989f2f3e5ae5daa2d1a5bb319f2d5360deafcfb19a8bb6e7936",
  },
  {
    name: "tokenizer.model",
    url: `${model}/tokenizer.model`,
    size: 65_045,
    sha256: "82e4572006d64d483317074c22c368e87779640b6f3a9dcd07b7caae32b030ce",
  },
  {
    name: "model.q8.gguf",
    url: `${model}/model.q8.gguf`,
    size: 64_512_352,
    sha256: "a7d9aad2cd6dc66473f24a08bc6d2939030ef4d751ef82349361fbef3272dbae",
  },
  {
    name: "juniper.safetensors",
    url: `${voices}/NIWIOv5vTi5eRMj8.safetensors`,
    size: 256_136,
    sha256: "444378eb06b7c492b86e8fc7d13e4db1a3c0cf3e68891a960bf6f0a41a13ef35",
  },
]

export function speechAssets(platform: string, arch: string): SpeechAssets | undefined {
  const engine = ENGINES[`${platform}-${arch}`]
  if (!engine) return undefined
  return { version: ENGINE, engine: { ...engine, url: `${release}/${engine.name}` }, files: FILES }
}

export function speechUnsupported(input: {
  platform: string
  arch: string
  release: string
}): SpeechUnsupported | undefined {
  if (!speechAssets(input.platform, input.arch)) return "platform"
  if (input.platform === "darwin" && Number.parseInt(input.release, 10) < MACOS_15_DARWIN) return "macos_version"
  return undefined
}
