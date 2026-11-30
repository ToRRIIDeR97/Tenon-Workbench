import config from "../../playwright.config"

const port = Number(process.env.PLAYWRIGHT_PORT ?? 3000)
const skipBuild = process.env.PLAYWRIGHT_SKIP_BUILD === "1"
const reuseServer = process.env.PLAYWRIGHT_REUSE_SERVER === "1"
process.env.PLAYWRIGHT_SERVER_PORT = String(port)
process.env.TENON_PERFORMANCE_RUN_ID ??= `${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}`

export default {
  ...config,
  testDir: ".",
  testIgnore: "unit/**",
  outputDir: "../test-results/performance",
  fullyParallel: false,
  workers: 1,
  reporter: [["html", { outputFolder: "../playwright-report/performance", open: "never" }], ["line"]],
  webServer: {
    ...config.webServer,
    command: skipBuild
      ? `bun run serve -- --host 0.0.0.0 --port ${port} --strictPort`
      : `bun run build && bun run serve -- --host 0.0.0.0 --port ${port} --strictPort`,
    reuseExistingServer: reuseServer,
  },
}
