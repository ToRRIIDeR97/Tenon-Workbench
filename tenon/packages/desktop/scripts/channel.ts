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

export function packageSteps(channel: Channel, _platform: NodeJS.Platform) {
  return {
    env: { TENON_CHANNEL: channel },
    commands: [
      ["bun", "run", "build"],
      ["bun", "./scripts/bundle.ts"],
    ],
  }
}

export type BundleResources = {
  dictation?: string
  ripgrep?: boolean
  cuaDriver?: boolean
  codetonomy?: boolean
  nativeAddon?: boolean
}

export type BundleSigning = {
  macIdentity: boolean
  windowsSignScript?: string
}

export function tauriConfig(
  channel: Channel,
  version: string,
  resources: BundleResources,
  signing: BundleSigning,
): Record<string, unknown> {
  const identity = channelIdentity(channel)
  const files: Record<string, string> = {
    "../resources/icons/icon.png": "icons/icon.png",
    "../resources/icons/icon.ico": "icons/icon.ico",
    "../resources/icons/dock.png": "icons/dock.png",
  }
  if (resources.dictation) files[resources.dictation] = `dictation/${resources.dictation.split(/[\\/]/).pop()}`
  if (resources.nativeAddon) files["../../native/tenon_native.node"] = "native/tenon_native.node"
  if (resources.ripgrep) files["../resources/ripgrep/"] = "ripgrep/"
  if (resources.cuaDriver) files["../resources/cua-driver/"] = "cua-driver/"
  if (resources.codetonomy) files["../resources/codetonomy/"] = "codetonomy/"
  return {
    productName: identity.productName,
    mainBinaryName: identity.packageName,
    identifier: identity.appId,
    version,
    plugins: { "deep-link": { desktop: { schemes: [identity.scheme] } } },
    bundle: {
      resources: files,
      macOS: {
        minimumSystemVersion: "11.0",
        hardenedRuntime: true,
        entitlements: signing.macIdentity ? "../resources/entitlements.plist" : "../resources/entitlements.adhoc.plist",
        ...(signing.macIdentity ? {} : { signingIdentity: "-" }),
      },
      windows: {
        nsis: { installMode: "currentUser" },
        ...(signing.windowsSignScript
          ? { signCommand: `pwsh -NoLogo -NoProfile -ExecutionPolicy Bypass -File ${signing.windowsSignScript} %1` }
          : {}),
      },
      linux: {
        deb: {
          section: "devel",
          files: {
            [`/usr/share/metainfo/${identity.appId}.metainfo.xml`]: `../resources/${identity.appId}.metainfo.xml`,
          },
        },
      },
    },
  }
}
