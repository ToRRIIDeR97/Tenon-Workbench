import { sentryVitePlugin } from "@sentry/vite-plugin"
import { defineConfig } from "vite"
import appPlugin from "@tenon/app/vite"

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

export default defineConfig({
  plugins: [appPlugin, sentry],
  root: "src/renderer",
  publicDir: "../../../app/public",
  base: "./",
  esbuild: { keepNames: true },
  server: { port: 5173, strictPort: true },
  build: {
    outDir: "../../out/renderer",
    emptyOutDir: true,
    minify: "esbuild",
    sourcemap: "hidden",
  },
})
