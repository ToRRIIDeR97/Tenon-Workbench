type Listener = (event: unknown, ...args: never[]) => void
type Delivery = (event: unknown, ...args: unknown[]) => void

type TauriInternals = {
  invoke<T>(command: string, args?: unknown, options?: { headers?: Record<string, string> }): Promise<T>
  transformCallback(callback: (payload: { payload: unknown }) => void, once?: boolean): number
  metadata: { currentWebview: { label: string } }
}

type EventInternals = { unregisterListener(event: string, id: number): void }

export const tauri = () => (window as unknown as { __TAURI_INTERNALS__: TauriInternals }).__TAURI_INTERNALS__

const label = () => tauri().metadata.currentWebview.label

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

const subscriptions = new Map<Listener, Map<string, Promise<number>>>()

const subscribe = (channel: string, listener: Listener) =>
  tauri().invoke<number>("plugin:event|listen", {
    event: channel,
    target: { kind: "WebviewWindow", label: label() },
    handler: tauri().transformCallback((event) => {
      const payload = event.payload
      ;(listener as Delivery)({}, ...(payload === null || payload === undefined ? [] : [payload]))
    }),
  })

const unsubscribe = (channel: string, id: Promise<number>) =>
  void id.then((eventId) => {
    const internals = (window as unknown as { __TAURI_EVENT_PLUGIN_INTERNALS__?: EventInternals })
      .__TAURI_EVENT_PLUGIN_INTERNALS__
    internals?.unregisterListener(channel, eventId)
    return tauri().invoke("plugin:event|unlisten", { event: channel, eventId })
  })

export const ipcRenderer = {
  wrap<T>(channel: string, work: Promise<T>) {
    return work.catch((error: unknown) => {
      throw new Error(`Error invoking remote method '${channel}': Error: ${message(error)}`)
    })
  },
  invoke<T = any>(channel: string, ...args: unknown[]): Promise<T> {
    return ipcRenderer.wrap(channel, tauri().invoke<T>("ipc", { channel, args }))
  },
  send(channel: string, ...args: unknown[]) {
    void tauri()
      .invoke("ipc", { channel, args })
      .catch(() => undefined)
  },
  on(channel: string, listener: Listener) {
    const channels = subscriptions.get(listener) ?? new Map<string, Promise<number>>()
    subscriptions.set(listener, channels)
    if (!channels.has(channel)) channels.set(channel, subscribe(channel, listener))
    return ipcRenderer
  },
  removeListener(channel: string, listener: Listener) {
    const channels = subscriptions.get(listener)
    const id = channels?.get(channel)
    if (!channels || !id) return ipcRenderer
    channels.delete(channel)
    if (channels.size === 0) subscriptions.delete(listener)
    unsubscribe(channel, id)
    return ipcRenderer
  },
}
