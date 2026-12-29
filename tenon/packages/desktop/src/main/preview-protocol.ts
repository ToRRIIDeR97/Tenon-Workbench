import { PREVIEW_SHELL_CSP, PREVIEW_SHELL_DOCUMENT, PREVIEW_SHELL_URL } from "@tenon/app/preview-shell"
import { protocol } from "electron"

export const previewScheme = {
  scheme: new URL(PREVIEW_SHELL_URL).protocol.slice(0, -1),
  privileges: { standard: true, secure: true },
}

export function registerPreviewProtocol() {
  if (protocol.isProtocolHandled(previewScheme.scheme)) return
  protocol.handle(previewScheme.scheme, (request) => {
    if (request.url !== PREVIEW_SHELL_URL) return new Response("Not found", { status: 404 })
    return new Response(PREVIEW_SHELL_DOCUMENT, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": PREVIEW_SHELL_CSP,
        "x-content-type-options": "nosniff",
      },
    })
  })
}
