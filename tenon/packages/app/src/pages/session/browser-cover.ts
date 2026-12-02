const DIALOGS = '[role="dialog"], [data-component="dialog-stack"] [data-expanded]'
const MODAL = '[aria-modal="true"], [data-component="dialog-stack"] [data-expanded]'

export type BrowserArea = {
  left: number
  top: number
  right: number
  bottom: number
  width?: number
  height?: number
}

function overlaps(a: BrowserArea, b: BrowserArea) {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
}

export function browserCovered(root: ParentNode, area?: BrowserArea) {
  const sized = !!area && (area.width ?? area.right - area.left) > 0 && (area.height ?? area.bottom - area.top) > 0
  return [...root.querySelectorAll(DIALOGS)].some((dialog) => {
    if (dialog.closest("[inert]")) return false
    if (!sized || dialog.matches(MODAL)) return true
    const rect = dialog.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return false
    return overlaps(rect, area)
  })
}

export function watchBrowserCover(root: Document, changed: () => void) {
  const observer = new MutationObserver(changed)
  observer.observe(root.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["inert", "data-expanded"],
  })
  return () => observer.disconnect()
}
