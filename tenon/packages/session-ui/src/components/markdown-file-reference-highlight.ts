import { bundledLanguagesInfo } from "shiki/langs"
import type { MarkdownToken } from "./markdown-worker-protocol"

const LANGUAGE_IDS = new Map<string, string>(
  bundledLanguagesInfo.flatMap((info) =>
    [info.id, ...(info.aliases ?? [])].map((alias) => [alias.toLowerCase(), info.id] as [string, string]),
  ),
)

const SPECIAL_FILES: Record<string, string> = {
  dockerfile: "dockerfile",
  makefile: "makefile",
  gnumakefile: "makefile",
  cmakelists: "cmake",
  gemfile: "ruby",
  rakefile: "ruby",
  podfile: "ruby",
  vagrantfile: "ruby",
  justfile: "just",
  ".bashrc": "bash",
  ".zshrc": "bash",
  ".profile": "bash",
  ".env": "dotenv",
  ".gitignore": "gitignore",
  ".dockerignore": "gitignore",
  ".editorconfig": "ini",
}

const EXTENSION_ALIASES: Record<string, string> = {
  cts: "ts",
  mts: "ts",
  cjs: "js",
  mjs: "js",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hxx: "cpp",
  hh: "cpp",
  h: "c",
  yml: "yaml",
  svg: "xml",
  plist: "xml",
  xaml: "xml",
  mdx: "mdx",
  lock: "json",
}

export function languageFromPath(filePath: string): string {
  const base = filePath.split(/[\\/]/).at(-1)?.toLowerCase() ?? ""
  if (!base) return "text"
  if (SPECIAL_FILES[base]) return SPECIAL_FILES[base]
  if (base.startsWith(".env.")) return "dotenv"
  const dot = base.lastIndexOf(".")
  if (dot <= 0) return "text"
  const ext = base.slice(dot + 1)
  const aliased = EXTENSION_ALIASES[ext] ?? ext
  return LANGUAGE_IDS.get(aliased) ?? "text"
}

export function splitHighlightedLines(tokens: readonly MarkdownToken[]): MarkdownToken[][] {
  const lines: MarkdownToken[][] = [[]]
  for (const [content, style] of tokens) {
    if (!content.includes("\n")) {
      if (content) lines[lines.length - 1]!.push([content, style])
      continue
    }
    const parts = content.split("\n")
    parts.forEach((part, index) => {
      if (index > 0) lines.push([])
      if (part) lines[lines.length - 1]!.push([part, style])
    })
  }
  return lines
}
