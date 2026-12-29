import { expect, mock, test } from "bun:test"
import { electronMock } from "./electron-mock"

const calls: string[] = []
const blocked: ((details: { url: string }, callback: (result: { cancel: boolean }) => void) => void)[] = []
const contents = {
  isDestroyed: () => false,
  getURL: () => "http://localhost:5173/",
  getTitle: () => "app",
  isLoading: () => false,
  navigationHistory: { canGoBack: () => false, canGoForward: () => false },
  on: () => {},
  setWindowOpenHandler: () => {},
  executeJavaScript: async () => calls.push("main-world"),
  executeJavaScriptInIsolatedWorld: async () => calls.push("isolated-world") && true,
}
const window = {
  isDestroyed: () => false,
  once: () => {},
  contentView: { addChildView: () => {}, removeChildView: () => {} },
  webContents: { send: () => {}, getZoomFactor: () => 1 },
}

void mock.module("electron", () =>
  electronMock({
    BrowserWindow: class {
      static getFocusedWindow = () => window
      static getAllWindows = () => [window]
    },
    WebContentsView: class {
      webContents = contents
      setVisible() {}
      setBounds() {}
    },
    session: {
      fromPartition: () => ({
        setPermissionRequestHandler: () => {},
        setPermissionCheckHandler: () => {},
        webRequest: {
          onBeforeRequest: (handler: (typeof blocked)[number]) => blocked.push(handler),
          onErrorOccurred: () => {},
        },
      }),
    },
    screen: {},
    dialog: {},
    nativeTheme: {},
    nativeImage: {},
    globalShortcut: {},
    powerMonitor: {},
    webContents: { fromId: () => undefined },
  }),
)

const { startBrowserBridge } = await import("./browser")

test("agent page actions run outside the page's own world and can't reach the bridge", async () => {
  const bridge = await startBrowserBridge()
  const call = (tool: string, body: Record<string, unknown>) =>
    fetch(`${bridge.url}/${tool}`, {
      method: "POST",
      headers: { authorization: `Bearer ${bridge.token}` },
      body: JSON.stringify(body),
    }).then((response) => response.json())

  await call("browser_snapshot", {})
  await call("browser_click", { selector: "#go" })
  await call("browser_type", { selector: "#name", text: "x" })
  expect(calls).toEqual(["isolated-world", "isolated-world", "isolated-world"])

  const cancelled = (url: string) => {
    let cancel = false
    blocked[0]({ url }, (result) => (cancel = result.cancel))
    return cancel
  }
  expect(cancelled(`${bridge.url}/browser_snapshot`)).toBe(true)
  expect(cancelled(bridge.url.replace("127.0.0.1", "localhost"))).toBe(true)
  expect(cancelled("http://localhost:5173/")).toBe(false)
})
