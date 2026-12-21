export * as Patch from "./patch"

import { Native } from "./native"

export type Hunk =
  | { readonly type: "add"; readonly path: string; readonly contents: string }
  | { readonly type: "delete"; readonly path: string }
  | {
      readonly type: "update"
      readonly path: string
      readonly movePath?: string
      readonly chunks: ReadonlyArray<UpdateFileChunk>
    }

export interface UpdateFileChunk {
  readonly oldLines: ReadonlyArray<string>
  readonly newLines: ReadonlyArray<string>
  readonly changeContext?: string
  readonly endOfFile?: boolean
}

export interface FileUpdate {
  readonly content: string
  readonly bom: boolean
}

export function parse(patchText: string): ReadonlyArray<Hunk> {
  return JSON.parse(Native.engine().patchParse(patchText, true))
}

export function derive(path: string, chunks: ReadonlyArray<UpdateFileChunk>, original: string): FileUpdate {
  const update = Native.engine().patchDerive(path, JSON.stringify(chunks), original, true)
  return { content: update.content, bom: update.bom }
}

export function joinBom(text: string, bom: boolean) {
  const stripped = text.startsWith("\uFEFF") ? text.slice(1) : text
  return bom ? `\uFEFF${stripped}` : stripped
}
