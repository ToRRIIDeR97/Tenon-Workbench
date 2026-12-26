import { dialog, type MessageBoxOptions } from "electron"
import { nativeT } from "./native-translations"
import { getLastFocusedWindow } from "./windows"

const dialogs = {
  ask: () => ({
    type: "question",
    message: nativeT("desktop.olderVersion.ask.message"),
    detail: nativeT("desktop.olderVersion.ask.detail"),
    buttons: [nativeT("desktop.olderVersion.ask.confirm"), nativeT("desktop.olderVersion.ask.cancel")],
    defaultId: 0,
    cancelId: 1,
  }),
  done: () => ({
    type: "info",
    message: nativeT("desktop.olderVersion.done.message"),
    detail: nativeT("desktop.olderVersion.done.detail"),
    buttons: [nativeT("desktop.olderVersion.done.quit")],
  }),
  failed: () => ({
    type: "error",
    message: nativeT("desktop.olderVersion.failed.message"),
    detail: nativeT("desktop.olderVersion.failed.detail"),
    buttons: [nativeT("desktop.olderVersion.failed.restart")],
  }),
} satisfies Record<string, () => MessageBoxOptions>

export async function showOlderVersionDialog(kind: keyof typeof dialogs) {
  const options = dialogs[kind]()
  const win = getLastFocusedWindow()
  const result = await (win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options))
  return result.response === 0
}
