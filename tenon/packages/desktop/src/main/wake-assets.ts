const NAME = "sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01"
const PART = "epoch-12-avg-2-chunk-16-left-64.int8.onnx"

export const WAKE_ARCHIVE = {
  name: "wake.tar.bz2",
  url: `https://github.com/k2-fsa/sherpa-onnx/releases/download/kws-models/${NAME}.tar.bz2`,
  size: 17626723,
  sha256: "f170013b4716e41b62b9bfd809687c207cef798ef9bc6534d524e17af9b6561a",
}

export const WAKE_FILES = [
  { name: "encoder.onnx", from: `${NAME}/encoder-${PART}` },
  { name: "decoder.onnx", from: `${NAME}/decoder-${PART}` },
  { name: "joiner.onnx", from: `${NAME}/joiner-${PART}` },
  { name: "tokens.txt", from: `${NAME}/tokens.txt` },
]

export const wakeSupported = (platform: string, arch: string) => platform === "win32" && arch === "x64"
