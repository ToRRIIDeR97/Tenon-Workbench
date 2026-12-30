import { contextBridge, ipcRenderer, webUtils } from "electron"
import type { ElectronAPI, WslServersEvent } from "./types"
import type { UpdaterState } from "@tenon/app/updater"

const updaterCallbacks = new Set<(state: UpdaterState) => void>()
let updaterState: UpdaterState | undefined
let updaterSubscription: Promise<void> | undefined
const updaterHandler = (_: unknown, state: UpdaterState) => {
  updaterState = state
  updaterCallbacks.forEach((callback) => callback(state))
}

const settled = async <T>(channel: string, ...args: unknown[]): Promise<T> => {
  const result = (await ipcRenderer.invoke(channel, ...args)) as { value: T } | { error: string }
  if ("error" in result) throw new Error(result.error)
  return result.value
}

const api: ElectronAPI = {
  killSidecar: () => ipcRenderer.invoke("kill-sidecar"),
  awaitInitialization: () => ipcRenderer.invoke("await-initialization"),
  wslServers: {
    getState: () => ipcRenderer.invoke("wsl-servers-get-state"),
    subscribe: (cb) => {
      const handler = (_: unknown, event: WslServersEvent) => cb(event)
      ipcRenderer.on("wsl-servers-event", handler)
      void ipcRenderer.invoke("wsl-servers-subscribe")
      return () => {
        ipcRenderer.removeListener("wsl-servers-event", handler)
        void ipcRenderer.invoke("wsl-servers-unsubscribe")
      }
    },
    probeRuntime: () => ipcRenderer.invoke("wsl-servers-probe-runtime"),
    refreshDistros: () => ipcRenderer.invoke("wsl-servers-refresh-distros"),
    installWsl: () => ipcRenderer.invoke("wsl-servers-install-wsl"),
    installDistro: (name) => ipcRenderer.invoke("wsl-servers-install-distro", name),
    probeAddable: (distros) => ipcRenderer.invoke("wsl-servers-probe-addable", distros),
    openTerminal: (name) => ipcRenderer.invoke("wsl-servers-open-terminal", name),
    addServer: (distro) => ipcRenderer.invoke("wsl-servers-add", distro),
    removeServer: (id) => ipcRenderer.invoke("wsl-servers-remove", id),
    startServer: (id) => ipcRenderer.invoke("wsl-servers-start", id),
  },
  updater: {
    subscribe: async (cb) => {
      updaterCallbacks.add(cb)
      if (updaterState) cb(updaterState)
      if (!updaterSubscription) {
        ipcRenderer.on("updater-state", updaterHandler)
        updaterSubscription = ipcRenderer.invoke("updater-subscribe")
      }
      await updaterSubscription
      return () => {
        updaterCallbacks.delete(cb)
        if (updaterCallbacks.size > 0) return
        ipcRenderer.removeListener("updater-state", updaterHandler)
        updaterSubscription = undefined
        void ipcRenderer.invoke("updater-unsubscribe")
      }
    },
    check: () => ipcRenderer.invoke("updater-check"),
    install: () => ipcRenderer.invoke("updater-install"),
  },
  googleCalendar: {
    status: () => ipcRenderer.invoke("google-calendar-status"),
    connect: (input) => ipcRenderer.invoke("google-calendar-connect", input),
    sync: () => ipcRenderer.invoke("google-calendar-sync"),
    write: (input) => ipcRenderer.invoke("google-calendar-write", input),
    writeTask: (input) => ipcRenderer.invoke("google-task-write", input),
    discardConflict: (input) => ipcRenderer.invoke("google-calendar-discard-conflict", input),
    disconnect: (input) => ipcRenderer.invoke("google-calendar-disconnect", input),
  },
  remoteAccess: {
    status: () => ipcRenderer.invoke("remote-access-status"),
    configure: (input) => ipcRenderer.invoke("remote-access-configure", input),
  },
  threadSync: {
    status: () => ipcRenderer.invoke("thread-sync-status"),
    setClient: (input) => ipcRenderer.invoke("thread-sync-set-client", input),
    signIn: () => ipcRenderer.invoke("thread-sync-sign-in"),
    cancelSignIn: () => ipcRenderer.invoke("thread-sync-cancel-sign-in"),
    signOut: () => ipcRenderer.invoke("thread-sync-sign-out"),
    createKey: () => ipcRenderer.invoke("thread-sync-create-key"),
    enterPhrase: (phrase) => ipcRenderer.invoke("thread-sync-enter-phrase", phrase),
    forgetKey: () => ipcRenderer.invoke("thread-sync-forget-key"),
  },
  consumeInitialDeepLinks: () => ipcRenderer.invoke("consume-initial-deep-links"),
  getDefaultServerUrl: () => ipcRenderer.invoke("get-default-server-url"),
  setDefaultServerUrl: (url) => ipcRenderer.invoke("set-default-server-url", url),
  getVaultFolder: () => ipcRenderer.invoke("get-vault-folder"),
  chooseVaultFolder: () => ipcRenderer.invoke("choose-vault-folder"),
  isFirstLaunchOnboardingPending: () => ipcRenderer.invoke("is-first-launch-onboarding-pending"),
  finishFirstLaunchOnboarding: (createDefaultProject) =>
    ipcRenderer.invoke("finish-first-launch-onboarding", createDefaultProject),
  isOldLayoutEligible: () => ipcRenderer.invoke("is-old-layout-eligible"),
  getDisplayBackend: () => ipcRenderer.invoke("get-display-backend"),
  setDisplayBackend: (backend) => ipcRenderer.invoke("set-display-backend", backend),
  checkAppExists: (appName) => ipcRenderer.invoke("check-app-exists", appName),
  resolveAppPath: (appName) => ipcRenderer.invoke("resolve-app-path", appName),
  storeGet: (name, key) => ipcRenderer.invoke("store-get", name, key),
  storeSet: (name, key, value) => ipcRenderer.invoke("store-set", name, key, value),
  storeDelete: (name, key) => ipcRenderer.invoke("store-delete", name, key),
  storeClear: (name) => ipcRenderer.invoke("store-clear", name),
  storeKeys: (name) => ipcRenderer.invoke("store-keys", name),
  storeLength: (name) => ipcRenderer.invoke("store-length", name),
  draftGet: (key) => ipcRenderer.invoke("draft-get", key),
  draftSet: (key, value) => ipcRenderer.invoke("draft-set", key, value),
  draftDelete: (key) => ipcRenderer.invoke("draft-delete", key),
  draftBlobPut: (data) => ipcRenderer.invoke("draft-blob-put", data),
  draftBlobGet: (id) => ipcRenderer.invoke("draft-blob-get", id),

  getInitialState: () => ipcRenderer.invoke("get-initial-state"),
  onMenuCommand: (cb) => {
    const handler = (_: unknown, id: string) => cb(id)
    ipcRenderer.on("menu-command", handler)
    return () => ipcRenderer.removeListener("menu-command", handler)
  },
  onDeepLink: (cb) => {
    const handler = (_: unknown, urls: string[]) => cb(urls)
    ipcRenderer.on("deep-link", handler)
    return () => ipcRenderer.removeListener("deep-link", handler)
  },

  openDirectoryPicker: (opts) => ipcRenderer.invoke("open-directory-picker", opts),
  openFilePicker: (opts) => ipcRenderer.invoke("open-file-picker", opts),
  readPickedFile: (token, path) => ipcRenderer.invoke("read-picked-file", token, path),
  releasePickedFiles: (token) => ipcRenderer.invoke("release-picked-files", token),
  getPathForFile: (file) => webUtils.getPathForFile(file),
  saveSessionExport: (input) => ipcRenderer.invoke("save-session-export", input),
  saveFilePicker: (opts) => ipcRenderer.invoke("save-file-picker", opts),
  openExternal: (url) => ipcRenderer.send("open-external", url),
  openLocalFile: (url) => ipcRenderer.send("open-local-file", url),
  fileViewerURL: (directory, path) => ipcRenderer.invoke("file-viewer-url", directory, path),
  browser: {
    show: (bounds, scope) => ipcRenderer.invoke("browser-show", bounds, scope),
    navigate: (url, scope) => ipcRenderer.invoke("browser-navigate", url, scope),
    history: (direction, scope) => ipcRenderer.invoke("browser-history", direction, scope),
    capture: (rect, scope) => ipcRenderer.invoke("browser-capture", rect, scope),
    pick: (scope) => ipcRenderer.invoke("browser-pick", scope),
    onState: (cb) => {
      const handler = (_: unknown, state: Parameters<typeof cb>[0]) => cb(state)
      ipcRenderer.on("browser-state", handler)
      return () => ipcRenderer.removeListener("browser-state", handler)
    },
    onAgent: (cb) => {
      const handler = (_: unknown, event: Parameters<typeof cb>[0]) => cb(event)
      ipcRenderer.on("browser-agent", handler)
      return () => ipcRenderer.removeListener("browser-agent", handler)
    },
  },
  device: {
    status: () => ipcRenderer.invoke("device-status"),
    boot: (platform, id) => ipcRenderer.invoke("device-boot", platform, id),
    screenshot: (platform, id) => ipcRenderer.invoke("device-screenshot", platform, id),
    input: (platform, id, input) => ipcRenderer.invoke("device-input", platform, id, input),
    onAgent: (cb) => {
      const handler = (_: unknown, event: Parameters<typeof cb>[0]) => cb(event)
      ipcRenderer.on("device-agent", handler)
      return () => ipcRenderer.removeListener("device-agent", handler)
    },
  },
  openPath: (path, app) => ipcRenderer.invoke("open-path", path, app),
  revealPath: (path) => ipcRenderer.invoke("reveal-path", path),
  readClipboardImage: () => ipcRenderer.invoke("read-clipboard-image"),
  getWindowFocused: () => ipcRenderer.invoke("get-window-focused"),
  getWindowFullscreen: () => ipcRenderer.invoke("get-window-fullscreen"),
  onWindowFullscreenChanged: (cb) => {
    const handler = (_: unknown, fullscreen: boolean) => cb(fullscreen)
    ipcRenderer.on("window-fullscreen-changed", handler)
    return () => ipcRenderer.removeListener("window-fullscreen-changed", handler)
  },
  setWindowFocus: () => ipcRenderer.invoke("set-window-focus"),
  showWindow: () => ipcRenderer.invoke("show-window"),
  relaunch: () => ipcRenderer.send("relaunch"),
  confirmQuit: () => ipcRenderer.invoke("confirm-quit"),
  setUnsavedChanges: (unsaved) => ipcRenderer.send("set-unsaved-changes", unsaved),
  getZoomFactor: () => ipcRenderer.invoke("get-zoom-factor"),
  setZoomFactor: (factor) => ipcRenderer.invoke("set-zoom-factor", factor),
  getPinchZoomEnabled: () => ipcRenderer.invoke("get-pinch-zoom-enabled"),
  setPinchZoomEnabled: (enabled) => ipcRenderer.invoke("set-pinch-zoom-enabled", enabled),
  onPinchZoomEnabledChanged: (cb) => {
    const handler = (_: unknown, enabled: boolean) => cb(enabled)
    ipcRenderer.on("pinch-zoom-enabled-changed", handler)
    return () => ipcRenderer.removeListener("pinch-zoom-enabled-changed", handler)
  },
  onZoomFactorChanged: (cb) => {
    const handler = (_: unknown, factor: number) => cb(factor)
    ipcRenderer.on("zoom-factor-changed", handler)
    return () => ipcRenderer.removeListener("zoom-factor-changed", handler)
  },
  setTitlebar: (theme) => ipcRenderer.invoke("set-titlebar", theme),
  runDesktopMenuAction: (action) => ipcRenderer.invoke("run-desktop-menu-action", action),
  setBackgroundColor: (color: string) => ipcRenderer.invoke("set-background-color", color),
  widget: {
    toggle: () => ipcRenderer.invoke("widget-toggle"),
    hide: () => ipcRenderer.invoke("widget-hide"),
    resize: (height) => ipcRenderer.invoke("widget-resize", height),
    openInApp: (path) => ipcRenderer.invoke("widget-open-in-app", path),
  },
  onNavigate: (cb) => {
    const handler = (_: unknown, path: string) => cb(path)
    ipcRenderer.on("navigate", handler)
    return () => ipcRenderer.removeListener("navigate", handler)
  },
  exportDebugLogs: () => ipcRenderer.invoke("export-debug-logs"),
  setForceFocus: (enabled) => ipcRenderer.invoke("set-force-focus", enabled),
  recordFatalRendererError: (error) => ipcRenderer.invoke("record-fatal-renderer-error", error),
  recordStartupMilestone: (name, sinceNavigation) =>
    ipcRenderer.invoke("record-startup-milestone", name, sinceNavigation),
  setNativeTranslations: (bundle) => ipcRenderer.invoke("set-native-translations", bundle),
  speech: {
    status: () => ipcRenderer.invoke("speech-status"),
    prepare: () => ipcRenderer.invoke("speech-prepare"),
    say: (text) => ipcRenderer.invoke("speech-say", text),
    stop: () => ipcRenderer.invoke("speech-stop"),
    onStatus: (cb) => {
      const handler = (_: unknown, status: Parameters<typeof cb>[0]) => cb(status)
      ipcRenderer.on("speech-status", handler)
      return () => ipcRenderer.removeListener("speech-status", handler)
    },
  },
  wake: {
    status: () => ipcRenderer.invoke("wake-status"),
    set: (options) => ipcRenderer.invoke("wake-set", options),
    voice: {
      teach: () => ipcRenderer.invoke("wake-voice-teach"),
      phrase: () => ipcRenderer.invoke("wake-voice-phrase"),
      stop: () => ipcRenderer.invoke("wake-voice-stop"),
      forget: () => ipcRenderer.invoke("wake-voice-forget"),
    },
    onStatus: (cb) => {
      const handler = (_: unknown, status: Parameters<typeof cb>[0]) => cb(status)
      ipcRenderer.on("wake-status", handler)
      return () => ipcRenderer.removeListener("wake-status", handler)
    },
    onHeard: (cb) => {
      const handler = (_: unknown, heard: Parameters<typeof cb>[0]) => cb(heard)
      ipcRenderer.on("wake-heard", handler)
      return () => ipcRenderer.removeListener("wake-heard", handler)
    },
  },
  reach: {
    idle: () => ipcRenderer.invoke("reach-idle"),
    presence: () => ipcRenderer.invoke("reach-presence"),
    microphoneFree: (open) => ipcRenderer.invoke("reach-microphone-free", open),
    claim: (id) => ipcRenderer.invoke("reach-claim", id),
    pending: (waiting) => ipcRenderer.invoke("reach-pending", waiting),
    card: (card) => ipcRenderer.invoke("reach-card", card),
    currentCard: () => ipcRenderer.invoke("reach-card-current"),
    cardAction: (id, action) => ipcRenderer.invoke("reach-card-action", id, action),
    onCard: (cb) => {
      const handler = (_: unknown, card: Parameters<typeof cb>[0]) => cb(card)
      ipcRenderer.on("reach-card", handler)
      return () => ipcRenderer.removeListener("reach-card", handler)
    },
    onCardAction: (cb) => {
      const handler = (_: unknown, event: Parameters<typeof cb>[0]) => cb(event)
      ipcRenderer.on("reach-card-action", handler)
      return () => ipcRenderer.removeListener("reach-card-action", handler)
    },
    onAnswerKey: (cb) => {
      const handler = () => cb()
      ipcRenderer.on("reach-answer-key", handler)
      return () => ipcRenderer.removeListener("reach-answer-key", handler)
    },
  },
  dictation: {
    start: (options) => ipcRenderer.invoke("dictation-start", options),
    feed: (samples) => ipcRenderer.invoke("dictation-feed", samples),
    stop: () => ipcRenderer.invoke("dictation-stop"),
    transcribe: (samples) => ipcRenderer.invoke("dictation-transcribe", samples),
    cancel: () => ipcRenderer.invoke("dictation-cancel"),
    warm: () => ipcRenderer.invoke("dictation-warm"),
    onLevel: (cb) => {
      const handler = (_: unknown, rms: number, other?: boolean) => cb(rms, other)
      ipcRenderer.on("dictation-level", handler)
      return () => ipcRenderer.removeListener("dictation-level", handler)
    },
    onBands: (cb) => {
      const handler = (_: unknown, values: number[]) => cb(values)
      ipcRenderer.on("dictation-bands", handler)
      return () => ipcRenderer.removeListener("dictation-bands", handler)
    },
    onPartial: (cb) => {
      const handler = (_: unknown, text: string) => cb(text)
      ipcRenderer.on("dictation-partial", handler)
      return () => ipcRenderer.removeListener("dictation-partial", handler)
    },
    onLimit: (cb) => {
      const handler = () => cb()
      ipcRenderer.on("dictation-limit", handler)
      return () => ipcRenderer.removeListener("dictation-limit", handler)
    },
    onError: (cb) => {
      const handler = (_: unknown, error: Parameters<typeof cb>[0]) => cb(error)
      ipcRenderer.on("dictation-error", handler)
      return () => ipcRenderer.removeListener("dictation-error", handler)
    },
    onDevice: (cb) => {
      const handler = (_: unknown, change: Parameters<typeof cb>[0]) => cb(change)
      ipcRenderer.on("dictation-device", handler)
      return () => ipcRenderer.removeListener("dictation-device", handler)
    },
    devices: () => ipcRenderer.invoke("dictation-devices"),
    setDevice: (device) => ipcRenderer.invoke("dictation-set-device", device),
    test: () => ipcRenderer.invoke("dictation-test"),
    stopTest: () => ipcRenderer.invoke("dictation-test-stop"),
    reset: () => ipcRenderer.invoke("dictation-reset"),
    models: () => ipcRenderer.invoke("dictation-models"),
    lookupHf: (repository) => ipcRenderer.invoke("dictation-lookup-hf", repository),
    addCustom: (input) => ipcRenderer.invoke("dictation-add-custom", input),
    importLocal: (path) => ipcRenderer.invoke("dictation-import-local", path),
    setActive: (id) => ipcRenderer.invoke("dictation-set-active", id),
    remove: (id) => ipcRenderer.invoke("dictation-remove", id),
    download: (id) => ipcRenderer.invoke("dictation-download", id),
    cancelDownload: (id) => ipcRenderer.invoke("dictation-cancel-download", id),
    onDownloadProgress: (cb) => {
      const handler = (_: unknown, progress: Parameters<typeof cb>[0]) => cb(progress)
      ipcRenderer.on("dictation-download-progress", handler)
      return () => ipcRenderer.removeListener("dictation-download-progress", handler)
    },
    openPermissionSettings: () => ipcRenderer.invoke("dictation-open-permission-settings"),
  },
  harnessSync: {
    status: () => settled("harness-sync-status"),
    syncNow: () => settled("harness-sync-now"),
    readToolInstructions: (tool) => settled("harness-sync-read-tool", tool),
    createSyncFile: (seed) => settled("harness-sync-create", seed),
    openSyncFile: () => settled("harness-sync-open"),
    join: (seed) => settled("harness-sync-join", seed),
    cancelJoin: () => settled("harness-sync-cancel-join"),
    useThisComputer: (seed, revision) => settled("harness-sync-use-this-computer", seed, revision),
    disconnect: () => settled("harness-sync-disconnect"),
    save: (presets, revision) => settled("harness-sync-save", presets, revision),
    setDeviceName: (name) => settled("harness-sync-set-device-name", name),
    onChange: (cb) => {
      const handler = (_: unknown, notice: Parameters<typeof cb>[0]) => cb(notice)
      ipcRenderer.on("harness-sync-changed", handler)
      return () => ipcRenderer.removeListener("harness-sync-changed", handler)
    },
  },
  mail: {
    available: () => ipcRenderer.invoke("mail-available"),
    accounts: () => ipcRenderer.invoke("mail-accounts"),
    connect: (provider) => ipcRenderer.invoke("mail-connect", provider),
    addImap: (input) => ipcRenderer.invoke("mail-add-imap", input),
    remove: (id) => ipcRenderer.invoke("mail-remove", id),
  },
}

contextBridge.exposeInMainWorld("api", api)
