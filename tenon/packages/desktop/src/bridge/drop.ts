import { ipcRenderer } from "./ipc"

export const droppedPaths = new Map<string, string>()

const remember = (_: unknown, payload?: unknown) => {
  const paths = (payload as { paths?: unknown } | undefined)?.paths
  if (!Array.isArray(paths)) return
  droppedPaths.clear()
  for (const path of paths) {
    if (typeof path !== "string") continue
    const name = path.split(/[\\/]/).pop()
    if (name) droppedPaths.set(name, path)
  }
}

export function installDropPaths() {
  if (navigator.userAgent.includes("Windows")) return
  ipcRenderer.on("tauri://drag-enter", remember)
  ipcRenderer.on("tauri://drag-drop", remember)
}
