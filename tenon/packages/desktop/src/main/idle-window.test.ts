import { expect, test } from "bun:test"
import { destroyWhenHidden } from "./idle-window"

function fakeWindow() {
  const listeners = new Map<string, () => void>()
  const state = { visible: false, closed: false, unsent: false }
  const window = {
    isDestroyed: () => state.closed,
    isVisible: () => state.visible,
    close: () => (state.closed = true),
    on: (name: string, listener: () => void) => listeners.set(name, listener),
    webContents: { executeJavaScript: async () => state.unsent },
  }
  destroyWhenHidden(window as unknown as Parameters<typeof destroyWhenHidden>[0], 20)
  return {
    state,
    hide: () => {
      state.visible = false
      listeners.get("hide")?.()
    },
    show: () => {
      state.visible = true
      listeners.get("show")?.()
    },
  }
}

test("a window is destroyed after staying hidden, unless reopened or holding typed text", async () => {
  const gone = fakeWindow()
  const reopened = fakeWindow()
  const drafting = fakeWindow()
  drafting.state.unsent = true
  for (const item of [gone, reopened, drafting]) item.hide()
  reopened.show()
  await Bun.sleep(70)
  expect([gone, reopened, drafting].map((item) => item.state.closed)).toEqual([true, false, false])
  drafting.state.unsent = false
  await Bun.sleep(70)
  expect(drafting.state.closed).toBe(true)
})
