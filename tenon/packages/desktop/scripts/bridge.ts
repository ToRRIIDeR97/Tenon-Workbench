#!/usr/bin/env bun
const result = await Bun.build({
  entrypoints: [new URL("../src/bridge/index.ts", import.meta.url).pathname],
  outdir: new URL("../out/bridge", import.meta.url).pathname,
  naming: "bridge.js",
  format: "iife",
  target: "browser",
  minify: true,
})
if (!result.success) {
  for (const log of result.logs) console.error(log)
  process.exit(1)
}
console.log("Wrote out/bridge/bridge.js")
