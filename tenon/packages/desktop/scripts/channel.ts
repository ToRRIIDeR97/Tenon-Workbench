export type Channel = "dev" | "beta" | "prod"

export function parseChannel(raw: string | undefined): Channel {
  if (raw === "dev" || raw === "beta" || raw === "prod") return raw
  if (raw === "latest") return "prod"
  return "dev"
}

const IDENTITIES = {
  dev: {
    appId: "io.github.torriider97.tenonworkbench.dev",
    productName: "Tenon Workbench Dev",
    packageName: "tenon-workbench-dev",
    scheme: "tenon-dev",
  },
  beta: {
    appId: "io.github.torriider97.tenonworkbench.beta",
    productName: "Tenon Workbench Beta",
    packageName: "tenon-workbench-beta",
    scheme: "tenon-beta",
  },
  prod: {
    appId: "io.github.torriider97.tenonworkbench",
    productName: "Tenon Workbench",
    packageName: "tenon-workbench",
    scheme: "tenon",
  },
} as const

export function channelIdentity(channel: Channel) {
  const identity = IDENTITIES[channel]
  return {
    channel,
    ...identity,
    artifactName: `${identity.packageName}-\${os}-\${arch}.\${ext}`,
    outputDir: `dist/${channel}`,
  }
}

const PLATFORM_FLAGS: Partial<Record<NodeJS.Platform, string>> = { win32: "--win", darwin: "--mac" }

export function packageSteps(channel: Channel, platform: NodeJS.Platform) {
  return {
    env: { TENON_CHANNEL: channel },
    commands: [
      ["bun", "run", "build"],
      ["bun", "run", "package", "--", PLATFORM_FLAGS[platform] ?? "--linux", "--publish", "never"],
    ],
  }
}
