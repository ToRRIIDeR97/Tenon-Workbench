export const CUA_DRIVER_VERSION = "0.67.0"

export const CUA_DRIVER_PLATFORM = {
  "arm64-darwin": {
    target: "darwin-arm64",
    extension: "tar.gz",
    sha256: "a0bdaa08e3e430b036e9e45436f0a9b4e6dc224e625b52259a3cce7795c61531",
    files: ["CuaDriver.app", "LICENSE", "THIRD_PARTY_NOTICES.md"],
    executable: "CuaDriver.app/Contents/MacOS/cua-driver",
  },
  "x64-darwin": {
    target: "darwin-x86_64",
    extension: "tar.gz",
    sha256: "6aa35f0dac331937311c92f386d1f3d03724e616b6885c87d293780b4fa7848e",
    files: ["CuaDriver.app", "LICENSE", "THIRD_PARTY_NOTICES.md"],
    executable: "CuaDriver.app/Contents/MacOS/cua-driver",
  },
  "arm64-win32": {
    target: "windows-arm64",
    extension: "zip",
    sha256: "febd264c6109195b700e02966e47e0fd8b054647fe88337d40274f2d7fc3a790",
    files: ["cua-driver.exe", "cua-driver-uia.exe", "cua-cursor-theme.exe", "LICENSE", "THIRD_PARTY_NOTICES.md"],
    executable: "cua-driver.exe",
  },
  "x64-win32": {
    target: "windows-x86_64",
    extension: "zip",
    sha256: "18c22c0eb75ad5942d666999b355fa098749e2e40f86f74e9ccf55794eb2a8dd",
    files: ["cua-driver.exe", "cua-driver-uia.exe", "cua-cursor-theme.exe", "LICENSE", "THIRD_PARTY_NOTICES.md"],
    executable: "cua-driver.exe",
  },
} as const

export type CuaDriverConfig = (typeof CUA_DRIVER_PLATFORM)[keyof typeof CUA_DRIVER_PLATFORM]

export const cuaDriverFolder = (config: CuaDriverConfig) => `cua-driver-rs-${CUA_DRIVER_VERSION}-${config.target}`
export const cuaDriverArchive = (config: CuaDriverConfig) => `${cuaDriverFolder(config)}.${config.extension}`
export const cuaDriverURL = (config: CuaDriverConfig) =>
  `https://github.com/trycua/cua/releases/download/cua-driver-rs-v${CUA_DRIVER_VERSION}/${cuaDriverArchive(config)}`

export function cuaDriverFor(key: string): CuaDriverConfig | undefined {
  return key in CUA_DRIVER_PLATFORM ? CUA_DRIVER_PLATFORM[key as keyof typeof CUA_DRIVER_PLATFORM] : undefined
}
