import { expect, test } from "bun:test"
import { CUA_DRIVER_VERSION, cuaDriverArchive, cuaDriverFor, cuaDriverURL } from "./cua-driver-release"

test("every Windows and macOS build target bundles a pinned, checksummed Cua Driver", () => {
  for (const key of ["x64-win32", "arm64-win32", "x64-darwin", "arm64-darwin"]) {
    const config = cuaDriverFor(key)
    expect(config).toBeDefined()
    expect(config?.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(config?.files).toContain(config?.executable.split("/")[0])
    expect(config?.files).toContain("LICENSE")
  }
})

test("Windows ships the helpers cua-driver.exe starts", () => {
  expect(cuaDriverFor("x64-win32")?.files).toEqual(
    expect.arrayContaining(["cua-driver.exe", "cua-driver-uia.exe", "cua-cursor-theme.exe"]),
  )
})

test("macOS keeps the signed CuaDriver.app so its grants stay the driver's own", () => {
  expect(cuaDriverFor("arm64-darwin")?.executable).toBe("CuaDriver.app/Contents/MacOS/cua-driver")
})

test("the archive comes from the trycua release for the pinned version", () => {
  const config = cuaDriverFor("x64-win32")
  if (!config) throw new Error("missing x64-win32")
  expect(cuaDriverArchive(config)).toBe(`cua-driver-rs-${CUA_DRIVER_VERSION}-windows-x86_64.zip`)
  expect(cuaDriverURL(config)).toBe(
    `https://github.com/trycua/cua/releases/download/cua-driver-rs-v${CUA_DRIVER_VERSION}/cua-driver-rs-${CUA_DRIVER_VERSION}-windows-x86_64.zip`,
  )
})

test("Linux gets no bundled driver", () => {
  expect(cuaDriverFor("x64-linux")).toBeUndefined()
})
