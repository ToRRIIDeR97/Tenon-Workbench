import { For, Show, createEffect, createMemo, on, untrack } from "solid-js"
import { createStore } from "solid-js/store"
import { designTooLarge, type CanvasDesign, type Design } from "@tenon/session-ui/design-fence"
import { ButtonV2 } from "@tenon/ui/v2/button-v2"
import { Icon } from "@tenon/ui/v2/icon"
import { IconButtonV2 } from "@tenon/ui/v2/icon-button-v2"
import { SegmentedControlItemV2, SegmentedControlV2 } from "@tenon/ui/v2/segmented-control-v2"
import { ViewSwitch } from "@tenon/ui/v2/view-switch"
import { TooltipV2 } from "@tenon/ui/v2/tooltip-v2"
import {
  designInspectContextMenu,
  designInspectHover,
  designInspectScroll,
  pickedDesignElement,
  type PickedDesignElement,
  type Rect,
} from "@tenon/session-ui/design-inspect"
import { useLanguage } from "@/context/language"
import { canvasNotesStore, notePosition } from "@/pages/session/canvas-notes"
import { CanvasContextMenu, CanvasPebble, useCanvasNoteSender } from "@/pages/session/canvas-pebble"
import { useDesignCanvas } from "@/pages/session/design-canvas"
import { DesignBoard } from "@/pages/session/design-board"
import { DesignFrame, LiveDesignFrame } from "@/pages/session/live-design-frame"
import { useSDK } from "@/context/sdk"
import { useArtifacts } from "@/features/artifacts/artifacts"
import { ProjectArtifactsBoard } from "@/features/artifacts/artifacts-view"

export function SessionCanvasTab() {
  const language = useLanguage()
  const sdk = useSDK()
  const artifacts = useArtifacts()
  const [board, setBoard] = createStore<{ view: "designs" | "files" }>({ view: "designs" })
  const files = () => artifacts.list(sdk().directory).length > 0
  return (
    <div class="flex h-full min-h-0 flex-col">
      <Show when={files()}>
        <div class="flex shrink-0 px-3 pb-2 pt-1">
          <SegmentedControlV2
            aria-label={language.t("secondBrain.canvas.title")}
            value={board.view}
            onChange={(value) => value && setBoard("view", value === "files" ? "files" : "designs")}
          >
            <SegmentedControlItemV2 value="designs" data-action="canvas-designs">
              {language.t("secondBrain.canvas.designs")}
            </SegmentedControlItemV2>
            <SegmentedControlItemV2 value="files" data-action="canvas-files">
              {language.t("secondBrain.canvas.files")}
            </SegmentedControlItemV2>
          </SegmentedControlV2>
        </div>
      </Show>
      <div class="min-h-0 flex-1">
        <Show when={files() && board.view === "files"} fallback={<DesignsBoard />}>
          <ProjectArtifactsBoard />
        </Show>
      </div>
    </div>
  )
}

function DesignsBoard() {
  const canvas = useDesignCanvas()
  const language = useLanguage()
  const byKey = createMemo(() => new Map(canvas.designs().map((design) => [design.key, design])))
  const keys = createMemo(() => canvas.designs().map((design) => design.key), [], {
    equals: (a, b) => a.length === b.length && a.every((key, index) => key === b[index]),
  })
  const selected = createMemo(() => {
    const value = canvas.selected()
    if (!value) return undefined
    if (byKey().has(value)) return value
    return canvas.designs().find((design) => design.id === value)?.key
  })
  const title = (design: Design) => design.title ?? language.t("secondBrain.canvas.untitled")

  return (
    <ViewSwitch key={selected() ?? ""} class="h-full">
      <Show
        when={selected()}
        keyed
        fallback={
          <Show
            when={keys().length > 0}
            fallback={
              <div class="h-full px-6 pb-42 flex items-center justify-center text-center">
                <div class="max-w-56 text-[13px] leading-5 text-v2-text-text-muted">
                  {language.t("secondBrain.canvas.empty")}
                </div>
              </div>
            }
          >
            <DesignBoard
              keys={keys()}
              design={(key) => byKey().get(key)}
              title={title}
              onOpen={(key) => canvas.select(key)}
              onUse={(design) => canvas.use(design)}
            />
          </Show>
        }
      >
        {(key) => (
          <Show when={byKey().get(key)}>
            {(design) => <LargeDesign design={design()} designKey={key} title={title(design())} />}
          </Show>
        )}
      </Show>
    </ViewSwitch>
  )
}

function LargeDesign(props: { design: CanvasDesign; designKey: string; title: string }) {
  const canvas = useDesignCanvas()
  const language = useLanguage()
  const sendToComposer = useCanvasNoteSender()
  const [inspect, setInspect] = createStore({
    on: !props.design.streaming,
    hover: undefined as Rect | undefined,
    picked: undefined as PickedDesignElement | undefined,
    draft: "",
    scroll: { x: 0, y: 0 },
    chosen: undefined as Rect | undefined,
    menu: undefined as { x: number; y: number } | undefined,
    focusToken: 0,
  })
  let stage: HTMLDivElement | undefined
  const notes = () => canvasNotesStore.list(props.designKey)
  const pending = () => canvasNotesStore.pending(props.designKey)
  const focusPebble = () => setInspect("focusToken", (count) => count + 1)
  const onInspect = (data: unknown) => {
    const context = designInspectContextMenu(data)
    if (context) {
      const box = stage?.getBoundingClientRect()
      setInspect({
        on: true,
        picked: context.element,
        chosen: {
          x: context.element.rect.x - inspect.scroll.x,
          y: context.element.rect.y - inspect.scroll.y,
          width: context.element.rect.width,
          height: context.element.rect.height,
        },
        hover: undefined,
        menu: { x: (box?.left ?? 0) + context.point.x, y: (box?.top ?? 0) + context.point.y },
      })
      return
    }
    const picked = pickedDesignElement(data)
    if (picked) {
      setInspect({
        picked,
        draft: "",
        hover: undefined,
        menu: undefined,
        chosen: {
          x: picked.rect.x - inspect.scroll.x,
          y: picked.rect.y - inspect.scroll.y,
          width: picked.rect.width,
          height: picked.rect.height,
        },
      })
      focusPebble()
      return
    }
    const hover = designInspectHover(data)
    if (hover !== undefined) return setInspect("hover", hover ?? undefined)
    const scroll = designInspectScroll(data)
    if (scroll) setInspect("scroll", scroll)
  }
  const pinCurrent = () => {
    if (!inspect.picked) return undefined
    const id = canvasNotesStore.add(props.designKey, inspect.picked, inspect.draft)
    if (id) setInspect("draft", "")
    return id
  }
  const sendNotes = () => {
    if (inspect.picked && inspect.draft.trim()) canvasNotesStore.add(props.designKey, inspect.picked, inspect.draft)
    const sending = canvasNotesStore.send(props.designKey)
    if (sending.length === 0) return
    sendToComposer(props.title, sending)
    setInspect({ picked: undefined, draft: "", chosen: undefined, hover: undefined, menu: undefined })
  }
  const live = untrack(() => !!props.design.streaming)
  const [view, setView] = createStore<{ mode: "preview" | "code" }>({ mode: "preview" })
  const large = createMemo(() => designTooLarge(props.design.source))
  let code: HTMLPreElement | undefined
  createEffect(
    on(
      () => props.design.streaming,
      (streaming, previous) => {
        if (previous && !streaming) setInspect("on", true)
      },
      { defer: true },
    ),
  )
  createEffect(
    on(
      () => [props.design.source, view.mode] as const,
      () => {
        if (view.mode === "code" && props.design.streaming && code) code.scrollTop = code.scrollHeight
      },
    ),
  )
  const tooLarge = (
    <div class="flex size-full items-center justify-center p-4 text-center text-[13px] text-v2-text-text-muted bg-v2-background-bg-layer-01">
      {language.t("secondBrain.canvas.tooLarge")}
    </div>
  )
  const pebbleOpen = () => view.mode === "preview" && (!!inspect.picked || pending().length > 0)
  return (
    <div class="flex h-full min-h-0 flex-col" data-canvas-design={live ? "live" : "history"}>
      <div class="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 px-3 pb-2">
        <div class="flex min-w-0 flex-1 basis-48 items-center gap-2">
          <TooltipV2 placement="bottom" value={language.t("secondBrain.canvas.back")}>
            <IconButtonV2
              icon={<Icon name="arrow-left" />}
              variant="ghost-muted"
              aria-label={language.t("secondBrain.canvas.back")}
              onClick={() => canvas.select(undefined)}
            />
          </TooltipV2>
          <span class="min-w-0 truncate text-[13px] text-v2-text-text-base [font-weight:500]">{props.title}</span>
          <Show when={live}>
            <span
              data-slot="canvas-design-status"
              class="flex shrink-0 items-center gap-1.5 rounded-full bg-v2-background-bg-layer-01 px-2 py-0.5 text-[12px] text-v2-text-text-muted"
            >
              <Show when={props.design.streaming}>
                <span class="size-2 shrink-0 rounded-full bg-v2-icon-icon-accent running-pulse" />
              </Show>
              {props.design.streaming
                ? language.t("secondBrain.canvas.drawing")
                : language.t("secondBrain.canvas.drawn")}
            </span>
          </Show>
        </div>
        <div class="ml-auto flex shrink-0 items-center gap-2">
          <ButtonV2
            size="small"
            variant={inspect.on ? "tonal" : "neutral"}
            class="shrink-0"
            aria-pressed={inspect.on}
            disabled={!!props.design.streaming || view.mode === "code"}
            data-action="canvas-notes"
            onClick={() => setInspect({ on: !inspect.on, hover: undefined, picked: undefined, chosen: undefined })}
          >
            {pending().length > 0
              ? language.t("secondBrain.canvas.notes.toggleCount", { count: pending().length })
              : language.t("secondBrain.canvas.notes.toggle")}
          </ButtonV2>
          <Show when={live}>
            <SegmentedControlV2
              aria-label={language.t("secondBrain.canvas.viewMode")}
              value={view.mode}
              onChange={(value) => setView("mode", value === "code" ? "code" : "preview")}
            >
              <SegmentedControlItemV2 value="preview">
                {language.t("secondBrain.canvas.preview")}
              </SegmentedControlItemV2>
              <SegmentedControlItemV2 value="code">{language.t("secondBrain.canvas.code")}</SegmentedControlItemV2>
            </SegmentedControlV2>
          </Show>
          <ButtonV2
            size="small"
            variant="neutral"
            class="shrink-0"
            classList={{ invisible: !!props.design.streaming }}
            disabled={!!props.design.streaming}
            aria-hidden={props.design.streaming ? "true" : undefined}
            tabIndex={props.design.streaming ? -1 : undefined}
            onClick={() => canvas.use(props.design)}
          >
            {language.t("secondBrain.canvas.use")}
          </ButtonV2>
        </div>
      </div>
      <div class="relative min-h-0 flex-1 px-3 pb-3">
        <div
          ref={stage}
          class="relative size-full overflow-hidden rounded-[12px] border border-v2-border-border-muted bg-v2-background-bg-layer-02"
          classList={{ hidden: view.mode === "code" }}
        >
          <Show
            when={live}
            fallback={
              <DesignFrame
                design={props.design}
                title={props.title}
                class="block size-full border-0"
                inspect={inspect.on}
                onInspect={onInspect}
              />
            }
          >
            <Show when={!large()} fallback={tooLarge}>
              <LiveDesignFrame
                design={props.design}
                title={props.title}
                class="block size-full border-0"
                inspect={inspect.on}
                onInspect={onInspect}
              />
            </Show>
          </Show>
          <div class="pointer-events-none absolute inset-0" data-slot="canvas-notes-overlay">
            <div
              class="absolute rounded-[8px] border-[1.5px] border-v2-border-border-focus/50 transition-[left,top,width,height,opacity] duration-short ease-emphasized-decelerate motion-reduce:transition-none"
              classList={{ "opacity-100": inspect.on && !!inspect.hover, "opacity-0": !inspect.on || !inspect.hover }}
              style={
                inspect.hover
                  ? {
                      left: `${inspect.hover.x - 3}px`,
                      top: `${inspect.hover.y - 3}px`,
                      width: `${inspect.hover.width + 6}px`,
                      height: `${inspect.hover.height + 6}px`,
                    }
                  : undefined
              }
            />
            <div
              class="absolute rounded-[8px] border-2 border-v2-border-border-focus bg-v2-background-bg-accent/5 transition-[left,top,width,height,opacity] duration-medium ease-emphasized-decelerate motion-reduce:transition-none"
              classList={{ "opacity-100": !!inspect.chosen, "opacity-0": !inspect.chosen }}
              style={
                inspect.chosen
                  ? {
                      left: `${inspect.chosen.x - 4}px`,
                      top: `${inspect.chosen.y - 4}px`,
                      width: `${inspect.chosen.width + 8}px`,
                      height: `${inspect.chosen.height + 8}px`,
                    }
                  : undefined
              }
            />
            <For each={notes()}>
              {(note) => {
                const at = () => notePosition(note, inspect.scroll)
                return (
                  <span
                    class="absolute flex size-[22px] -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border-2 border-v2-background-bg-base text-[10.5px] tabular-nums shadow-sm animate-enter [font-weight:600]"
                    classList={{
                      "bg-v2-background-bg-accent text-v2-text-text-on-accent": !note.sent,
                      "bg-v2-background-bg-layer-02 text-v2-text-text-muted": note.sent,
                    }}
                    style={{ left: `${at().x}px`, top: `${at().y}px` }}
                  >
                    {note.number}
                  </span>
                )
              }}
            </For>
          </div>
          <CanvasPebble
            open={pebbleOpen()}
            picked={inspect.picked}
            pending={pending()}
            draft={inspect.draft}
            focusToken={inspect.focusToken}
            onDraft={(value) => setInspect("draft", value)}
            onPin={pinCurrent}
            onSend={sendNotes}
            onRemoveNote={(id) => canvasNotesStore.remove(props.designKey, id)}
            onClose={() => setInspect({ picked: undefined, draft: "", chosen: undefined, hover: undefined })}
          />
          <CanvasContextMenu
            point={inspect.menu}
            hasElement={!!inspect.picked}
            onAddPin={focusPebble}
            onAsk={focusPebble}
            onClose={() => setInspect("menu", undefined)}
          />
        </div>
        <Show when={live}>
          <pre
            ref={code}
            data-slot="canvas-design-code"
            class="size-full overflow-auto whitespace-pre-wrap break-words rounded-[12px] border border-v2-border-border-muted bg-v2-background-bg-layer-01 p-3 font-mono text-[12px] leading-5 text-v2-text-text-base"
            classList={{ hidden: view.mode !== "code" }}
          >
            {props.design.source}
            <Show when={props.design.streaming}>
              <span
                data-slot="canvas-design-caret"
                class="ml-px inline-block h-[1.1em] w-0.5 translate-y-[0.2em] bg-v2-background-bg-accent"
              />
            </Show>
          </pre>
        </Show>
      </div>
    </div>
  )
}
