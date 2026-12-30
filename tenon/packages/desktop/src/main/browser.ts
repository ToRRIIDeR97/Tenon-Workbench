import { randomBytes, timingSafeEqual } from "node:crypto"
import { realpath } from "node:fs/promises"
import { createServer, type IncomingMessage } from "node:http"
import { isAbsolute, resolve } from "node:path"
import { BrowserWindow, dialog, nativeTheme, session, WebContentsView } from "electron"
import { isBlockedRequest, isLocal, needsAgentConsent } from "./browser-policy"
import { browserCertificateFailure, browserCrash, browserLoadFailure, type BrowserFailure } from "./browser-failure"
import { browserPartition, browserScopeKey, pickEvictableScope } from "./browser-scope"
import { nativeT } from "./native-translations"
import { renderSvg } from "./svg-render"
import { indicate, watch } from "./computer-indicator"
import {
  deviceInput,
  deviceLogs,
  deviceScreenshot,
  deviceStatus,
  installApp,
  isInsideFolder,
  launchApp,
} from "./device"

const MAX_LOG = 100
const MAX_PROJECT_BROWSERS = 8
const AGENT_SETTLE_MS = 1000
const AGENT_WORLD = 1001
const MAX_HIDDEN_VIEWS = 3
const HIDDEN_IDLE_MS = 3 * 60_000
const SWEEP_MS = 30_000

type Bounds = { x: number; y: number; width: number; height: number }
type LogEntry = { level: string; text: string }

type BrowserEntry = {
  scope: string
  partition: string
  view: WebContentsView | undefined
  window: BrowserWindow | undefined
  bounds: Bounds | undefined
  visible: boolean
  failure: BrowserFailure | undefined
  committed: boolean
  log: LogEntry[]
  agentCalls: number
  allowedHosts: Set<string>
  askingHosts: Set<string>
  lastUsed: number
  agentUsed: number
  downloads: number
  hibernated: { entries: Electron.NavigationEntry[]; index: number } | undefined
  restoring: Promise<void> | undefined
}

const state = {
  entries: new Map<string, BrowserEntry>(),
  activeWindow: undefined as BrowserWindow | undefined,
  visibleByWindow: new WeakMap<BrowserWindow, string>(),
  wiredSessions: new WeakSet<Electron.Session>(),
  blocked: new Set<string>(),
  sweeper: undefined as ReturnType<typeof setInterval> | undefined,
  sweeping: Promise.resolve(),
  threadSync: undefined as ((route: "sync_key" | "sync_token") => Promise<{ text: string }>) | undefined,
}

export function answerThreadSyncBridge(handler: (route: "sync_key" | "sync_token") => Promise<{ text: string }>) {
  state.threadSync = handler
}

function push(entry: BrowserEntry, item: LogEntry) {
  entry.log.push(item)
  if (entry.log.length > MAX_LOG) entry.log.shift()
}

function getOrCreateEntry(scope?: string) {
  const key = browserScopeKey(scope)
  const existing = state.entries.get(key)
  if (existing) {
    existing.lastUsed = Date.now()
    return existing
  }
  const entry: BrowserEntry = {
    scope: key,
    partition: browserPartition(key),
    view: undefined,
    window: undefined,
    bounds: undefined,
    visible: false,
    failure: undefined,
    committed: false,
    log: [],
    agentCalls: 0,
    allowedHosts: new Set<string>(),
    askingHosts: new Set<string>(),
    lastUsed: Date.now(),
    agentUsed: 0,
    downloads: 0,
    hibernated: undefined,
    restoring: undefined,
  }
  state.entries.set(key, entry)
  evictOverflow(key)
  return entry
}

function evictOverflow(keepScope: string) {
  while (state.entries.size > MAX_PROJECT_BROWSERS) {
    const candidates = [...state.entries.values()].filter((item) => item.scope !== keepScope)
    const victimScope = pickEvictableScope(
      candidates.filter((item) => !inUse(item, Date.now())),
      0,
    )
    if (!victimScope) return
    const victim = state.entries.get(victimScope)
    if (!victim) return
    destroyEntry(victim)
    state.entries.delete(victimScope)
  }
}

function destroyEntry(entry: BrowserEntry) {
  if (entry.view) {
    if (entry.window && !entry.window.isDestroyed()) {
      try {
        entry.window.contentView.removeChildView(entry.view)
      } catch {}
    }
    if (!entry.view.webContents.isDestroyed()) entry.view.webContents.close()
    entry.view = undefined
  }
  entry.window = undefined
  entry.visible = false
  entry.restoring = undefined
}

function liveContents(entry: BrowserEntry) {
  return entry.view && !entry.view.webContents.isDestroyed() ? entry.view.webContents : undefined
}

function inUse(entry: BrowserEntry, now: number) {
  const contents = liveContents(entry)
  return (
    entry.visible ||
    entry.agentCalls > 0 ||
    now - entry.agentUsed < HIDDEN_IDLE_MS ||
    entry.downloads > 0 ||
    !!contents?.isCurrentlyAudible() ||
    !!contents?.isLoading()
  )
}

const UNSAVED_INPUT = `[...document.querySelectorAll("input,textarea,select")].some((el) =>
  el.tagName === "SELECT"
    ? [...el.options].some((option) => option.selected !== option.defaultSelected && el.selectedIndex > 0)
    : el.type === "checkbox" || el.type === "radio"
      ? el.checked !== el.defaultChecked
      : el.type !== "hidden" && el.value !== el.defaultValue) ||
  [...document.querySelectorAll("[contenteditable]:not([contenteditable=false])")].some((el) => el.textContent.trim() !== "")`

async function hibernate(entry: BrowserEntry) {
  const contents = liveContents(entry)
  if (!contents) return false
  const unsaved = await inAgentWorld(contents, UNSAVED_INPUT).catch(() => true)
  if (unsaved || liveContents(entry) !== contents || inUse(entry, Date.now())) return false
  const history = contents.navigationHistory
  const entries = history.getAllEntries()
  const index = history.getActiveIndex()
  destroyEntry(entry)
  entry.hibernated = entries.length > 0 ? { entries, index } : undefined
  return true
}

export function sweepBrowsers(now = Date.now()) {
  state.sweeping = state.sweeping.then(() => sweep(now)).catch(() => undefined)
  return state.sweeping
}

async function sweep(now: number) {
  const hidden = [...state.entries.values()]
    .filter((entry) => !entry.visible && liveContents(entry))
    .sort((a, b) => a.lastUsed - b.lastUsed)
  let excess = hidden.length - MAX_HIDDEN_VIEWS
  for (const entry of hidden) {
    if (excess <= 0 && now - entry.lastUsed < HIDDEN_IDLE_MS) continue
    if (inUse(entry, now)) continue
    if (await hibernate(entry).catch(() => false)) excess--
  }
  if ([...state.entries.values()].some((entry) => liveContents(entry))) return
  clearInterval(state.sweeper)
  state.sweeper = undefined
}

function watchHiddenViews() {
  if (state.sweeper) return
  state.sweeper = setInterval(() => void sweepBrowsers(), SWEEP_MS)
  state.sweeper.unref?.()
}

function ensureView(entry: BrowserEntry) {
  if (entry.view && !entry.view.webContents.isDestroyed()) return entry.view
  const browserSession = session.fromPartition(entry.partition)
  if (!state.wiredSessions.has(browserSession)) {
    state.wiredSessions.add(browserSession)
    browserSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    browserSession.setPermissionCheckHandler(() => false)
    browserSession.webRequest.onBeforeRequest((details, callback) => {
      callback({ cancel: URL.canParse(details.url) && isBlockedRequest(new URL(details.url), state.blocked) })
    })
    browserSession.on("will-download", (_event, item) => {
      const target = state.entries.get(entry.scope)
      if (!target) return
      target.downloads++
      item.once("done", () => {
        target.downloads = Math.max(0, target.downloads - 1)
      })
    })
    browserSession.webRequest.onErrorOccurred((details) => {
      if (details.error === "net::ERR_ABORTED") return
      const target = state.entries.get(entry.scope)
      if (target) push(target, { level: "network", text: `${details.error} ${details.url}` })
    })
  }
  const view = new WebContentsView({
    webPreferences: { partition: entry.partition, sandbox: true, contextIsolation: true, nodeIntegration: false },
  })
  view.setVisible(false)
  const contents = view.webContents
  const holdForConsent = (url: string) => {
    const window = entry.window ?? state.activeWindow
    if (!window || !URL.canParse(url) || !needsAgentConsent(new URL(url), entry.agentCalls, entry.allowedHosts))
      return false
    const host = new URL(url).host
    if (entry.askingHosts.has(host)) return true
    entry.askingHosts.add(host)
    void askAgentHost(window, entry, host)
      .then((allowed) => (allowed ? contents.loadURL(url) : undefined))
      .catch(() => undefined)
      .finally(() => entry.askingHosts.delete(host))
    return true
  }
  contents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url) && !holdForConsent(url)) void contents.loadURL(url)
    return { action: "deny" }
  })
  contents.on("will-navigate", (event, url) => {
    if (!/^https?:/.test(url) || holdForConsent(url)) event.preventDefault()
  })
  contents.on("will-redirect", (event) => {
    if (event.isMainFrame && holdForConsent(event.url)) event.preventDefault()
  })
  contents.on("console-message", (event) => push(entry, { level: event.level, text: event.message }))
  contents.on("did-start-navigation", (event) => {
    if (!event.isMainFrame || event.isSameDocument) return
    entry.committed = false
    entry.failure = undefined
    sendState(entry)
  })
  contents.on("did-navigate-in-page", (_event, _url, isMainFrame) => {
    if (isMainFrame) entry.committed = true
  })
  contents.on("did-navigate", () => {
    entry.committed = true
  })
  contents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    const failure = browserLoadFailure({ errorCode, errorDescription, validatedURL, isMainFrame })
    if (!failure) return
    entry.failure = failure
    sendState(entry)
  })
  contents.on("render-process-gone", (_event, details) => {
    const failure = browserCrash(details, contents.getURL())
    if (!failure) return
    entry.failure = failure
    sendState(entry)
  })
  contents.on("certificate-error", (event, url, error, _certificate, callback, isMainFrame) => {
    event.preventDefault()
    callback(false)
    if (!isMainFrame) return
    entry.failure = browserCertificateFailure(url, error)
    sendState(entry)
  })
  for (const name of [
    "did-navigate",
    "did-navigate-in-page",
    "page-title-updated",
    "did-start-loading",
    "did-stop-loading",
  ] as const)
    contents.on(name as "did-navigate", () => sendState(entry))
  entry.view = view
  const saved = entry.hibernated
  entry.hibernated = undefined
  if (saved) entry.restoring = contents.navigationHistory.restore(saved).catch(() => undefined)
  watchHiddenViews()
  return view
}

function sendState(entry: BrowserEntry, targetWindow?: BrowserWindow) {
  const window = targetWindow ?? entry.window ?? state.activeWindow
  if (!window || window.isDestroyed()) return
  const contents = liveContents(entry)
  const saved = entry.hibernated?.entries[entry.hibernated.index]
  window.webContents.send("browser-state", {
    scope: entry.scope,
    url: contents?.getURL() || saved?.url || "",
    title: contents?.getTitle() || saved?.title || "",
    loading: contents?.isLoading() ?? false,
    canGoBack: contents?.navigationHistory.canGoBack() ?? false,
    canGoForward: contents?.navigationHistory.canGoForward() ?? false,
    error: entry.failure,
    committed: entry.committed,
  })
}

function hideWindowViews(window: BrowserWindow, exceptScope?: string) {
  for (const entry of state.entries.values()) {
    if (entry.scope === exceptScope) continue
    if (entry.window !== window) continue
    if (entry.visible) entry.lastUsed = Date.now()
    entry.visible = false
    if (entry.view && !entry.view.webContents.isDestroyed()) entry.view.setVisible(false)
  }
}

function attach(entry: BrowserEntry, window: BrowserWindow) {
  const view = ensureView(entry)
  if (entry.window !== window) {
    if (entry.window && !entry.window.isDestroyed()) {
      try {
        entry.window.contentView.removeChildView(view)
      } catch {}
    }
    window.contentView.addChildView(view)
    entry.window = window
    if (state.visibleByWindow.get(window) !== entry.scope) {
      entry.visible = false
      view.setVisible(false)
    }
    window.once("closed", () => {
      if (entry.window === window) {
        entry.window = undefined
        entry.visible = false
      }
      if (state.activeWindow === window) state.activeWindow = undefined
    })
  }
  return view
}

export function showBrowser(window: BrowserWindow, bounds: Bounds | undefined, scope?: string) {
  const key = browserScopeKey(scope)
  state.activeWindow = window
  if (bounds) {
    hideWindowViews(window, key)
    const entry = getOrCreateEntry(key)
    const view = attach(entry, window)
    entry.visible = true
    entry.bounds = bounds
    entry.lastUsed = Date.now()
    state.visibleByWindow.set(window, key)
    view.setBounds(roundBounds(bounds, window))
    view.setVisible(true)
    sendState(entry, window)
    void sweepBrowsers()
    return
  }
  hideWindowViews(window)
  state.visibleByWindow.delete(window)
  void sweepBrowsers()
  const existing = state.entries.get(key)
  if (existing) {
    existing.visible = false
    if (existing.view && !existing.view.webContents.isDestroyed()) existing.view.setVisible(false)
    sendState(existing, window)
    return
  }
  window.webContents.send("browser-state", {
    scope: key,
    url: "",
    title: "",
    loading: false,
    canGoBack: false,
    canGoForward: false,
    error: undefined,
    committed: false,
  })
}

function roundBounds(bounds: Bounds, window: BrowserWindow) {
  const zoom = window.webContents.getZoomFactor()
  return {
    x: Math.round(bounds.x * zoom),
    y: Math.round(bounds.y * zoom),
    width: Math.max(0, Math.round(bounds.width * zoom)),
    height: Math.max(0, Math.round(bounds.height * zoom)),
  }
}

export async function navigateBrowser(window: BrowserWindow, input: string, scope?: string) {
  state.activeWindow = window
  const entry = getOrCreateEntry(scope)
  const view = attach(entry, window)
  await entry.restoring
  const url = normalizeURL(input)
  if (!url) throw new Error("Enter a web address.")
  await view.webContents.loadURL(url).catch(() => undefined)
  sendState(entry, window)
}

export function normalizeURL(input: string) {
  const value = input.trim()
  if (!value) return
  if (/^https?:\/\//i.test(value)) return URL.canParse(value) ? value : undefined
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(value)) return `http://${value}`
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/.*)?$/.test(value)) return `https://${value}`
  return `https://duckduckgo.com/?q=${encodeURIComponent(value)}`
}

export function browserHistory(direction: "back" | "forward" | "reload", scope?: string) {
  const entry = state.entries.get(browserScopeKey(scope))
  const contents = entry?.view?.webContents
  if (!contents || contents.isDestroyed()) return
  if (direction === "back") contents.navigationHistory.goBack()
  if (direction === "forward") contents.navigationHistory.goForward()
  if (direction === "reload") contents.reload()
}

export async function captureBrowser(rect?: Bounds, scope?: string) {
  const entry = state.entries.get(browserScopeKey(scope))
  const contents = entry?.view?.webContents
  if (!contents || contents.isDestroyed()) return
  const image = await contents.capturePage(rect)
  return image.isEmpty() ? undefined : image.toDataURL()
}

const PICKER = `new Promise((resolve) => {
  const box = document.createElement("div")
  box.style.cssText = "position:fixed;z-index:2147483647;pointer-events:none;outline:2px solid #3b5cf6;background:rgba(59,92,246,.08);border-radius:3px"
  document.documentElement.appendChild(box)
  const selector = (el) => {
    if (el.id) return "#" + CSS.escape(el.id)
    const parts = []
    for (let node = el; node && node.nodeType === 1 && parts.length < 5; node = node.parentElement) {
      if (node.id) { parts.unshift("#" + CSS.escape(node.id)); break }
      const same = node.parentElement ? [...node.parentElement.children].filter((c) => c.tagName === node.tagName) : []
      parts.unshift(node.tagName.toLowerCase() + (same.length > 1 ? ":nth-of-type(" + (same.indexOf(node) + 1) + ")" : ""))
    }
    return parts.join(" > ")
  }
  const move = (e) => { const r = e.target.getBoundingClientRect(); Object.assign(box.style, { left: r.left + "px", top: r.top + "px", width: r.width + "px", height: r.height + "px" }) }
  const done = (value) => { removeEventListener("mousemove", move, true); removeEventListener("click", click, true); removeEventListener("keydown", key, true); box.remove(); resolve(value) }
  const click = (e) => {
    e.preventDefault(); e.stopPropagation()
    const el = e.target, r = el.getBoundingClientRect(), cs = getComputedStyle(el)
    done({ selector: selector(el), tag: el.tagName.toLowerCase(), text: (el.innerText || "").trim().slice(0, 200),
      html: el.outerHTML.slice(0, 1500), rect: { x: r.x, y: r.y, width: r.width, height: r.height },
      styles: { color: cs.color, background: cs.backgroundColor, font: cs.fontSize + " " + cs.fontFamily, padding: cs.padding, margin: cs.margin } })
  }
  const key = (e) => { if (e.key === "Escape") done(null) }
  addEventListener("mousemove", move, true); addEventListener("click", click, true); addEventListener("keydown", key, true)
})`

export async function pickElement(scope?: string) {
  const entry = state.entries.get(browserScopeKey(scope))
  const contents = entry?.view?.webContents
  if (!contents || contents.isDestroyed()) return null
  contents.focus()
  return contents.executeJavaScriptInIsolatedWorld(AGENT_WORLD, [{ code: PICKER }], true).catch(() => null)
}

const SNAPSHOT = `(() => {
  const selector = (el) => {
    if (el.id) return "#" + CSS.escape(el.id)
    const parts = []
    for (let node = el; node && node.nodeType === 1 && parts.length < 5; node = node.parentElement) {
      if (node.id) { parts.unshift("#" + CSS.escape(node.id)); break }
      const same = node.parentElement ? [...node.parentElement.children].filter((c) => c.tagName === node.tagName) : []
      parts.unshift(node.tagName.toLowerCase() + (same.length > 1 ? ":nth-of-type(" + (same.indexOf(node) + 1) + ")" : ""))
    }
    return parts.join(" > ")
  }
  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 }
  const elements = [...document.querySelectorAll("a[href],button,input,select,textarea,[role=button],[role=link],[contenteditable=true]")]
    .filter(visible).slice(0, 150)
    .map((el) => ({ selector: selector(el), role: el.getAttribute("role") || el.tagName.toLowerCase(),
      name: (el.getAttribute("aria-label") || el.innerText || el.value || el.placeholder || "").trim().slice(0, 80) }))
  const headings = [...document.querySelectorAll("h1,h2,h3")].filter(visible).slice(0, 40)
    .map((el) => ({ level: el.tagName.toLowerCase(), selector: selector(el), text: el.innerText.trim().slice(0, 120) }))
  return { url: location.href, title: document.title, headings, elements, text: (document.body?.innerText || "").slice(0, 8000) }
})()`

function inAgentWorld(contents: Electron.WebContents, code: string) {
  return contents.executeJavaScriptInIsolatedWorld(AGENT_WORLD, [{ code }])
}

async function askAgentHost(window: BrowserWindow, entry: BrowserEntry, host: string, signal?: AbortSignal) {
  const choice = await dialog.showMessageBox(window, {
    type: "question",
    title: nativeT("secondBrain.desktop.browser.agentNavigate.title"),
    message: nativeT("secondBrain.desktop.browser.agentNavigate.message", { host }),
    buttons: [
      nativeT("secondBrain.desktop.browser.agentNavigate.allow"),
      nativeT("secondBrain.desktop.browser.agentNavigate.deny"),
    ],
    defaultId: 1,
    cancelId: 1,
    signal,
  })
  const allowed = choice.response === 0 && !signal?.aborted
  if (allowed) entry.allowedHosts.add(host)
  return allowed
}

function broadcastAgentEvent(payload: { tool: string; scope: string; sessionID?: string }) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue
    win.webContents.send("browser-agent", payload)
  }
}

async function runTool(
  name: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<{ text?: string; image?: string }> {
  if (name === "sync_key" || name === "sync_token") {
    if (!state.threadSync) throw new Error("Thread sync is not available.")
    return state.threadSync(name)
  }
  if (name.startsWith("device_")) return runDeviceTool(name, args, signal)
  if (name === "computer_indicator") return indicate(args, nativeTheme.shouldUseDarkColors)
  if (name === "computer_watch") return watch(signal)
  if (name === "render_svg") return renderSvg(String(args.svg ?? ""))
  const scope = browserScopeKey(typeof args.directory === "string" ? args.directory : undefined)
  const sessionID = typeof args.sessionID === "string" ? args.sessionID : undefined
  const entry = getOrCreateEntry(scope)
  const window =
    entry.window ?? state.activeWindow ?? BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
  if (!window) throw new Error("Open Tenon Workbench to use its browser.")
  const view = attach(entry, window)
  const contents = view.webContents
  entry.agentUsed = Date.now()
  await entry.restoring
  broadcastAgentEvent({ tool: name, scope, ...(sessionID ? { sessionID } : {}) })
  if (name === "browser_navigate") {
    const url = normalizeURL(String(args.url ?? ""))
    if (!url) throw new Error("browser_navigate needs an http(s) URL.")
    const parsed = new URL(url)
    if (!isLocal(parsed) && !(await askAgentHost(window, entry, parsed.host, signal)))
      throw new Error(`The user didn't allow opening ${parsed.host}.`)
    await contents.loadURL(url).catch(() => undefined)
    sendState(entry, window)
    return { text: JSON.stringify({ url: contents.getURL(), title: contents.getTitle() }) }
  }
  if (!contents.getURL()) throw new Error("No page is open. Call browser_navigate first.")
  if (name === "browser_snapshot") return { text: JSON.stringify(await inAgentWorld(contents, SNAPSHOT), null, 1) }
  if (name === "browser_click" || name === "browser_type") {
    const selector = JSON.stringify(String(args.selector ?? ""))
    const text = JSON.stringify(String(args.text ?? ""))
    const found = await inAgentWorld(
      contents,
      `(() => {
      const el = document.querySelector(${selector})
      if (!el) return false
      el.scrollIntoView({ block: "center" })
      if (${name === "browser_click"}) { el.click(); return true }
      el.focus()
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")?.set
      setter ? setter.call(el, ${text}) : (el.value = ${text})
      el.dispatchEvent(new Event("input", { bubbles: true }))
      el.dispatchEvent(new Event("change", { bubbles: true }))
      return true
    })()`,
    )
    if (!found) throw new Error(`No element matches ${String(args.selector)}.`)
    if (name === "browser_type" && args.submit === true) {
      contents.sendInputEvent({ type: "keyDown", keyCode: "Enter" })
      contents.sendInputEvent({ type: "keyUp", keyCode: "Enter" })
    }
    return { text: "Done." }
  }
  if (name === "browser_screenshot") {
    const image = await contents.capturePage()
    if (image.isEmpty()) throw new Error("The browser is hidden. Ask the user to open the Browser tab.")
    return { image: image.toPNG().toString("base64") }
  }
  if (name === "browser_console")
    return { text: entry.log.map((item) => `[${item.level}] ${item.text}`).join("\n") || "No messages." }
  throw new Error(`Unknown tool: ${name}`)
}

export function startBrowserBridge() {
  const token = randomBytes(32).toString("base64url")
  const expected = Buffer.from(`Bearer ${token}`)
  return new Promise<{ url: string; token: string }>((resolve, reject) => {
    const server = createServer((request, response) => {
      const answer = (status: number, body: unknown) => {
        response.writeHead(status, { "content-type": "application/json" })
        response.end(JSON.stringify(body))
      }
      const given = Buffer.from(request.headers.authorization ?? "")
      if (
        request.method !== "POST" ||
        request.headers.origin ||
        given.length !== expected.length ||
        !timingSafeEqual(given, expected)
      )
        return answer(403, { error: "Forbidden" })
      const abandoned = new AbortController()
      response.once("close", () => {
        if (!response.writableFinished) abandoned.abort()
      })
      void readJSON(request)
        .then((args) => {
          const name = (request.url ?? "").replace(/^\//, "")
          if (!name.startsWith("browser_")) return runTool(name, args, abandoned.signal)
          const entry = getOrCreateEntry(typeof args.directory === "string" ? args.directory : undefined)
          entry.agentCalls++
          return runTool(name, args, abandoned.signal).finally(() =>
            setTimeout(() => {
              entry.agentCalls = Math.max(0, entry.agentCalls - 1)
            }, AGENT_SETTLE_MS),
          )
        })
        .then(
          (result) =>
            answer(
              200,
              result.image ? { image: result.image, mimeType: "image/png", text: result.text } : { text: result.text },
            ),
          (cause: unknown) => answer(200, { error: cause instanceof Error ? cause.message : String(cause) }),
        )
    })
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      if (!address || typeof address === "string") return reject(new Error("The browser bridge has no port."))
      server.unref()
      blockBrowserOrigin(`http://127.0.0.1:${address.port}`)
      resolve({ url: `http://127.0.0.1:${address.port}`, token })
    })
  })
}

export function blockBrowserOrigin(origin: string) {
  state.blocked.add(origin)
}

function readJSON(request: IncomingMessage) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    let body = ""
    request.on("data", (chunk: Buffer) => {
      body += chunk.toString()
      if (body.length > 400_000) request.destroy()
    })
    request.on("end", () => {
      try {
        const value: unknown = JSON.parse(body || "{}")
        resolve(value && typeof value === "object" ? (value as Record<string, unknown>) : {})
      } catch (cause) {
        reject(cause)
      }
    })
    request.on("error", reject)
  })
}

async function approveInstall(args: Record<string, unknown>, signal: AbortSignal) {
  const folder = typeof args.directory === "string" ? args.directory : undefined
  const requested = String(args.path ?? "")
  if (!requested) throw new Error("device_install needs the path of an app build.")
  if (!folder && !isAbsolute(requested)) throw new Error("device_install needs an absolute path.")
  const file = await realpath(resolve(folder ?? "", requested)).catch(() => {
    throw new Error(`No app build exists at ${requested}.`)
  })
  if (folder && isInsideFolder(await realpath(folder).catch(() => folder), file)) return file
  const window = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
  if (!window) throw new Error("Open Tenon Workbench to approve this install.")
  const choice = await dialog.showMessageBox(window, {
    type: "question",
    title: nativeT("secondBrain.desktop.device.install.title"),
    message: nativeT("secondBrain.desktop.device.install.message", { path: file }),
    buttons: [nativeT("secondBrain.desktop.device.install.allow"), nativeT("secondBrain.desktop.device.install.deny")],
    defaultId: 1,
    cancelId: 1,
    signal,
  })
  if (choice.response !== 0 || signal.aborted) throw new Error("The user didn't allow this install.")
  return file
}

async function runDeviceTool(
  name: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<{ text?: string; image?: string }> {
  const status = await deviceStatus()
  if (name === "device_list") return { text: JSON.stringify(status, null, 1) }
  const running = [
    ...status.android.devices.filter((device) => device.state === "device"),
    ...status.ios.devices.filter((device) => device.state === "Booted"),
  ]
  const target = running.find((device) => device.id === args.device) ?? running[0]
  if (!target) throw new Error("No device is running. Start one from the Device tab, or call device_list.")
  const notify = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
  notify?.webContents.send("device-agent", { tool: name, platform: target.platform, id: target.id })
  const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0)
  if (name === "device_screenshot")
    return { image: (await deviceScreenshot(target.platform, target.id)).toString("base64") }
  if (name === "device_logs") return { text: await deviceLogs(target.platform, target.id, num(args.lines) || 200) }
  if (name === "device_tap")
    await deviceInput(target.platform, target.id, { kind: "tap", x: num(args.x), y: num(args.y) })
  else if (name === "device_swipe")
    await deviceInput(target.platform, target.id, {
      kind: "swipe",
      x: num(args.x),
      y: num(args.y),
      toX: num(args.to_x),
      toY: num(args.to_y),
    })
  else if (name === "device_type")
    await deviceInput(target.platform, target.id, { kind: "text", text: String(args.text ?? "") })
  else if (name === "device_key")
    await deviceInput(target.platform, target.id, {
      kind: "key",
      key: args.key === "back" || args.key === "enter" ? args.key : "home",
    })
  else if (name === "device_install") await installApp(target.platform, target.id, await approveInstall(args, signal))
  else if (name === "device_launch") await launchApp(target.platform, target.id, String(args.app ?? ""))
  else throw new Error(`Unknown tool: ${name}`)
  return { text: `Done on ${target.name}.` }
}
