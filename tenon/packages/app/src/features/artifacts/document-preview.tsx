import { Dialog, DialogBody, DialogHeader, DialogTitle } from "@tenon/ui/v2/dialog-v2"
import type { ViewItem } from "@tenon/session-ui/view-window"
import { Match, Show, Switch, createResource, createSignal, onCleanup, onMount } from "solid-js"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { FileViewer, viewerKind } from "@/pages/session/file-viewer"
import { htmlFrame, renderModel } from "./view-renderer"

type Content = { content: string; encoding?: "base64"; mimeType?: string; type?: string }

export function DocumentPreview(props: {
  item: ViewItem
  directory: string
  path: string
  read: (directory: string, path: string) => Promise<Content | undefined>
}) {
  const language = useLanguage()
  const platform = usePlatform()
  const [file] = createResource(async () => {
    const content = await props.read(props.directory, props.path).catch(() => undefined)
    const url =
      props.item.kind === "model"
        ? await platform.fileViewerURL?.(props.directory, props.path).catch(() => undefined)
        : undefined
    return { content, url }
  })
  const readable = () => {
    const content = file()?.content
    if (!content || content.encoding === "base64" || content.type === "binary") return
    return content
  }
  const modelURL = () => {
    const content = file()?.content
    if (file()?.url) return file()!.url
    if (!content) return
    if (content.encoding === "base64") return `data:${content.mimeType ?? ""};base64,${content.content}`
    return `data:model/gltf+json,${encodeURIComponent(content.content)}`
  }
  const source = () => (
    <pre class="whitespace-pre-wrap break-words px-4 pb-4 font-mono text-[12px] leading-5">{readable()?.content}</pre>
  )
  const notice = (text: string) => <div class="p-4 text-[13px] text-v2-text-text-muted">{text}</div>

  return (
    <Dialog size="x-large">
      <DialogHeader>
        <DialogTitle>
          <span class="block truncate">{props.item.name}</span>
        </DialogTitle>
      </DialogHeader>
      <DialogBody class="min-h-0 px-4 pb-4">
        <div
          data-component="document-preview"
          class="h-[min(calc(100vh-180px),800px)] overflow-auto rounded-[16px] bg-v2-background-bg-layer-01 [&>iframe]:size-full [&>iframe]:border-0 [&_[data-component=file-viewer]]:pt-3 [&_.pb-40]:!pb-4"
        >
          <Show when={file()} fallback={notice(language.t("secondBrain.view.loading"))}>
            <Switch fallback={notice(language.t("secondBrain.view.noPreview"))}>
              <Match when={props.item.kind === "model" && modelURL()}>
                {(url) => <Model url={url()} failed={language.t("secondBrain.view.modelFailed")} />}
              </Match>
              <Match when={props.item.kind === "html" && readable()}>
                {(content) => htmlFrame(content().content, props.item.name)}
              </Match>
              <Match when={viewerKind(props.path)}>
                {(kind) => (
                  <FileViewer
                    kind={kind()}
                    directory={props.directory}
                    path={props.path}
                    content={file()?.content}
                    source={source}
                  />
                )}
              </Match>
              <Match when={readable()}>{source()}</Match>
            </Switch>
          </Show>
        </div>
      </DialogBody>
    </Dialog>
  )
}

function Model(props: { url: string; failed: string }) {
  let stage: HTMLDivElement | undefined
  const [failed, setFailed] = createSignal(false)
  onMount(() => {
    let disposed = false
    let stop: (() => void) | undefined
    renderModel(stage!, props.url).then(
      (dispose) => (disposed ? dispose() : (stop = dispose)),
      () => setFailed(true),
    )
    onCleanup(() => {
      disposed = true
      stop?.()
    })
  })
  return (
    <Show when={!failed()} fallback={<div class="p-4 text-[13px]">{props.failed}</div>}>
      <div ref={stage} class="size-full" />
    </Show>
  )
}
