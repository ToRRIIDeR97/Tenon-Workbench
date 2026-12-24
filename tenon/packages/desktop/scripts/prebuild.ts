#!/usr/bin/env bun
import { $ } from "bun"

import {
  downloadCliToResources,
  downloadCuaDriverToResources,
  downloadRipgrepToResources,
  resolveChannel,
} from "./utils"

const channel = resolveChannel()
await $`bun ./scripts/copy-icons.ts ${channel}`
await $`bun ./scripts/copy-metainfo.ts ${channel}`

await $`cd ../tenon && bun script/build-node.ts`
await $`bun ./scripts/stage-codetonomy.ts`
await downloadRipgrepToResources()
await downloadCuaDriverToResources()
if (channel === "dev" && Bun.env.TENON_BUNDLE_CLI === "1") await downloadCliToResources()
