import { PREVIEW_SHELL_URL } from "@tenon/app/preview-shell"

export const PDF_VIEWER_ORIGIN = "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai"

export function rendererContentPolicy(input: { dev: boolean; fileScheme: string }) {
  const files = `${input.fileScheme}:`
  const media = `'self' data: blob: http: https: ${files}`
  return [
    "default-src 'self'",
    `script-src 'self' 'wasm-unsafe-eval'${input.dev ? " 'unsafe-inline'" : ""}`,
    "worker-src 'self' blob:",
    "style-src 'self' 'unsafe-inline'",
    `img-src ${media}`,
    `media-src ${media} mediastream:`,
    "font-src 'self' data:",
    `connect-src 'self' http: https: ws: wss: data: blob: ${files}`,
    `frame-src 'self' data: blob: ${files} ${new URL(PREVIEW_SHELL_URL).protocol} ${PDF_VIEWER_ORIGIN}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ")
}
