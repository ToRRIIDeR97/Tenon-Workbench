import { app, globalShortcut, screen, type BrowserWindow } from "electron"
import type { ReachCard } from "@tenon/app"
import { destroyWhenHidden } from "./idle-window"
import { write as writeLog } from "./logging"
import { createMainWindow, createWidgetWindow, getLastFocusedWindow, mainWindows, resizeWidgetWindow } from "./windows"

export const WIDGET_SHORTCUTS = ["CommandOrControl+Alt+Space", "CommandOrControl+Alt+W"]

let widget: BrowserWindow | undefined

function current() {
  if (widget && !widget.isDestroyed()) return widget
  const created = createWidgetWindow()
  widget = created
  created.on("closed", () => {
    if (widget === created) widget = undefined
  })
  destroyWhenHidden(created)
  return created
}

export function showWidget() {
  const win = current()
  if (win.webContents.isLoading()) {
    win.once("ready-to-show", () => win.show())
    return
  }
  win.show()
}

export function hideWidget() {
  if (widget && !widget.isDestroyed()) widget.hide()
}

let card: { value: ReachCard; home?: [number, number] } | undefined
let answer: (() => boolean) | undefined

const CARD_MARGIN = 4

export function setAnswerHandler(handler: () => boolean) {
  answer = handler
}

const placeCard = (win: BrowserWindow) => {
  if (!card?.home) return
  const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea
  const [width = 0, height = 0] = win.getSize()
  win.setPosition(area.x + area.width - width - CARD_MARGIN, area.y + area.height - height - CARD_MARGIN)
}

export function showCard(value: ReachCard) {
  const win = current()
  const first = !card
  const [x = 0, y = 0] = win.getPosition()
  card = { value, home: first ? (win.isVisible() ? undefined : [x, y]) : card?.home }
  const show = () => {
    if (!card || win.isDestroyed()) return
    win.webContents.send("reach-card", card.value)
    if (!first && win.isVisible()) return
    placeCard(win)
    win.setAlwaysOnTop(true, "floating")
    win.showInactive()
  }
  if (win.webContents.isLoading()) win.webContents.once("did-finish-load", () => setTimeout(show, 500))
  else show()
}

export function hideCard() {
  const shown = card
  card = undefined
  if (!shown || !widget || widget.isDestroyed()) return
  widget.webContents.send("reach-card", null)
  widget.setAlwaysOnTop(false)
  if (!shown.home) return
  widget.hide()
  widget.setPosition(...shown.home)
}

export const currentCard = () => card?.value ?? null

export function toggleWidget() {
  if (answer?.()) return
  hideCard()
  if (widget && !widget.isDestroyed() && widget.isVisible()) return hideWidget()
  showWidget()
}

export function resizeWidget(height: number) {
  if (widget && !widget.isDestroyed()) resizeWidgetWindow(widget, height)
  if (widget && !widget.isDestroyed()) placeCard(widget)
}

export function openInApp(path: string) {
  if (!path.startsWith("/") || path.startsWith("//")) return
  const focused = getLastFocusedWindow()
  const target = focused && mainWindows().includes(focused) ? focused : (mainWindows()[0] ?? createMainWindow())
  const send = () => target.webContents.send("navigate", path)
  if (target.isMinimized()) target.restore()
  target.show()
  target.focus()
  if (target.webContents.isLoading()) target.webContents.once("did-finish-load", send)
  else send()
}

export function registerWidgetShortcut() {
  const accelerator = WIDGET_SHORTCUTS.find((candidate) => globalShortcut.register(candidate, toggleWidget))
  if (!accelerator) {
    writeLog("widget", "global shortcut unavailable", { tried: WIDGET_SHORTCUTS }, "warn")
    return
  }
  writeLog("widget", "global shortcut registered", { accelerator })
  app.once("will-quit", () => globalShortcut.unregister(accelerator))
}
