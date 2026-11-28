export const NEW_FOLDER_CHECK_MS = 60_000

export function newFolderPrompts(workspace: string, pending: ReadonlyArray<string>, offered: Set<string>) {
  const prefix = `${workspace}\n`
  const current = new Set(pending.map((folder) => prefix + folder))
  for (const key of offered) if (key.startsWith(prefix) && !current.has(key)) offered.delete(key)
  const fresh = pending.filter((folder) => !offered.has(prefix + folder))
  for (const folder of fresh) offered.add(prefix + folder)
  return fresh
}

export function folderName(folder: string) {
  return (
    folder
      .split(/[\\/]+/)
      .filter(Boolean)
      .at(-1) ?? folder
  )
}
