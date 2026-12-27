import { expect, mock, test } from "bun:test"
import { electronMock } from "./electron-mock"

let idleState = "active"
let idleSeconds = 0

void mock.module("electron", () =>
  electronMock({
    powerMonitor: {
      getSystemIdleState: () => idleState,
      getSystemIdleTime: () => idleSeconds,
    },
    BrowserWindow: { getFocusedWindow: () => undefined },
    webContents: { fromId: () => undefined },
    protocol: { registerSchemesAsPrivileged: () => {} },
    screen: {},
    globalShortcut: {},
  }),
)
void mock.module("electron-log/main.js", () => ({
  default: { transports: {}, scope: () => ({ info: () => {}, warn: () => {}, error: () => {} }) },
}))
void mock.module("electron-log", () => ({}))

const { AWAY_SECONDS, createReachService } = await import("./reach")

test("the microphone is not free while the user is away", async () => {
  const reach = createReachService({ dictating: () => false })
  reach.otherAppUsesMicrophone = async () => false
  expect(AWAY_SECONDS).toBe(300)

  idleState = "active"
  idleSeconds = AWAY_SECONDS
  expect(await reach.microphoneFree(false)).toBe(false)
  expect(await reach.microphoneFree(true)).toBe(false)

  idleState = "active"
  idleSeconds = AWAY_SECONDS - 1
  expect(await reach.microphoneFree(true)).toBe(true)

  idleState = "locked"
  idleSeconds = 0
  expect(await reach.microphoneFree(false)).toBe(false)
  expect(reach.locked()).toBe(true)
})
