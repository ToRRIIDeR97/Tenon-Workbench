import {
  bootDevice,
  deviceInput,
  deviceScreenshot,
  deviceStatus,
  type DeviceInput,
  type DevicePlatform,
} from "./device"
import { browserHistory, captureBrowser, navigateBrowser, pickElement, showBrowser } from "./browser"
import { fileViewerURL } from "./file-viewer"
import { execFile } from "node:child_process"
import { realpath, stat } from "node:fs/promises"
import { basename, isAbsolute, join } from "node:path"
import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeImage, shell } from "electron"
import type { IpcMainEvent, IpcMainInvokeEvent } from "electron"
import type { DesktopMenuAction } from "@tenon/app/desktop-menu"
import type { GoogleCalendarPlatform, RemoteAccessPlatform, ThreadSyncPlatform } from "@tenon/app"
import { parseDesktopNativeBundle, type DesktopNativeBundle } from "@tenon/app/i18n/desktop-native"

import type { FatalRendererError, ServerReadyData, StartupMilestone, TitlebarTheme } from "../preload/types"
import { resolveAppPath } from "./apps"
import { readClipboardImage } from "./clipboard-image"
import { runDesktopMenuAction } from "./desktop-menu-actions"
import { setForceFocus } from "./debug"
import { createPickedFileAuthorizations, planAttachments } from "./attachment-picker"
import { getStore, rendererStore, removeStoreFileIfEmpty } from "./store"
import { readLanguage } from "./initial-state"
import { VAULT_FOLDER_KEY } from "./store-keys"
import { insideCodeFolder, moveVault, vaultFolder } from "./vault-folder"
import { assertStoreKey, assertStoreName } from "./store-name"
import {
  getPinchZoomEnabled,
  getWindowID,
  openExternalURL,
  openLocalFileURL,
  confirmQuit,
  setPinchZoomEnabled,
  setTitlebar,
  setWindowUnsaved,
  updateTitlebar,
} from "./windows"
import type { UpdaterController } from "./updater-controller"
import { createUpdaterSubscriptions } from "./updater-subscriptions"
import { isOpenWithApp, isUncPath, localFileAction, openWithLaunch } from "./local-file-policy"
import { createDesktopDraftStore, requireDraftBlob, requireDraftKey, requireDraftValue } from "./draft-store"
import { write as writeLog } from "./logging"
import { saveSessionExport } from "./session-export"
import { nativeT } from "./native-translations"
import type { DictationService } from "./dictation-service"
import type { SpeechService } from "./speech-service"
import type { ReachService } from "./reach"
import type { WakeService } from "./wake-service"
import { currentCard } from "./widget"
import type { MailService } from "./mail/service"
import type { HarnessSyncService } from "./harness-sync/service"

const LONGEST_FEED = 20 * 16_000

const assertTrustedSender = (event: IpcMainInvokeEvent | IpcMainEvent) => {
  const win = BrowserWindow.fromWebContents(event.sender)
  if (!win || win.isDestroyed() || win.webContents !== event.sender || event.senderFrame !== event.sender.mainFrame) {
    throw new Error("Untrusted IPC sender")
  }
}

export const trustedHandle = <A extends unknown[]>(
  channel: string,
  listener: (event: IpcMainInvokeEvent, ...args: A) => unknown,
) => {
  ipcMain.handle(channel, (event, ...args: A) => {
    assertTrustedSender(event)
    return listener(event, ...args)
  })
}

const trustedOn = <A extends unknown[]>(channel: string, listener: (event: IpcMainEvent, ...args: A) => unknown) => {
  ipcMain.on(channel, (event, ...args: A) => {
    assertTrustedSender(event)
    listener(event, ...args)
  })
}

const showOpenDialog = (event: IpcMainInvokeEvent, options: Electron.OpenDialogOptions) => {
  const owner = BrowserWindow.fromWebContents(event.sender)
  return owner ? dialog.showOpenDialog(owner, options) : dialog.showOpenDialog(options)
}

const showSaveDialog = (event: IpcMainInvokeEvent, options: Electron.SaveDialogOptions) => {
  const owner = BrowserWindow.fromWebContents(event.sender)
  return owner ? dialog.showSaveDialog(owner, options) : dialog.showSaveDialog(options)
}

const pickerFilters = (ext?: string[]) => {
  if (!ext || ext.length === 0) return undefined
  return [{ name: nativeT("desktop.dialog.files"), extensions: ext }]
}

const pickedFiles = createPickedFileAuthorizations()

type Deps = {
  killSidecar: () => Promise<void> | void
  relaunch: () => void
  prepareOlderVersion: () => void
  awaitInitialization: () => Promise<ServerReadyData>
  consumeInitialDeepLinks: (sender: Electron.WebContents) => Promise<string[]> | string[]
  getDefaultServerUrl: () => Promise<string | null> | string | null
  setDefaultServerUrl: (url: string | null) => Promise<void> | void
  isFirstLaunchOnboardingPending: () => Promise<boolean> | boolean
  finishFirstLaunchOnboarding: (createDefaultProject: boolean) => Promise<string | null> | string | null
  isOldLayoutEligible: () => Promise<boolean> | boolean
  getDisplayBackend: () => Promise<string | null>
  setDisplayBackend: (backend: string | null) => Promise<void> | void
  checkAppExists: (appName: string) => Promise<boolean> | boolean
  resolveAppPath: (appName: string) => Promise<string | null>
  updater: UpdaterController
  googleCalendar: GoogleCalendarPlatform
  showUpdater: () => Promise<void> | void
  setBackgroundColor: (color: string) => void
  widget: {
    toggle: () => void
    hide: () => void
    resize: (height: number) => void
    openInApp: (path: string) => void
  }
  exportDebugLogs: () => Promise<string>
  recordFatalRendererError: (error: FatalRendererError) => Promise<void> | void
  recordStartupMilestone: (name: StartupMilestone, sinceNavigation: number) => void
  setNativeTranslations: (bundle: DesktopNativeBundle) => void
  dictation: DictationService
  speech: SpeechService
  reach: ReachService
  wake: WakeService
  mail: MailService
  harnessSync: HarnessSyncService
  threadSync: ThreadSyncPlatform
  remoteAccess: RemoteAccessPlatform
}

const settle = (work: () => Promise<unknown>) =>
  work().then(
    (value) => ({ value }),
    (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
  )

export function registerIpcHandlers(deps: Deps) {
  const speechListeners = new Set<number>()
  const dictationWindows = new Map<number, Electron.WebContents>()
  const trackDictationWindow = (sender: Electron.WebContents) => {
    if (dictationWindows.has(sender.id)) return
    dictationWindows.set(sender.id, sender)
    sender.once("destroyed", () => dictationWindows.delete(sender.id))
  }
  deps.dictation.onError((failure) =>
    dictationWindows.forEach((sender) => !sender.isDestroyed() && sender.send("dictation-error", failure)),
  )
  deps.dictation.onDevice((change) =>
    dictationWindows.forEach((sender) => !sender.isDestroyed() && sender.send("dictation-device", change)),
  )
  const drafts = createDesktopDraftStore(
    join(app.getPath("userData"), "drafts.sqlite"),
    (error) =>
      writeLog(
        "drafts",
        "draft flush failed",
        { error: error instanceof Error ? error.message : String(error) },
        "error",
      ),
    (aside) => writeLog("drafts", "damaged draft store moved aside", { aside }, "warn"),
  )
  const updaterSubscriptions = createUpdaterSubscriptions()
  const updaterSenders = new WeakSet<Electron.WebContents>()
  app.once("will-quit", updaterSubscriptions.clear)
  app.on("before-quit", () => {
    drafts.flush()
    rendererStore.flush()
  })
  app.once("will-quit", () => drafts.close())
  app.on("browser-window-created", (_event, win) => win.on("session-end", () => drafts.flush()))

  trustedHandle("kill-sidecar", () => deps.killSidecar())
  trustedHandle("await-initialization", () => deps.awaitInitialization())
  trustedHandle("consume-initial-deep-links", (event) => deps.consumeInitialDeepLinks(event.sender))
  trustedHandle("get-default-server-url", () => deps.getDefaultServerUrl())
  trustedHandle("set-default-server-url", (_event: IpcMainInvokeEvent, url: string | null) =>
    deps.setDefaultServerUrl(url),
  )
  trustedHandle("is-first-launch-onboarding-pending", () => deps.isFirstLaunchOnboardingPending())
  trustedHandle("finish-first-launch-onboarding", (_event: IpcMainInvokeEvent, createDefaultProject: boolean) =>
    deps.finishFirstLaunchOnboarding(createDefaultProject),
  )
  trustedHandle("is-old-layout-eligible", () => deps.isOldLayoutEligible())
  trustedHandle("get-display-backend", () => deps.getDisplayBackend())
  trustedHandle("set-display-backend", (_event: IpcMainInvokeEvent, backend: string | null) =>
    deps.setDisplayBackend(backend),
  )
  trustedHandle("check-app-exists", (_event: IpcMainInvokeEvent, appName: string) =>
    isOpenWithApp(appName) ? deps.checkAppExists(appName) : false,
  )
  trustedHandle("resolve-app-path", (_event: IpcMainInvokeEvent, appName: string) =>
    isOpenWithApp(appName) ? deps.resolveAppPath(appName) : null,
  )
  trustedHandle("updater-subscribe", (event) => {
    const id = event.sender.id
    updaterSubscriptions.set(
      id,
      deps.updater.subscribe((state) => {
        if (event.sender.isDestroyed()) return updaterSubscriptions.delete(id)
        event.sender.send("updater-state", state)
      }),
    )
    if (!updaterSenders.has(event.sender)) {
      updaterSenders.add(event.sender)
      event.sender.once("destroyed", () => updaterSubscriptions.delete(id))
    }
  })
  trustedHandle("updater-unsubscribe", (event) => updaterSubscriptions.delete(event.sender.id))
  trustedHandle("updater-check", () => deps.updater.check())
  trustedHandle("updater-install", () => deps.updater.install())
  trustedHandle("google-calendar-status", () => deps.googleCalendar.status())
  trustedHandle("google-calendar-connect", (event, input: Parameters<GoogleCalendarPlatform["connect"]>[0]) =>
    deps.googleCalendar.connect({ ...input, windowId: event.sender.id }),
  )
  trustedHandle("google-calendar-sync", () => deps.googleCalendar.sync())
  trustedHandle("google-calendar-write", (_event, input: Parameters<GoogleCalendarPlatform["write"]>[0]) =>
    deps.googleCalendar.write(input),
  )
  trustedHandle("google-task-write", (_event, input: Parameters<GoogleCalendarPlatform["writeTask"]>[0]) =>
    deps.googleCalendar.writeTask(input),
  )
  trustedHandle("google-calendar-discard-conflict", (_event, input: { idempotencyKey?: unknown }) => {
    if (typeof input?.idempotencyKey !== "string") throw new Error("google_idempotency_invalid")
    return deps.googleCalendar.discardConflict({ idempotencyKey: input.idempotencyKey })
  })
  trustedHandle("google-calendar-disconnect", (_event, input: Parameters<GoogleCalendarPlatform["disconnect"]>[0]) =>
    deps.googleCalendar.disconnect(typeof input?.accountId === "string" ? { accountId: input.accountId } : undefined),
  )
  trustedHandle("thread-sync-status", () => deps.threadSync.status())
  trustedHandle("thread-sync-set-client", (_event, input: { clientId?: unknown; clientSecret?: unknown }) =>
    deps.threadSync.setClient({
      clientId: typeof input?.clientId === "string" ? input.clientId : "",
      clientSecret: typeof input?.clientSecret === "string" ? input.clientSecret : "",
    }),
  )
  trustedHandle("thread-sync-sign-in", () => deps.threadSync.signIn())
  trustedHandle("thread-sync-cancel-sign-in", () => deps.threadSync.cancelSignIn())
  trustedHandle("thread-sync-sign-out", () => deps.threadSync.signOut())
  trustedHandle("thread-sync-create-key", () => deps.threadSync.createKey())
  trustedHandle("thread-sync-enter-phrase", (_event, phrase: unknown) =>
    deps.threadSync.enterPhrase(typeof phrase === "string" ? phrase : ""),
  )
  trustedHandle("thread-sync-forget-key", () => deps.threadSync.forgetKey())
  trustedHandle("remote-access-status", () => deps.remoteAccess.status())
  trustedHandle(
    "remote-access-configure",
    (_event, input: { enabled?: unknown; address?: unknown; port?: unknown; acknowledged?: unknown }) =>
      deps.remoteAccess.configure({
        enabled: input?.enabled === true,
        address: typeof input?.address === "string" ? input.address : "",
        port: typeof input?.port === "number" ? input.port : Number.NaN,
        ...(typeof input?.acknowledged === "string" ? { acknowledged: input.acknowledged } : {}),
      }),
  )
  trustedHandle(
    "dictation-start",
    (event, options: { language?: unknown; duck?: unknown; mine?: unknown; fed?: unknown } | undefined) => {
      trackDictationWindow(event.sender)
      return deps.dictation.start(
        (rms, other) => !event.sender.isDestroyed() && event.sender.send("dictation-level", rms, other),
        () => !event.sender.isDestroyed() && event.sender.send("dictation-limit"),
        (text) => !event.sender.isDestroyed() && event.sender.send("dictation-partial", text),
        {
          language: typeof options?.language === "string" ? options.language : undefined,
          duck: options?.duck === true,
          mine: options?.mine === true,
          fed: options?.fed === true,
        },
        (values) => !event.sender.isDestroyed() && event.sender.send("dictation-bands", values),
      )
    },
  )
  trustedHandle("dictation-devices", (event) => {
    trackDictationWindow(event.sender)
    return deps.dictation.devices()
  })
  trustedHandle("dictation-set-device", (_event, device: unknown) => deps.dictation.setDevice(device))
  trustedHandle("dictation-test", (event) => {
    trackDictationWindow(event.sender)
    return deps.dictation.test(
      (rms, other) => !event.sender.isDestroyed() && event.sender.send("dictation-level", rms, other),
      (values) => !event.sender.isDestroyed() && event.sender.send("dictation-bands", values),
    )
  })
  trustedHandle("dictation-test-stop", () => deps.dictation.stopTest())
  trustedHandle("dictation-reset", () => deps.dictation.reset())
  trustedHandle("dictation-transcribe", (_event, samples: unknown) => {
    if (!(samples instanceof Float32Array) || samples.length > 30 * 60 * 16_000)
      return { error: { code: "bad_request" } }
    return deps.dictation.transcribe(samples)
  })
  trustedHandle("dictation-feed", (_event, samples: unknown) => {
    if (samples instanceof Int16Array && samples.length <= LONGEST_FEED) deps.dictation.feed(samples)
  })
  trustedHandle("dictation-stop", () => deps.dictation.stop())
  trustedHandle("dictation-cancel", () => deps.dictation.cancel())
  trustedHandle("dictation-warm", () => deps.dictation.warm())
  trustedHandle("dictation-models", () => deps.dictation.models())
  trustedHandle("dictation-lookup-hf", (_event, repository: unknown) => deps.dictation.lookupHf(repository))
  trustedHandle("dictation-add-custom", (_event, input: unknown) => deps.dictation.addCustom(input))
  trustedHandle("dictation-import-local", async (event, path?: unknown) => {
    if (typeof path === "string" && path.trim()) return deps.dictation.importLocal(path)
    const result = await showOpenDialog(event, {
      properties: ["openFile"],
      title: nativeT("desktop.dialog.chooseFile"),
      filters: [{ name: "GGUF", extensions: ["gguf"] }],
    })
    if (result.canceled || !result.filePaths[0]) return null
    return deps.dictation.importLocal(result.filePaths[0])
  })
  trustedHandle("dictation-set-active", (_event, id: unknown) => deps.dictation.setActive(id))
  trustedHandle("dictation-remove", (_event, id: unknown) => deps.dictation.remove(id))
  trustedHandle("dictation-download", (event, id: unknown) =>
    deps.dictation.download(
      id,
      (progress) => !event.sender.isDestroyed() && event.sender.send("dictation-download-progress", progress),
    ),
  )
  trustedHandle("dictation-cancel-download", (_event, id: unknown) => deps.dictation.cancelDownload(id))
  trustedHandle("dictation-open-permission-settings", () => deps.dictation.openPermissionSettings())
  trustedHandle("speech-status", (event) => {
    const sender = event.sender
    if (!speechListeners.has(sender.id)) {
      const off = deps.speech.onStatus((status) => !sender.isDestroyed() && sender.send("speech-status", status))
      speechListeners.add(sender.id)
      sender.once("destroyed", () => {
        off()
        speechListeners.delete(sender.id)
      })
    }
    return deps.speech.status()
  })
  trustedHandle("speech-prepare", () => deps.speech.prepare())
  trustedHandle("speech-say", (_event, text: unknown) => deps.speech.say(text))
  trustedHandle("speech-stop", () => deps.speech.stop())
  trustedHandle("wake-status", (event) => deps.wake.subscribe(event.sender))
  trustedHandle("wake-voice-teach", (event) => deps.wake.teach(event.sender))
  trustedHandle("wake-voice-phrase", () => deps.wake.phrase())
  trustedHandle("wake-voice-stop", () => deps.wake.stopTeaching())
  trustedHandle("wake-voice-forget", () => deps.wake.forget())
  trustedHandle("wake-set", (event, options: unknown) => deps.wake.set(event.sender, options))
  trustedHandle("reach-idle", () => deps.reach.idle())
  trustedHandle("reach-microphone-free", (_event, open: unknown) => deps.reach.microphoneFree(open === true))
  trustedHandle("reach-presence", () => deps.reach.presence())
  trustedHandle("reach-claim", (_event, id: unknown) => deps.reach.claim(id))
  trustedHandle("reach-pending", (event, waiting: unknown) => deps.reach.pending(event.sender.id, waiting))
  trustedHandle("reach-card", (event, card: unknown) => deps.reach.card(event.sender.id, card))
  trustedHandle("reach-card-current", () => currentCard())
  trustedHandle("reach-card-action", (_event, id: unknown, action: unknown) => deps.reach.cardAction(id, action))
  trustedHandle("harness-sync-status", () => settle(() => deps.harnessSync.status()))
  trustedHandle("harness-sync-now", () => settle(() => deps.harnessSync.syncNow()))
  trustedHandle("harness-sync-read-tool", (_event, tool: unknown) =>
    settle(() => deps.harnessSync.readToolInstructions(tool)),
  )
  trustedHandle("harness-sync-create", (_event, seed: unknown) => settle(() => deps.harnessSync.createSyncFile(seed)))
  trustedHandle("harness-sync-open", () => settle(() => deps.harnessSync.openSyncFile()))
  trustedHandle("harness-sync-join", (_event, seed: unknown) => settle(() => deps.harnessSync.join(seed)))
  trustedHandle("harness-sync-cancel-join", () => settle(() => deps.harnessSync.cancelJoin()))
  trustedHandle("harness-sync-use-this-computer", (_event, seed: unknown, revision: unknown) =>
    settle(() => deps.harnessSync.useThisComputer(seed, revision)),
  )
  trustedHandle("harness-sync-disconnect", () => settle(() => deps.harnessSync.disconnect()))
  trustedHandle("harness-sync-save", (_event, presets: unknown, revision: unknown) =>
    settle(() => deps.harnessSync.save(presets, revision)),
  )
  trustedHandle("harness-sync-set-device-name", (_event, name: unknown) =>
    settle(() => deps.harnessSync.setDeviceName(name)),
  )
  trustedHandle("mail-available", () => deps.mail.available())
  trustedHandle("mail-accounts", () => deps.mail.accounts())
  trustedHandle("mail-connect", (_event, provider: unknown) => {
    if (provider !== "gmail" && provider !== "outlook") throw new Error("mail_provider_invalid")
    return deps.mail.connect(provider)
  })
  trustedHandle("mail-add-imap", (_event, input: unknown) => {
    const value = (input ?? {}) as Record<string, unknown>
    return deps.mail.addImap({
      host: String(value.host ?? ""),
      port: Number(value.port),
      secure: value.secure !== false,
      user: String(value.user ?? ""),
      password: String(value.password ?? ""),
      ...(typeof value.address === "string" ? { address: value.address } : {}),
    })
  })
  trustedHandle("mail-remove", (_event, id: unknown) => deps.mail.remove(String(id ?? "")))
  trustedHandle("set-background-color", (_event: IpcMainInvokeEvent, color: string) => deps.setBackgroundColor(color))
  trustedHandle("widget-toggle", () => deps.widget.toggle())
  trustedHandle("widget-hide", () => deps.widget.hide())
  trustedHandle("widget-resize", (_event: IpcMainInvokeEvent, height: unknown) => deps.widget.resize(Number(height)))
  trustedHandle("widget-open-in-app", (_event: IpcMainInvokeEvent, path: unknown) =>
    deps.widget.openInApp(typeof path === "string" ? path : ""),
  )
  trustedHandle("export-debug-logs", () => deps.exportDebugLogs())
  trustedHandle("set-force-focus", (event: IpcMainInvokeEvent, enabled: boolean) =>
    setForceFocus(event.sender, enabled),
  )
  trustedHandle("record-fatal-renderer-error", (_event: IpcMainInvokeEvent, error: FatalRendererError) =>
    deps.recordFatalRendererError(error),
  )
  trustedHandle("record-startup-milestone", (_event, name: unknown, sinceNavigation: unknown) => {
    if (name !== "first-route" && name !== "bootstrap-settled") return
    if (typeof sinceNavigation !== "number" || !Number.isFinite(sinceNavigation)) return
    deps.recordStartupMilestone(name, sinceNavigation)
  })
  trustedHandle("set-native-translations", (_event: IpcMainInvokeEvent, value: unknown) => {
    const bundle = parseDesktopNativeBundle(value)
    if (!bundle) throw new Error("Invalid native translation bundle")
    deps.setNativeTranslations(bundle)
  })
  trustedHandle("store-get", (_event: IpcMainInvokeEvent, name: string, key: string) => {
    assertStoreName(name)
    const safeKey = assertStoreKey(key)
    try {
      const value = rendererStore.get(name, safeKey)
      if (value === undefined || value === null) return null
      return typeof value === "string" ? value : JSON.stringify(value)
    } catch {
      return null
    }
  })
  trustedHandle("store-set", (_event: IpcMainInvokeEvent, name: string, key: string, value: string) => {
    assertStoreName(name)
    const safeKey = assertStoreKey(key)
    if (typeof value !== "string") throw new Error("Invalid store value")
    rendererStore.set(name, safeKey, value)
  })
  trustedHandle("store-delete", (_event: IpcMainInvokeEvent, name: string, key: string) => {
    assertStoreName(name)
    const safeKey = assertStoreKey(key)
    rendererStore.delete(name, safeKey)
    void removeStoreFileIfEmpty(name)
  })
  trustedHandle("store-clear", (_event: IpcMainInvokeEvent, name: string) => {
    assertStoreName(name)
    rendererStore.clear(name)
    void removeStoreFileIfEmpty(name)
  })
  trustedHandle("store-keys", (_event: IpcMainInvokeEvent, name: string) => {
    assertStoreName(name)
    return rendererStore.keys(name)
  })
  trustedHandle("store-length", (_event: IpcMainInvokeEvent, name: string) => {
    assertStoreName(name)
    return rendererStore.keys(name).length
  })
  trustedHandle("draft-get", (_event, key: unknown) => drafts.get(requireDraftKey(key)))
  trustedHandle("draft-set", (_event, key: unknown, value: unknown) =>
    drafts.set(requireDraftKey(key), requireDraftValue(value)),
  )
  trustedHandle("draft-delete", (_event, key: unknown) => drafts.set(requireDraftKey(key), null))
  trustedHandle("draft-blob-put", (_event, data: unknown) => drafts.putBlob(requireDraftBlob(data)))
  trustedHandle("draft-blob-get", (_event, id: unknown) => {
    const data = drafts.getBlob(requireDraftKey(id))
    return data ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : null
  })

  trustedHandle(
    "open-directory-picker",
    async (event: IpcMainInvokeEvent, opts?: { multiple?: boolean; title?: string; defaultPath?: string }) => {
      const result = await showOpenDialog(event, {
        properties: ["openDirectory", ...(opts?.multiple ? ["multiSelections" as const] : []), "createDirectory"],
        title: opts?.title ?? nativeT("desktop.dialog.chooseFolder"),
        defaultPath: opts?.defaultPath,
      })
      if (result.canceled) return null
      return opts?.multiple ? result.filePaths : result.filePaths[0]
    },
  )

  trustedHandle("get-vault-folder", () => ({
    folder: vaultFolder(getStore().get(VAULT_FOLDER_KEY), app.getPath("documents")),
    chosen: typeof getStore().get(VAULT_FOLDER_KEY) === "string",
  }))

  trustedHandle("choose-vault-folder", async (event: IpcMainInvokeEvent) => {
    const current = vaultFolder(getStore().get(VAULT_FOLDER_KEY), app.getPath("documents"))
    const result = await showOpenDialog(event, {
      properties: ["openDirectory", "createDirectory"],
      title: nativeT("desktop.dialog.chooseFolder"),
      defaultPath: current,
    })
    if (result.canceled || !result.filePaths[0]) return null
    const folder = vaultFolder(result.filePaths[0], app.getPath("documents"))
    if (insideCodeFolder(folder, app.getPath("home"))) return { error: "inside_workspace" as const, folder }
    const moved = await moveVault(current, folder)
    if ("error" in moved) return { error: moved.error, folder }
    getStore().set(VAULT_FOLDER_KEY, folder)
    process.env.TENON_VAULT_DIR = folder
    return { folder, restartRequired: folder !== current, ...(moved.previous ? { previous: moved.previous } : {}) }
  })

  trustedHandle(
    "open-file-picker",
    async (
      event: IpcMainInvokeEvent,
      opts?: { multiple?: boolean; title?: string; defaultPath?: string; extensions?: string[] },
    ) => {
      const result = await showOpenDialog(event, {
        properties: ["openFile", ...(opts?.multiple ? ["multiSelections" as const] : [])],
        title: opts?.title ?? nativeT("desktop.dialog.chooseFile"),
        defaultPath: opts?.defaultPath,
        filters: pickerFilters(opts?.extensions),
      })
      if (result.canceled) return null
      const files = planAttachments(
        await Promise.all(
          result.filePaths.map(async (filePath) => ({
            path: filePath,
            name: basename(filePath),
            size: (await stat(filePath)).size,
          })),
        ),
      )
      const token = pickedFiles.add(
        event.sender.id,
        files.filter((file) => file.inline).map((file) => file.path),
      )
      return { token, files }
    },
  )

  trustedHandle("read-picked-file", async (event: IpcMainInvokeEvent, token: string, filePath: string) => {
    return pickedFiles.read(event.sender.id, token, filePath)
  })

  trustedHandle("release-picked-files", (event: IpcMainInvokeEvent, token: string) => {
    pickedFiles.release(event.sender.id, token)
  })

  trustedHandle(
    "save-file-picker",
    async (event: IpcMainInvokeEvent, opts?: { title?: string; defaultPath?: string }) => {
      const result = await showSaveDialog(event, {
        title: opts?.title ?? nativeT("desktop.dialog.saveFile"),
        defaultPath: opts?.defaultPath,
      })
      if (result.canceled) return null
      return result.filePath ?? null
    },
  )

  trustedHandle("save-session-export", (event: IpcMainInvokeEvent, input: { filename: string; json: string }) =>
    saveSessionExport(input, async (filename) => {
      const options = {
        title: nativeT("desktop.dialog.saveFile"),
        defaultPath: filename,
        filters: [{ name: "JSON", extensions: ["json"] }],
      }
      const result = await showSaveDialog(event, options)
      return result.canceled ? null : (result.filePath ?? null)
    }),
  )

  trustedOn("open-external", (_event: IpcMainEvent, url: string) => {
    openExternalURL(url)
  })

  trustedOn("open-local-file", (_event: IpcMainEvent, url: string) => {
    openLocalFileURL(url)
  })

  trustedHandle(
    "browser-show",
    (event: IpcMainInvokeEvent, bounds?: { x: number; y: number; width: number; height: number }, scope?: string) => {
      const window = BrowserWindow.fromWebContents(event.sender)
      if (window)
        showBrowser(
          window,
          bounds && Number.isFinite(bounds.width) ? bounds : undefined,
          typeof scope === "string" ? scope : undefined,
        )
    },
  )
  trustedHandle("browser-navigate", (event: IpcMainInvokeEvent, url: string, scope?: string) => {
    const window = BrowserWindow.fromWebContents(event.sender)
    return window && typeof url === "string"
      ? navigateBrowser(window, url, typeof scope === "string" ? scope : undefined)
      : undefined
  })
  trustedHandle(
    "browser-history",
    (_event: IpcMainInvokeEvent, direction: "back" | "forward" | "reload", scope?: string) =>
      browserHistory(direction, typeof scope === "string" ? scope : undefined),
  )
  trustedHandle(
    "browser-capture",
    (_event: IpcMainInvokeEvent, rect?: { x: number; y: number; width: number; height: number }, scope?: string) =>
      captureBrowser(rect, typeof scope === "string" ? scope : undefined),
  )
  trustedHandle("browser-pick", (_event: IpcMainInvokeEvent, scope?: string) =>
    pickElement(typeof scope === "string" ? scope : undefined),
  )

  trustedHandle("device-status", () => deviceStatus())
  trustedHandle("device-boot", (_event: IpcMainInvokeEvent, platform: DevicePlatform, id: string) =>
    isPlatform(platform) && typeof id === "string" ? bootDevice(platform, id) : undefined,
  )
  trustedHandle("device-screenshot", async (_event: IpcMainInvokeEvent, platform: DevicePlatform, id: string) =>
    isPlatform(platform) && typeof id === "string"
      ? `data:image/png;base64,${(await deviceScreenshot(platform, id)).toString("base64")}`
      : undefined,
  )
  trustedHandle(
    "device-input",
    (_event: IpcMainInvokeEvent, platform: DevicePlatform, id: string, input: DeviceInput) =>
      isPlatform(platform) && typeof id === "string" && input && typeof input === "object"
        ? deviceInput(platform, id, input).then(() => undefined)
        : undefined,
  )

  trustedHandle("file-viewer-url", (_event: IpcMainInvokeEvent, directory: string, path: string) =>
    typeof directory === "string" && typeof path === "string" ? fileViewerURL(directory, path) : undefined,
  )

  trustedHandle("open-path", async (_event: IpcMainInvokeEvent, path: string, app?: string) => {
    if (typeof path !== "string" || !isAbsolute(path) || isUncPath(path))
      throw new Error("open-path requires a local absolute path")
    if (app && (typeof app !== "string" || !isOpenWithApp(app))) throw new Error("Unknown application")
    const info = await stat(path)
    if (!app) {
      const real = await realpath(path).catch(() => undefined)
      const meta = { isDirectory: info.isDirectory(), mode: info.mode }
      if (!real || localFileAction(path, meta) === "reveal" || localFileAction(real, meta) === "reveal")
        return shell.showItemInFolder(path)
      return shell.openPath(path)
    }
    if (!info.isDirectory()) throw new Error("open-path with an application requires a directory")
    const resolved = process.platform === "darwin" ? app : await resolveAppPath(app)
    if (!resolved || (process.platform !== "darwin" && !isAbsolute(resolved))) throw new Error("Unknown application")
    const launch = openWithLaunch(app, path, resolved)
    await new Promise<void>((resolve, reject) => {
      execFile(launch.command, launch.args, launch.options ?? {}, (err) => (err ? reject(err) : resolve()))
    })
  })

  trustedHandle("reveal-path", async (_event: IpcMainInvokeEvent, path: string) => {
    if (typeof path !== "string" || !isAbsolute(path) || isUncPath(path)) return false
    const exists = await stat(path).then(
      () => true,
      () => false,
    )
    if (!exists) return false
    shell.showItemInFolder(path)
    return true
  })

  trustedHandle("read-clipboard-image", () =>
    readClipboardImage({ clipboard, createFromBuffer: (buffer) => nativeImage.createFromBuffer(buffer) }),
  )

  const windowIDOf = (event: IpcMainInvokeEvent) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) throw new Error("Window not found")
    const id = getWindowID(win)
    if (!id) throw new Error("Window ID not found")
    return id
  }
  trustedHandle("get-initial-state", async (event: IpcMainInvokeEvent) => ({
    windowID: windowIDOf(event),
    defaultServerUrl: await deps.getDefaultServerUrl(),
    language: readLanguage((name, key) => rendererStore.get(name, key)),
  }))

  trustedHandle("get-window-focused", (event: IpcMainInvokeEvent) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    return win?.isFocused() ?? false
  })

  trustedHandle("get-window-fullscreen", (event: IpcMainInvokeEvent) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    return win?.isFullScreen() ?? false
  })

  trustedHandle("set-window-focus", (event: IpcMainInvokeEvent) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    win?.focus()
  })

  trustedHandle("show-window", (event: IpcMainInvokeEvent) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    win?.show()
  })

  trustedOn("relaunch", () => {
    deps.relaunch()
  })
  trustedHandle("confirm-quit", () => confirmQuit())
  trustedOn("set-unsaved-changes", (event, unsaved: unknown) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (win) setWindowUnsaved(win, unsaved === true)
  })

  trustedHandle("get-zoom-factor", (event: IpcMainInvokeEvent) => event.sender.getZoomFactor())
  trustedHandle("set-zoom-factor", (event: IpcMainInvokeEvent, factor: unknown) => {
    if (typeof factor !== "number" || !Number.isFinite(factor)) throw new Error("Invalid zoom factor")
    event.sender.setZoomFactor(Math.min(Math.max(factor, 0.2), 10))
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return
    updateTitlebar(win)
  })
  trustedHandle("get-pinch-zoom-enabled", () => getPinchZoomEnabled())
  trustedHandle("set-pinch-zoom-enabled", (_event: IpcMainInvokeEvent, enabled: unknown) => {
    setPinchZoomEnabled(enabled === true)
  })
  trustedHandle("set-titlebar", (event: IpcMainInvokeEvent, theme: TitlebarTheme) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return
    setTitlebar(win, theme)
  })
  trustedHandle("run-desktop-menu-action", (event: IpcMainInvokeEvent, action: DesktopMenuAction) => {
    runDesktopMenuAction(BrowserWindow.fromWebContents(event.sender), action, {
      checkForUpdates: () => void deps.showUpdater(),
      relaunch: deps.relaunch,
      prepareOlderVersion: deps.prepareOlderVersion,
    })
  })
}

export function sendMenuCommand(win: BrowserWindow, id: string) {
  win.webContents.send("menu-command", id)
}

export function sendDeepLinks(win: BrowserWindow, urls: string[]) {
  win.webContents.send("deep-link", urls)
}

const isPlatform = (value: unknown): value is DevicePlatform => value === "android" || value === "ios"
