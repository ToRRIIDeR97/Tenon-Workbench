export const DICTATION_MODELS = [
  {
    id: "whisper-small",
    name: "Whisper Small",
    repository: "handy-computer/whisper-small-gguf",
    revision: "c0214bd34be9296695486f838e0142f900803159",
    file: "whisper-small-Q8_0.gguf",
    size: 269_751_136,
    sha256: "9b9c8811bbcc82a7766f0fb0925614bdacb0923b2cc630daeac17108b655b860",
  },
  {
    id: "whisper-turbo",
    name: "Whisper Turbo",
    repository: "handy-computer/whisper-large-v3-turbo-gguf",
    revision: "5eaf945c7978e564bae5b28a5b1639dd93c2bfb1",
    file: "whisper-large-v3-turbo-Q8_0.gguf",
    size: 886_381_760,
    sha256: "b2e30cc286bc9f3aba4db9099fc7403543497c05ce7100d0d83091ddfd25a183",
  },
  {
    id: "parakeet-v3",
    name: "Parakeet V3",
    repository: "handy-computer/parakeet-tdt-0.6b-v3-gguf",
    revision: "85ac09ea12fc4b1112fa76810059364bc6adc9de",
    file: "parakeet-tdt-0.6b-v3-Q8_0.gguf",
    size: 739_508_576,
    sha256: "5859f77944efcd8eafa23a6350731960b2b55b2203df51f319665c807d802cc7",
  },
  {
    id: "parakeet-ultra",
    name: "Parakeet Ultra",
    repository: "handy-computer/parakeet-ultra-gguf",
    revision: "a1539be1b849ea7463b88343e5277b373d0c4ea9",
    file: "parakeet-ultra-Q8_0.gguf",
    size: 740_363_168,
    sha256: "007a59761e9258779f189df396b50d12b83bb5b79e66df4b955c230d2f2a0a59",
  },
  {
    id: "cohere-transcribe",
    name: "Cohere Transcribe",
    repository: "handy-computer/cohere-transcribe-03-2026-gguf",
    revision: "7353b6040bdc1be9e5a3823d99d5fe12afe88264",
    file: "cohere-transcribe-03-2026-Q8_0.gguf",
    size: 2_410_655_232,
    sha256: "931916663432fd895423a4291a8400221802b288967ca2d435fc5e3141c9e71e",
  },
  {
    id: "cohere-transcribe-2",
    name: "Cohere Transcribe 2",
    repository: "handy-computer/cohere-transcribe-2.0-gguf",
    revision: "c5ee570b152bafdede71a08da15a10526d889209",
    file: "cohere-transcribe-2.0-Q8_0.gguf",
    size: 2_352_361_856,
    sha256: "5541edf296d1c2eac72aa299d653ad750dc1161c8986e1a3df560c3f1507d9ca",
  },
  {
    id: "cohere-transcribe-2-nano",
    name: "Cohere Transcribe 2 Nano",
    repository: "handy-computer/cohere-transcribe-2.0-nano-gguf",
    revision: "e964315c3683c5c767418452ccce0819f455ac11",
    file: "cohere-transcribe-2.0-nano-Q8_0.gguf",
    size: 527_797_280,
    sha256: "2afb16bce03e75f2c25aefc3dbc0eaba8734a98a6ddb3bba50147d6b6fcbcd89",
  },
] as const

export type BuiltinDictationModel = (typeof DICTATION_MODELS)[number]
export type DictationModel = BuiltinDictationModel
// Built-in ids plus generated `custom:` ids for user-added models; validated against the known list at runtime.
export type DictationModelID = string

export function dictationModelURL(model: { repository: string; revision: string; file: string }) {
  return `https://huggingface.co/${model.repository}/resolve/${model.revision}/${model.file}`
}

export function dictationEngineFile(platform: NodeJS.Platform) {
  return platform === "win32" ? "tenon-dictation.exe" : "tenon-dictation"
}
