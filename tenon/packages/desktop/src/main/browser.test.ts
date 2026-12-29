import { expect, mock, test } from "bun:test"
import { electronMock } from "./electron-mock"

const calls: string[] = []
const blocked: ((details: { url: string }, callback: (result: { cancel: boolean }) => void) => void)[] = []
const views: FakeContents[] = []

class FakeContents {
  closed = false
  audible = false
  unsaved = false
  url = "http://localhost:5173/"
  restored: unknown
  navigationHistory = {
    canGoBack: () => false,
    canGoForward: () => false,
    getAllEntries: () => [{ url: this.url, title: "app", pageState: "c2Nyb2xs" }],
    getActiveIndex: () => 0,
    restore: async (saved: { entries: { url: string }[] }) => {
      this.restored = saved
    },
  }
  isDestroyed = () => this.closed
  close = () => {
    this.closed = true
  }
  getURL = () => this.url
  getTitle = () => "app"
  isLoading = () => false
  isCurrentlyAudible = () => this.audible
  loadURL = async (url: string) => {
    this.url = url
  }
  on = () => {}
  setWindowOpenHandler = () => {}
  executeJavaScript = async () => calls.push("main-world")
  executeJavaScriptInIsolatedWorld = async (_world: number, sources: { code: string }[]) => {
    if (sources[0].code.includes("defaultValue")) return this.unsaved
    calls.push("isolated-world")
    return true
  }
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
      webContents = new FakeContents()
      constructor() {
        views.push(this.webContents)
      }
      setVisible() {}
      setBounds() {}
    },
    session: {
      fromPartition: () => ({
        on: () => {},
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

const { navigateBrowser, showBrowser, startBrowserBridge, sweepBrowsers } = await import("./browser")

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

test("hidden views are hibernated unless they are in use, and come back with their history", async () => {
  const host = window as unknown as Parameters<typeof showBrowser>[0]
  const bounds = { x: 0, y: 0, width: 10, height: 10 }
  const open = async (scope: string) => {
    showBrowser(host, bounds, scope)
    await navigateBrowser(host, `http://localhost:5173/${scope.slice(1)}`, scope)
    return views.at(-1)!
  }
  const first = await open("/a")
  const audible = await open("/b")
  audible.audible = true
  const unsaved = await open("/c")
  unsaved.unsaved = true
  const plain = await open("/d")
  const shown = await open("/e")
  await sweepBrowsers()
  expect([first, audible, unsaved, plain, shown].map((view) => view.closed)).toEqual([true, false, false, true, false])

  showBrowser(host, undefined, "/e")
  await sweepBrowsers(Date.now() + 10 * 60_000)
  expect([audible, unsaved, plain, shown].map((view) => view.closed)).toEqual([false, false, true, true])

  showBrowser(host, bounds, "/a")
  expect(views.at(-1)!.restored).toMatchObject({ index: 0, entries: [{ url: "http://localhost:5173/a" }] })
})
