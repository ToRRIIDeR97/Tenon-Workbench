#!/usr/bin/env bun
import { $ } from "bun"

import {
  downloadCliToResources,
  downloadCuaDriverToResources,
  resolveChannel,
} from "./utils"

const channel = resolveChannel()
await $`bun ./scripts/copy-icons.ts ${channel}`
await $`bun ./scripts/copy-metainfo.ts ${channel}`

await $`bun ./scripts/stage-codetonomy.ts`
await downloadCuaDriverToResources()
if (channel === "dev" && Bun.env.TENON_BUNDLE_CLI === "1") await downloadCliToResources()
