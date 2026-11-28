import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { channelIdentity, packageSteps } from "./channel"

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
  test("build with the channel, then package for the platform without publishing", () => {
    const steps = packageSteps("prod", "win32")
    expect(steps.env).toMatchObject({ TENON_CHANNEL: "prod" })
    expect(steps.commands).toEqual([
      ["bun", "run", "build"],
      ["bun", "run", "package", "--", "--win", "--publish", "never"],
    ])
    expect(packageSteps("dev", "darwin").commands[1]).toEqual([
      "bun",
      "run",
      "package",
      "--",
      "--mac",
      "--publish",
      "never",
    ])
    expect(packageSteps("dev", "linux").commands[1]).toContain("--linux")
  })

  test("the root scripts run both builds and desktop:build stays the dev build", () => {
    const root = JSON.parse(readFileSync(path.resolve(import.meta.dir, "../../../../package.json"), "utf8"))
    expect(root.scripts["desktop:build:dev"]).toContain("--channel dev")
    expect(root.scripts["desktop:build:prod"]).toContain("--channel prod")
    expect(root.scripts["desktop:build"]).toBe("bun run desktop:build:dev")
  })
})
