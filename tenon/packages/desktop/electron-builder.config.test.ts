import { expect, test } from "bun:test"
import type { Configuration } from "electron-builder"
import { detectDesktopNativeLocale } from "@tenon/app/i18n/desktop-native"

const channels = [
  {
    channel: "dev",
    appId: "io.github.torriider97.tenonworkbench.dev",
    name: "tenon-workbench-dev",
    scheme: "tenon-dev",
  },
  {
    channel: "beta",
    appId: "io.github.torriider97.tenonworkbench.beta",
    name: "tenon-workbench-beta",
    scheme: "tenon-beta",
  },
  { channel: "prod", appId: "io.github.torriider97.tenonworkbench", name: "tenon-workbench", scheme: "tenon" },
] as const

for (const channel of channels) {
  test(`uses one Linux desktop identity for ${channel.channel}`, async () => {
    const previous = process.env.TENON_CHANNEL
    process.env.TENON_CHANNEL = channel.channel

    const module = await import(`./electron-builder.config.ts?channel=${channel.channel}`)
    const config = module.default as Configuration

    if (previous === undefined) delete process.env.TENON_CHANNEL
    else process.env.TENON_CHANNEL = previous

    expect(config.appId).toBe(channel.appId)
    expect(config.productName).toStartWith("Tenon Workbench")
    expect(config.publish).toBeNull()
    expect(config.extraMetadata?.desktopName).toBe(`${channel.appId}.desktop`)
    expect(config.linux?.executableName).toBe(channel.appId)
    expect(config.linux?.desktop?.entry?.StartupWMClass).toBe(channel.appId)
    expect(config.deb?.fpm).toContainEqual(expect.stringContaining(`/usr/share/metainfo/${channel.appId}.metainfo.xml`))
    expect(config.rpm?.fpm).toContainEqual(expect.stringContaining(`/usr/share/metainfo/${channel.appId}.metainfo.xml`))
    expect(config.extraMetadata?.name).toBe(channel.name)
    expect(config.deb?.packageName).toBe(channel.name)
    expect(config.rpm?.packageName).toBe(channel.name)
    expect(config.protocols).toEqual(expect.objectContaining({ schemes: [channel.scheme] }))
    expect(JSON.stringify(config)).not.toContain("ai.opencode.desktop")
    expect(config.files).toContain("!out/**/*.map")
    expect(config.files).toContain("!**/node_modules/**/*.map")
    expect(config.files).toContain("!**/node_modules/effect/src/**")
    expect(config.files?.toString()).not.toContain("drizzle-orm")
  })
}

test("macOS builds explain microphone use for dictation", async () => {
  const module = await import("./electron-builder.config.ts?dictation")
  const config = module.default as Configuration
  expect(config.mac?.extendInfo).toEqual(
    expect.objectContaining({ NSMicrophoneUsageDescription: expect.stringContaining("dictation") }),
  )
})

test("keeps exactly the Chromium languages an app locale can detect", async () => {
  const module = await import("./electron-builder.config.ts?locales")
  const config = module.default as Configuration
  const kept = config.electronLanguages as string[]

  expect(kept).toEqual(["en-GB", "en-US"])
  for (const locale of ["fr", "pt-BR", "zh-TW"]) expect(detectDesktopNativeLocale([locale])).toBe("en")
  expect(config.mac?.electronLanguages).toEqual(["en", "en_GB", "en_US"])
})
