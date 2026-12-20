import { Native } from "@tenon/core/native"

export * as WikiLinks from "./wiki-links"

export function normalize(value: string) {
  return Native.engine().wikiNormalize(value)
}

export function targetKey(reference: string) {
  return Native.engine().wikiTargetKey(reference)
}

export function pageKeys(page: { path: string; title: string }) {
  return new Set(Native.engine().wikiPageKeys(page.path, page.title))
}

export type Link = Native.NativeWikiLink

export function links(body: string): Link[] {
  return Native.engine().wikiLinks(body)
}

export function backlinks(body: string, radius = 60) {
  const flat = Native.engine().wikiBacklinks(body, radius)
  const found: { key: string; snippet: string }[] = []
  for (let at = 0; at + 1 < flat.length; at += 2) found.push({ key: flat[at] ?? "", snippet: flat[at + 1] ?? "" })
  return found
}

export function linksTo(body: string, keys: ReadonlySet<string>) {
  return Native.engine().wikiLinksTo(body, [...keys])
}

export function rewriteLinks(body: string, keys: ReadonlySet<string>, target: string) {
  return Native.engine().wikiRewriteLinks(body, [...keys], target) ?? { body, count: 0 }
}

export function snippet(text: string, index: number, length: number, radius = 60) {
  const start = Math.max(0, index - radius)
  const end = Math.min(text.length, index + length + radius)
  return Native.engine().wikiSnippet(text.slice(start, end), start > 0, end < text.length)
}
