import { DESIGN_CSP, DESIGN_SANDBOX } from "./design-fence"

export const PREVIEW_SHELL_URL = "tenon-preview://frame/"

export const PREVIEW_SHELL_CSP = `${DESIGN_CSP}; sandbox ${DESIGN_SANDBOX}`

const READY = "tenon-preview-ready"
const DOCUMENT = "tenon-preview-document"
const WRITTEN = "tenon-preview-written"

export const PREVIEW_SHELL_DOCUMENT =
  "<!doctype html><script>addEventListener('message',function receive(event){" +
  `if(event.source!==parent||!event.data||event.data.type!=='${DOCUMENT}')return;` +
  "removeEventListener('message',receive);document.open();document.write(event.data.html);document.close();" +
  `parent.postMessage({type:'${WRITTEN}'},'*')});parent.postMessage({type:'${READY}'},'*')</script>`

const pending = new WeakMap<HTMLIFrameElement, { html: string; onLoad?: () => void }>()
const listening = new WeakSet<Window>()

export function isPreviewMessage(data: unknown) {
  return messageType(data) === READY || messageType(data) === WRITTEN
}

export function writePreview(frame: HTMLIFrameElement, html: string, onLoad?: () => void) {
  const shell = frame.ownerDocument.documentElement.dataset.previewShell
  if (!shell) {
    frame.onload = onLoad ?? null
    frame.srcdoc = html
    return
  }
  listen(frame.ownerDocument)
  pending.set(frame, { html, onLoad })
  frame.setAttribute("src", shell)
}

function listen(owner: Document) {
  const view = owner.defaultView
  if (!view || listening.has(view)) return
  listening.add(view)
  view.addEventListener("message", (event) => {
    const type = messageType(event.data)
    if (type !== READY && type !== WRITTEN) return
    const frame = Array.from(owner.querySelectorAll("iframe")).find((item) => item.contentWindow === event.source)
    const entry = frame && pending.get(frame)
    if (!frame || !entry) return
    if (type === READY) return frame.contentWindow?.postMessage({ type: DOCUMENT, html: entry.html }, "*")
    entry.onLoad?.()
  })
}

function messageType(data: unknown) {
  if (typeof data !== "object" || data === null || !("type" in data)) return undefined
  return data.type
}
