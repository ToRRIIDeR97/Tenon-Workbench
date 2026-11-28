import { BrowserWindow, screen, type Display } from "electron"
import { nativeT } from "./native-translations"
import { glowPage, indicatorPage, notifyAnswer, notifyStop, parseChoice, pillScript } from "./computer-indicator-page"

export { watch } from "./computer-indicator-page"

const QUIET_MS = 5_000
const MORPH_MS = 450
const MARGIN = 20
const PILL = { width: 320, height: 44 }
const CARD = { width: 480, height: 230 }

const state = {
  window: undefined as BrowserWindow | undefined,
  ready: Promise.resolve(),
  glow: undefined as BrowserWindow | undefined,
  held: false,
  display: undefined as Display | undefined,
  timer: undefined as ReturnType<typeof setTimeout> | undefined,
  shrink: undefined as ReturnType<typeof setTimeout> | undefined,
  harness: "",
  dark: false,
  ask: undefined as { id: string; action: string } | undefined,
}

function ensure() {
  if (state.window && !state.window.isDestroyed()) return state.window
  const window = new BrowserWindow({
    ...PILL,
    frame: false,
    transparent: true,
    resizable: false,
    movable: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    focusable: false,
    show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: true },
  })
  window.setAlwaysOnTop(true, "screen-saver")
  window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  window.webContents.on("page-title-updated", (event, title) => {
    event.preventDefault()
    if (title === "stop") {
      hide()
      notifyStop()
      return
    }
    const choice = parseChoice(title)
    const ask = state.ask
    if (!choice || !ask) return
    state.ask = undefined
    fold(window)
    notifyAnswer(ask.id, choice)
  })
  window.webContents.on("will-navigate", (event) => event.preventDefault())
  state.ready = window
    .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(indicatorPage())}`)
    .catch(() => undefined)
  state.window = window
  return window
}

function ensureGlow() {
  if (state.glow && !state.glow.isDestroyed()) return state.glow
  const glow = new BrowserWindow({
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    focusable: false,
    hasShadow: false,
    show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false },
  })
  glow.setIgnoreMouseEvents(true)
  glow.setAlwaysOnTop(true, "screen-saver")
  glow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  glow.webContents.on("will-navigate", (event) => event.preventDefault())
  state.glow = glow
  state.held = true
  hold(glow, false)
  return glow
}

function hold(glow: BrowserWindow, held: boolean) {
  if (state.held === held) return
  state.held = held
  void glow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(glowPage({ hold: held }))}`)
}

function place(window: BrowserWindow, size: { width: number; height: number }) {
  const area = (state.display ?? screen.getPrimaryDisplay()).workArea
  window.setBounds({
    x: Math.round(area.x + area.width / 2 - size.width / 2),
    y: area.y + area.height - MARGIN - size.height,
    ...size,
  })
}

function render(window: BrowserWindow) {
  const ask = state.ask
  const script = pillScript({
    dark: state.dark,
    label: nativeT("secondBrain.desktop.computer.active", { harness: state.harness }),
    stop: nativeT("secondBrain.desktop.computer.stop"),
    ask: ask && {
      title: nativeT("secondBrain.desktop.computer.ask.title", { harness: state.harness }),
      action: nativeT("secondBrain.desktop.computer.ask.first", { action: ask.action }),
      note: nativeT("secondBrain.desktop.computer.ask.note"),
      deny: nativeT("secondBrain.desktop.computer.ask.deny"),
      once: nativeT("secondBrain.desktop.computer.ask.once"),
      thread: nativeT("secondBrain.desktop.computer.ask.thread"),
    },
  })
  void state.ready.then(() => window.webContents.executeJavaScript(script)).catch(() => undefined)
}

function fold(window: BrowserWindow) {
  render(window)
  if (state.glow && !state.glow.isDestroyed()) hold(state.glow, false)
  clearTimeout(state.shrink)
  state.shrink = setTimeout(() => {
    if (!state.ask && !window.isDestroyed()) place(window, PILL)
  }, MORPH_MS)
}

function hide() {
  clearTimeout(state.timer)
  clearTimeout(state.shrink)
  state.ask = undefined
  if (state.window && !state.window.isDestroyed()) {
    render(state.window)
    state.window.hide()
  }
  if (state.glow && !state.glow.isDestroyed()) state.glow.hide()
}

function readAsk(value: unknown) {
  if (!value || typeof value !== "object") return undefined
  const ask = value as { id?: unknown; action?: unknown }
  if (typeof ask.id !== "string" || typeof ask.action !== "string") return undefined
  return { id: ask.id.slice(0, 120), action: ask.action.slice(0, 120) }
}

export function indicate(args: Record<string, unknown>, dark: boolean) {
  clearTimeout(state.timer)
  if (args.active !== true) {
    hide()
    return { text: "{}" }
  }
  const ask = readAsk(args.ask)
  const window = ensure()
  const glow = ensureGlow()
  if (!window.isVisible()) {
    state.display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
    glow.setBounds(state.display.bounds)
    place(window, ask ? CARD : PILL)
  }
  if (typeof args.harness === "string" && args.harness) state.harness = args.harness.slice(0, 40)
  if (!state.harness) state.harness = "Tenon"
  state.dark = dark
  if (ask) {
    state.ask = ask
    clearTimeout(state.shrink)
    place(window, CARD)
    hold(glow, true)
    render(window)
  }
  if (!ask && state.ask) {
    state.ask = undefined
    fold(window)
  }
  if (!ask) render(window)
  glow.showInactive()
  window.showInactive()
  if (args.idle === true && !ask) state.timer = setTimeout(hide, QUIET_MS)
  return { text: "{}" }
}
