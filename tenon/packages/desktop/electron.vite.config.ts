import { sentryVitePlugin } from "@sentry/vite-plugin"
import { defineConfig } from "electron-vite"
import appPlugin from "@tenon/app/vite"
import * as fs from "node:fs/promises"
import { build, type Plugin } from "vite"
import { parseChannel } from "./scripts/channel"

const TENON_SERVER_DIST = "../tenon/dist/node"

const channel = parseChannel(process.env.TENON_CHANNEL)

const nodePtyPkg = `@lydell/node-pty-${process.platform}-${process.arch}`

const sentry =
  process.env.SENTRY_AUTH_TOKEN && process.env.SENTRY_ORG && process.env.SENTRY_PROJECT
    ? sentryVitePlugin({
        authToken: process.env.SENTRY_AUTH_TOKEN,
        org: process.env.SENTRY_ORG,
        project: process.env.SENTRY_PROJECT,
        telemetry: false,
        release: {
          name: process.env.SENTRY_RELEASE ?? process.env.VITE_SENTRY_RELEASE,
        },
        sourcemaps: {
          assets: "./out/renderer/**",
          filesToDeleteAfterUpload: "./out/renderer/**/*.map",
        },
      })
    : false

const readableStacks = {
  charset: "ascii",
  minifyIdentifiers: false,
  minifySyntax: true,
  minifyWhitespace: true,
} as const

const nodePtyNarrower: Plugin = {
  name: "opencode:node-pty-narrower",
  enforce: "pre",
  resolveId(s) {
    if (s === "@lydell/node-pty") return { id: nodePtyPkg, external: true }
  },
}

async function buildServerScript() {
  await build({
    configFile: false,
    logLevel: "warn",
    plugins: [nodePtyNarrower],
    esbuild: { charset: "ascii" },
    ssr: { noExternal: true },
    build: {
      ssr: `${TENON_SERVER_DIST}/node.js`,
      outDir: "out/main/chunks",
      emptyOutDir: false,
      copyPublicDir: false,
      minify: "esbuild",
      target: "node24",
      rollupOptions: {
        output: { format: "system", entryFileNames: "server.js", inlineDynamicImports: true },
      },
    },
  })
}

export default defineConfig({
  main: {
    define: {
      "import.meta.env.TENON_CHANNEL": JSON.stringify(channel),
    },
    esbuild: { keepNames: true, charset: "ascii" },
    build: {
      minify: "esbuild",
      rollupOptions: {
        input: { index: "src/main/index.ts", sidecar: "src/main/sidecar.ts" },
        output: {
          banner: `
// -- CommonJS Shims --
import __cjs_mod__ from 'node:module';
const __filename = import.meta.filename;
const __dirname = import.meta.dirname;
const require = __cjs_mod__.createRequire(import.meta.url);
`,
        },
      },
      externalizeDeps: { include: [nodePtyPkg] },
    },
    plugins: [
      nodePtyNarrower,
      {
        name: "tenon:server-script",
        writeBundle: buildServerScript,
      },
      {
        name: "opencode:copy-server-assets",
        async writeBundle() {
          for (const l of await fs.readdir(TENON_SERVER_DIST)) {
            if (!l.endsWith(".wasm") && l !== "models-snapshot.json.zst") continue
            await fs.writeFile(`./out/main/chunks/${l}`, await fs.readFile(`${TENON_SERVER_DIST}/${l}`))
          }
        },
      },
    ],
  },
  preload: {
    build: {
      rollupOptions: {
        input: { index: "src/preload/index.ts" },
        output: {
          format: "cjs",
          entryFileNames: "[name].js",
        },
      },
    },
  },
  renderer: {
    plugins: [appPlugin.filter((item) => !("name" in item) || item.name !== "opencode-desktop:theme-preload"), sentry],
    publicDir: "../../../app/public",
    root: "src/renderer",
    esbuild: readableStacks,
    build: {
      minify: "esbuild",
      sourcemap: "hidden",
      rollupOptions: {
        input: {
          main: "src/renderer/index.html",
        },
      },
    },
  },
})
