export const E2E_DEFAULT_PORT = 3917

export const e2ePort = (env: Readonly<Record<string, string | undefined>> = process.env) =>
  Number(env.PLAYWRIGHT_PORT ?? E2E_DEFAULT_PORT)
