import { execFile, execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

import type { Configuration } from "electron-builder"

import { channelIdentity, parseChannel } from "./scripts/channel"

const execFileAsync = promisify(execFile)
const packageDir = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(packageDir, "../..")
const signScript = path.join(rootDir, "script", "sign-windows.ps1")
const metainfoFpm = (appId: string) =>
  `${path.join(packageDir, "resources", `${appId}.metainfo.xml`)}=/usr/share/metainfo/${appId}.metainfo.xml`

const hasMacIdentity = (() => {
  if (process.platform !== "darwin") return true
  if (process.env.CSC_LINK || process.env.CSC_NAME) return true
  try {
    return execFileSync("security", ["find-identity", "-v", "-p", "codesigning"], { encoding: "utf8" }).includes(
      "Developer ID Application",
    )
  } catch {
    return false
  }
})()
const macEntitlements = hasMacIdentity ? "resources/entitlements.plist" : "resources/entitlements.adhoc.plist"

const channel = parseChannel(process.env.TENON_CHANNEL)
const identity = channelIdentity(channel)

const outputDir =
  process.platform === "darwin" && process.env.GITHUB_ACTIONS !== "true"
    ? path.join(os.homedir(), "Library", "Caches", "tenon-workbench", identity.outputDir)
    : identity.outputDir

async function signWindows(configuration: { path: string }) {
  if (process.platform !== "win32") return
  if (process.env.GITHUB_ACTIONS !== "true") return

  await execFileAsync(
    "pwsh",
    ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", signScript, configuration.path],
    { cwd: rootDir },
  )
}

const dictationDir = path.join(
  process.env.CARGO_TARGET_DIR ?? path.join(packageDir, "..", "dictation", "target"),
  "release",
)
const dictationEngine = process.platform === "win32" ? "tenon-dictation.exe" : "tenon-dictation"
const dictationLibraries = process.platform === "win32" ? ["onnxruntime.dll", "sherpa-onnx-c-api.dll"] : []
const hasDictationEngine = existsSync(path.join(dictationDir, dictationEngine))
const missingLibraries = dictationLibraries.filter((name) => !existsSync(path.join(dictationDir, name)))
if (hasDictationEngine && missingLibraries.length)
  throw new Error(
    `${missingLibraries.join(" and ")} not found in ${dictationDir}; rebuild tenon-dictation, which can't start without them`,
  )
const dictationResources = hasDictationEngine
  ? [{ from: dictationDir, to: "dictation", filter: [dictationEngine, ...dictationLibraries] }]
  : (console.warn(`tenon-dictation not found in ${dictationDir}; the package will have no dictation engine`), [])

const nativeAddonDir = path.join(packageDir, "..", "native")
const nativeAddonResources = existsSync(path.join(nativeAddonDir, "tenon_native.node"))
  ? [{ from: nativeAddonDir, to: "native", filter: ["tenon_native.node"] }]
  : (console.warn(`tenon_native.node not found in ${nativeAddonDir}; the package will use the JavaScript fallbacks`),
    [])

const ripgrepResources = existsSync(path.join(packageDir, "resources", "ripgrep"))
  ? [{ from: "resources/ripgrep", to: "ripgrep", filter: ["rg", "rg.exe"] }]
  : (console.warn("ripgrep not found in resources/ripgrep; the package will download it on first search"), [])

const cuaDriverResources = existsSync(path.join(packageDir, "resources", "cua-driver", ".version"))
  ? [{ from: "resources/cua-driver", to: "cua-driver", filter: ["**/*", "!.version"] }]
  : (console.warn("Cua Driver not found in resources/cua-driver; the package will have no computer use driver"), [])

const codetonomyDir = path.join(packageDir, "resources", "codetonomy")
const codetonomyBinary = process.platform === "win32" ? "Codetonomy.exe" : "Codetonomy"
const codetonomyResources = existsSync(path.join(codetonomyDir, codetonomyBinary))
  ? [
      {
        from: "resources/codetonomy",
        to: "codetonomy",
        filter: [codetonomyBinary, "sandbox-windows/**"],
      },
    ]
  : (console.warn(
      "Codetonomy not found in resources/codetonomy; the package will use Codetonomy from PATH (stage it with scripts/stage-codetonomy.ts for release builds)",
    ),
    [])

const CHROMIUM_LOCALES = ["en-GB", "en-US"]

const getBase = (appId: string): Configuration => ({
  artifactName: identity.artifactName,
  publish: null,
  directories: {
    output: outputDir,
    buildResources: "resources",
  },
  extraMetadata: {
    name: identity.packageName,
    desktopName: `${appId}.desktop`,
  },
  electronLanguages: CHROMIUM_LOCALES,
  files: [
    "out/**/*",
    "!out/**/*.map",
    "!**/node_modules/**/*.map",
    "!**/node_modules/effect/src/**",
    "resources/**/*",
    "!resources/opencode-cli*",
    "!resources/ripgrep/**",
    "!resources/cua-driver/**",
    "!resources/codetonomy/**",
  ],
  electronFuses: {
    runAsNode: false,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    enableEmbeddedAsarIntegrityValidation: true,
    onlyLoadAppFromAsar: true,
    grantFileProtocolExtraPrivileges: false,
  },
  extraResources: [
    ...dictationResources,
    ...nativeAddonResources,
    ...ripgrepResources,
    ...cuaDriverResources,
    ...codetonomyResources,
    ...(channel === "dev" && process.env.TENON_BUNDLE_CLI === "1"
      ? [
          {
            from: "resources/",
            to: "",
            filter: ["opencode-cli", "opencode-cli.exe"],
          },
        ]
      : []),
  ],
  mac: {
    category: "public.app-category.developer-tools",
    electronLanguages: ["en", ...CHROMIUM_LOCALES.map((locale) => locale.replace("-", "_"))],
    icon: `resources/icons/icon.icns`,
    hardenedRuntime: true,
    gatekeeperAssess: false,
    entitlements: macEntitlements,
    entitlementsInherit: macEntitlements,
    signIgnore: ["/cua-driver/CuaDriver\\.app/"],
    extendInfo: {
      NSMicrophoneUsageDescription:
        "Tenon Workbench uses the microphone for dictation and spoken conversation, transcribed on this Mac.",
    },
    ...(hasMacIdentity ? { notarize: true } : { identity: "-", notarize: false }),
    target: ["dmg", "zip"],
  },
  dmg: {
    sign: true,
  },
  protocols: {
    name: identity.productName,
    schemes: [identity.scheme],
  },
  win: {
    icon: `resources/icons/icon.ico`,
    signtoolOptions: {
      sign: signWindows,
    },
    target: ["nsis"],
    verifyUpdateCodeSignature: false,
  },
  nsis: {
    oneClick: true,
    perMachine: false,
    installerIcon: `resources/icons/icon.ico`,
    installerHeaderIcon: `resources/icons/icon.ico`,
  },
  linux: {
    icon: `resources/icons`,
    category: "Development",
    executableName: appId,
    desktop: {
      entry: {
        StartupWMClass: appId,
      },
    },
    target: ["AppImage", "deb", "rpm"],
  },
})

function getConfig(): Configuration {
  const base = getBase(identity.appId)
  const fpm = [metainfoFpm(identity.appId)]
  return {
    ...base,
    appId: identity.appId,
    productName: identity.productName,
    deb: { packageName: identity.packageName, fpm },
    rpm: { packageName: identity.packageName, fpm },
  }
}

export default getConfig()
