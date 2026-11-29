import { $ } from "bun"
import { downloadCliToResources, downloadCuaDriverToResources } from "./utils"

await $`bun run install-electron`

await $`bun ./scripts/copy-icons.ts ${process.env.TENON_CHANNEL ?? "dev"}`

await $`cd ../tenon && bun script/build-node.ts`
await downloadCuaDriverToResources().catch((error: unknown) =>
  console.warn(
    `Cua Driver not downloaded; computer use needs one on PATH: ${error instanceof Error ? error.message : error}`,
  ),
)
if (process.env.TENON_BUNDLE_CLI === "1" || process.env.TENON_SIDECAR_V2 === "1") await downloadCliToResources()
