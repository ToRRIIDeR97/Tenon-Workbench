import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { channelIdentity, packageSteps, tauriConfig } from "./channel"

describe("AC-16 channel identity", () => {
  test("dev and prod differ in every field that would collide", () => {
    const dev = channelIdentity("dev")
    const prod = channelIdentity("prod")
    expect(dev).toMatchObject({
      appId: "io.github.torriider97.tenonworkbench.dev",
      productName: "Tenon Workbench Dev",
      scheme: "tenon-dev",
      outputDir: "dist/dev",
    })
    expect(prod).toMatchObject({
      appId: "io.github.torriider97.tenonworkbench",
      productName: "Tenon Workbench",
      scheme: "tenon",
      outputDir: "dist/prod",
    })
    expect(dev.artifactName).toStartWith("tenon-workbench-dev-")
    expect(prod.artifactName).toStartWith("tenon-workbench-")
    expect(prod.artifactName).not.toContain("-dev-")
    for (const key of ["appId", "productName", "scheme", "artifactName", "outputDir", "packageName"] as const)
      expect(dev[key]).not.toBe(prod[key])
  })
})

describe("AC-17 package steps", () => {
  test("build with the channel, then bundle the Tauri host", () => {
    const steps = packageSteps("prod", "win32")
    expect(steps.env).toMatchObject({ TENON_CHANNEL: "prod" })
    expect(steps.commands).toEqual([
      ["bun", "run", "build"],
      ["bun", "./scripts/bundle.ts"],
    ])
  })

  test("the bundle config carries the channel identity and only the resources that exist", () => {
    const config = tauriConfig(
      "beta",
      "1.2.3",
      { ripgrep: true, dictation: "/t/release/tenon-dictation" },
      { macIdentity: false },
    )
    expect(config).toMatchObject({
      productName: "Tenon Workbench Beta",
      mainBinaryName: "tenon-workbench-beta",
      identifier: "io.github.torriider97.tenonworkbench.beta",
      version: "1.2.3",
      plugins: { "deep-link": { desktop: { schemes: ["tenon-beta"] } } },
    })
    const bundle = config.bundle as {
      resources: Record<string, string>
      macOS: Record<string, unknown>
      windows: Record<string, unknown>
    }
    expect(bundle.resources["../resources/ripgrep/"]).toBe("ripgrep/")
    expect(bundle.resources["/t/release/tenon-dictation"]).toBe("dictation/tenon-dictation")
    expect(bundle.resources["../resources/cua-driver/"]).toBeUndefined()
    expect(bundle.macOS).toMatchObject({ signingIdentity: "-", entitlements: "../resources/entitlements.adhoc.plist" })
    expect(bundle.windows.signCommand).toBeUndefined()
    const signed = tauriConfig("prod", "1.2.3", {}, { macIdentity: true, windowsSignScript: "C:/sign.ps1" })
    expect((signed.bundle as { macOS: Record<string, unknown> }).macOS.signingIdentity).toBeUndefined()
    expect((signed.bundle as { windows: Record<string, unknown> }).windows.signCommand).toContain("C:/sign.ps1 %1")
  })

  test("the root scripts run both builds and desktop:build stays the dev build", () => {
    const root = JSON.parse(readFileSync(path.resolve(import.meta.dir, "../../../../package.json"), "utf8"))
    expect(root.scripts["desktop:build:dev"]).toContain("--channel dev")
    expect(root.scripts["desktop:build:prod"]).toContain("--channel prod")
    expect(root.scripts["desktop:build"]).toBe("bun run desktop:build:dev")
  })
})
