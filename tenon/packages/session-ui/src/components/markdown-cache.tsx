import { checksum } from "@tenon/core/util/encode"
import DOMPurify from "dompurify"
import { restrictStyle, stripRemoteMedia } from "./markdown-media"
import { parseMarkdown } from "./markdown-worker"

export { warmMarkdownWorker } from "./markdown-worker"

export type MarkdownCacheEntry = {
  raw: string
  hash: string
  html: string
}

export const MARKDOWN_CACHE_ENTRIES = 300
export const MARKDOWN_CACHE_BYTES = 24 * 1024 * 1024
const cache = new Map<string, MarkdownCacheEntry>()
let bytes = 0

const sizeOf = (entry: MarkdownCacheEntry) => (entry.raw.length + entry.html.length) * 2

function forget(key: string) {
  const entry = cache.get(key)
  if (!entry) return
  bytes -= sizeOf(entry)
  cache.delete(key)
}
const config = {
  USE_PROFILES: { html: true, mathMl: true },
  SANITIZE_NAMED_PROPS: true,
  FORBID_TAGS: ["style", "form", "input", "button", "textarea", "select", "option", "fieldset"],
  FORBID_CONTENTS: ["style", "script"],
  ADD_TAGS: ["svg", "path"],
  ADD_ATTR: ["d", "viewBox", "preserveAspectRatio", "xmlns", "target"],
  ALLOWED_URI_REGEXP:
    /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|matrix|file):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i,
}

if (typeof window !== "undefined" && DOMPurify.isSupported) {
  DOMPurify.addHook("afterSanitizeAttributes", (node: Element) => {
    stripRemoteMedia(node)
    restrictStyle(node)
    if (!(node instanceof HTMLAnchorElement)) return
    if (node.target !== "_blank") return

    const rel = node.getAttribute("rel") ?? ""
    const set = new Set(rel.split(/\s+/).filter(Boolean))
    set.add("noopener")
    set.add("noreferrer")
    node.setAttribute("rel", Array.from(set).join(" "))
  })
}

export function sanitizeMarkdown(html: string) {
  if (!DOMPurify.isSupported) return ""
  return DOMPurify.sanitize(html, config)
}

export function getCachedMarkdown(key: string) {
  return cache.get(key)
}

export function touchCachedMarkdown(key: string, value: MarkdownCacheEntry) {
  forget(key)
  const size = sizeOf(value)
  if (size > MARKDOWN_CACHE_BYTES) return
  cache.set(key, value)
  bytes += size

  for (const oldest of cache.keys()) {
    if (cache.size <= MARKDOWN_CACHE_ENTRIES && bytes <= MARKDOWN_CACHE_BYTES) return
    forget(oldest)
  }
}

export async function preloadMarkdown(text: string, cacheKey: string) {
  const key = `${cacheKey}:0:full`
  const cached = getCachedMarkdown(key)
  if (cached?.raw === text) {
    touchCachedMarkdown(key, cached)
    return
  }
  const hash = checksum(text)
  if (!hash) return
  touchCachedMarkdown(key, {
    raw: text,
    hash,
    html: sanitizeMarkdown(await parseMarkdown(text)),
  })
}
