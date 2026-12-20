import { $ } from "bun"
import { downloadCliToResources, downloadCuaDriverToResources } from "./utils"
import { buildSidecar, hostTriple } from "./sidecar"

await $`bun ./scripts/copy-icons.ts ${process.env.TENON_CHANNEL ?? "dev"}`
await $`bun ./scripts/native-strings.ts`
await $`bun ./scripts/bridge.ts`
await $`bun ./scripts/build-native.ts`
await buildSidecar(hostTriple())
await downloadCuaDriverToResources().catch((error: unknown) =>
  console.warn(
    `Cua Driver not downloaded; computer use needs one on PATH: ${error instanceof Error ? error.message : error}`,
  ),
)
if (process.env.TENON_BUNDLE_CLI === "1") await downloadCliToResources()
