import type { BrowserWindow } from "electron"

export const HIDDEN_WINDOW_MS = 60_000

export function destroyWhenHidden(window: BrowserWindow, delay = HIDDEN_WINDOW_MS) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const cancel = () => clearTimeout(timer)
  const schedule = () => {
    cancel()
    timer = setTimeout(() => void destroy(), delay)
    timer.unref?.()
  }
  const destroy = async () => {
    if (window.isDestroyed() || window.isVisible()) return
    const unsaved = await window.webContents.executeJavaScript(UNSENT_TEXT).catch(() => false)
    if (window.isDestroyed() || window.isVisible()) return
    if (unsaved) return schedule()
    window.close()
  }
  window.on("hide", schedule)
  window.on("show", cancel)
  window.on("closed", cancel)
}

const UNSENT_TEXT = `[...document.querySelectorAll("textarea,input,[contenteditable=true]")].some((el) =>
  !["checkbox", "radio", "button", "submit", "hidden"].includes(el.type) && (el.value ?? el.textContent ?? "").trim() !== "")`
