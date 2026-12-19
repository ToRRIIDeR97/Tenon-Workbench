import { ipcRenderer } from "./ipc"

type Overlay = { enabled?: boolean; symbolColor: string; height: number }

const interactive =
  'button, a, input, textarea, select, [role="button"], [role="menuitem"], [contenteditable], [class*="[app-region:no-drag]"]'

const dragTarget = (target: EventTarget | null) => {
  if (!(target instanceof Element)) return false
  if (target.closest(interactive)) return false
  if (target.closest('[class*="[app-region:drag]"]')) return true
  const region = target.closest("[data-tauri-drag-region]")
  if (!region || region === target) return false
  return Boolean(region.closest("#root:not([aria-hidden])"))
}

const installDragRegions = () => {
  window.addEventListener("mousedown", (event) => {
    if (event.button !== 0 || !dragTarget(event.target)) return
    if (event.detail === 2) {
      ipcRenderer.send("window-control", "toggle-maximize")
      return
    }
    ipcRenderer.send("window-control", "drag")
  })
}

const glyphs = { minimize: "\uE921", maximize: "\uE922", restore: "\uE923", close: "\uE8BB" }

const installCaptionButtons = () => {
  const host = document.createElement("div")
  host.setAttribute("data-tenon-caption", "")
  const shadow = host.attachShadow({ mode: "closed" })
  const style = document.createElement("style")
  style.textContent = `
    :host { position: fixed; top: 0; right: 0; z-index: 2147483647; display: flex; }
    button { all: unset; display: flex; align-items: center; justify-content: center; height: 100%;
      font-family: "Segoe Fluent Icons", "Segoe MDL2 Assets"; font-size: 10px; color: var(--symbol); }
    button:hover { background: rgba(128, 128, 128, 0.2); }
    button.close:hover { background: #c42b1c; color: #fff; }
  `
  const make = (name: string, action: string) => {
    const button = document.createElement("button")
    button.className = name
    button.tabIndex = -1
    button.setAttribute("aria-hidden", "true")
    button.addEventListener("click", () => ipcRenderer.send("window-control", action))
    shadow.append(button)
    return button
  }
  shadow.append(style)
  const minimize = make("minimize", "minimize")
  const maximize = make("maximize", "toggle-maximize")
  const close = make("close", "close")
  minimize.textContent = glyphs.minimize
  close.textContent = glyphs.close
  let overlay: Overlay = { symbolColor: "black", height: 40 }
  let zoom = 1
  let fullscreen = false
  const layout = () => {
    const width = 138 / Math.max(zoom, 1)
    host.style.width = `${width}px`
    host.style.height = `${overlay.height / zoom}px`
    host.style.display = fullscreen ? "none" : "flex"
    host.style.setProperty("--symbol", overlay.symbolColor)
    for (const button of [minimize, maximize, close]) button.style.width = `${width / 3}px`
  }
  const refreshMaximized = () =>
    void ipcRenderer.invoke<boolean>("get-window-maximized").then((maximized) => {
      maximize.textContent = maximized ? glyphs.restore : glyphs.maximize
    })
  ipcRenderer.on("tenon-titlebar-overlay", (_, value) => {
    overlay = { ...overlay, ...(value as Overlay) }
    layout()
  })
  ipcRenderer.on("zoom-factor-changed", (_, value) => {
    zoom = typeof value === "number" && value > 0 ? value : 1
    layout()
  })
  ipcRenderer.on("window-fullscreen-changed", (_, value) => {
    fullscreen = value === true
    layout()
  })
  window.addEventListener("resize", refreshMaximized)
  void ipcRenderer.invoke<Overlay>("get-titlebar-overlay").then((value) => {
    overlay = value
    layout()
  })
  void ipcRenderer.invoke<number>("get-zoom-factor").then((value) => {
    zoom = value
    layout()
  })
  refreshMaximized()
  layout()
  document.documentElement.append(host)
}

export function installWindowChrome() {
  const start = () => {
    const widget = new URLSearchParams(location.search).get("surface") === "widget"
    if (widget || !navigator.userAgent.includes("Linux")) installDragRegions()
    if (navigator.userAgent.includes("Windows") && !widget) installCaptionButtons()
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true })
  else start()
}
