import { For, Show, createEffect, createMemo, on, onCleanup, onMount, untrack } from "solid-js"
import { createStore } from "solid-js/store"
import { designTooLarge, type CanvasDesign } from "@tenon/session-ui/design-fence"
import {
  designInspectContextMenu,
  designInspectDoubleClick,
  designInspectHover,
  designInspectPanStart,
  designInspectWheel,
  pickedDesignElement,
  type PickedDesignElement,
  type Rect,
} from "@tenon/session-ui/design-inspect"
import { ButtonV2 } from "@tenon/ui/v2/button-v2"
import { IconButtonV2 } from "@tenon/ui/v2/icon-button-v2"
import { motionDuration, prefersReducedMotion } from "@tenon/ui/v2/motion"
import { TooltipV2 } from "@tenon/ui/v2/tooltip-v2"
import { useLanguage } from "@/context/language"
import {
  ARTBOARD,
  blendCamera,
  boardCamera,
  boardColumns,
  boardLayout,
  cssEasing,
  zoomAt,
  type Camera,
} from "@/pages/session/board-camera"
import { canvasNotesStore, notePosition } from "@/pages/session/canvas-notes"
import { CanvasContextMenu, CanvasPebble, useCanvasNoteSender } from "@/pages/session/canvas-pebble"
import { DesignFrame, LiveDesignFrame } from "@/pages/session/live-design-frame"

const DRAG_THRESHOLD = 4
const ZOOM_STEP = 1.25
const KEY_PAN = 48
const LABEL_GAP = 8

const sameCamera = (a: Camera, b: Camera) =>
  Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) < 0.5 && Math.abs(a.scale - b.scale) < 0.0005

export function DesignBoard(props: {
  keys: string[]
  design: (key: string) => CanvasDesign | undefined
  title: (design: CanvasDesign) => string
  onOpen: (key: string) => void
  onUse: (design: CanvasDesign) => void
}) {
  const language = useLanguage()
  const sendToComposer = useCanvasNoteSender()
  const [view, setView] = createStore({
    camera: { x: 0, y: 0, scale: 1 },
    size: { width: 0, height: 0 },
    follow: true,
    placed: false,
    moving: false,
    panning: false,
    space: false,
  })
  const [selection, setSelection] = createStore({
    key: undefined as string | undefined,
    picked: undefined as PickedDesignElement | undefined,
    hoverKey: undefined as string | undefined,
    hover: undefined as Rect | undefined,
    draft: "",
    focusToken: 0,
    menu: undefined as { x: number; y: number; key?: string } | undefined,
  })
  const columns = createMemo(() => boardColumns(props.keys.length, view.size))
  const layout = createMemo(() => boardLayout(props.keys.length, { columns: columns() }))
  const drawingKey = createMemo(() => props.keys.findLast((key) => props.design(key)?.streaming))
  const drawing = createMemo(() => {
    const key = drawingKey()
    return key === undefined ? undefined : props.keys.indexOf(key)
  })
  const target = createMemo(
    () => boardCamera({ layout: layout(), drawing: drawing(), viewport: view.size }),
    { x: 0, y: 0, scale: 1 },
    { equals: sameCamera },
  )
  const motion = { frame: 0 }
  let viewport!: HTMLDivElement

  const stop = () => {
    cancelAnimationFrame(motion.frame)
    setView("moving", false)
  }
  const place = (camera: Camera) => {
    stop()
    setView("camera", camera)
  }
  const glide = (camera: Camera) => {
    if (!view.placed || prefersReducedMotion()) {
      setView("placed", true)
      place(camera)
      return
    }
    stop()
    const from = { ...view.camera }
    const start = performance.now()
    const duration = motionDuration("long")
    const ease = cssEasing(
      getComputedStyle(document.documentElement).getPropertyValue("--v2-ease-emphasized-decelerate"),
    )
    const step = (now: number) => {
      const progress = Math.min(1, (now - start) / duration)
      setView("camera", blendCamera(from, camera, ease(progress)))
      if (progress < 1) {
        motion.frame = requestAnimationFrame(step)
        return
      }
      setView("moving", false)
    }
    setView("moving", true)
    motion.frame = requestAnimationFrame(step)
  }
  const steer = (camera: Camera) => {
    setView("follow", false)
    setView("placed", true)
    place(camera)
  }
  const centre = () => ({ x: view.size.width / 2, y: view.size.height / 2 })
  const zoom = (factor: number) => steer(zoomAt(view.camera, factor, centre()))
  const fitAll = () => {
    setView("follow", false)
    glide(boardCamera({ layout: layout(), viewport: view.size }))
  }

  const activeKey = () => selection.key ?? props.keys.find((key) => canvasNotesStore.pending(key).length > 0)
  const pending = () => {
    const key = activeKey()
    return key ? canvasNotesStore.pending(key) : []
  }
  const focusPebble = () => setSelection("focusToken", (count) => count + 1)
  const clearSelection = () =>
    setSelection({ key: undefined, picked: undefined, hoverKey: undefined, hover: undefined, draft: "" })

  const pinCurrent = () => {
    if (!selection.key || !selection.picked) return
    const id = canvasNotesStore.add(selection.key, selection.picked, selection.draft)
    if (id) setSelection("draft", "")
  }
  const sendNotes = () => {
    const key = activeKey()
    if (!key) return
    if (selection.key === key && selection.picked && selection.draft.trim())
      canvasNotesStore.add(key, selection.picked, selection.draft)
    const sending = canvasNotesStore.send(key)
    if (sending.length === 0) return
    const design = props.design(key)
    sendToComposer(design ? props.title(design) : language.t("secondBrain.canvas.untitled"), sending)
    clearSelection()
  }

  createEffect(
    on(
      drawingKey,
      (key, previous) => {
        if (key !== undefined && key !== previous) setView("follow", true)
      },
      { defer: true },
    ),
  )
  createEffect(() => {
    const camera = target()
    if (!view.follow || view.size.width === 0) return
    untrack(() => glide(camera))
  })

  const press = { active: false, id: -1, x: 0, y: 0, moved: false, dragged: false }
  const startPan = (x: number, y: number, pointerId = -1) => {
    press.active = true
    press.id = pointerId
    press.x = x
    press.y = y
    press.moved = false
    setView("panning", true)
  }
  const endPan = (pointerId?: number) => {
    if (!press.active) return
    press.dragged = press.moved
    press.active = false
    press.id = -1
    setView("panning", false)
    if (pointerId !== undefined && viewport.hasPointerCapture(pointerId)) viewport.releasePointerCapture(pointerId)
  }

  onMount(() => {
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect
      if (rect) setView("size", { width: rect.width, height: rect.height })
    })
    observer.observe(viewport)
    const wheel = (event: WheelEvent) => {
      event.preventDefault()
      const box = viewport.getBoundingClientRect()
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : 1)
      const factor = Math.exp(-delta * (event.ctrlKey ? 0.01 : 0.0015))
      steer(zoomAt(view.camera, factor, { x: event.clientX - box.left, y: event.clientY - box.top }))
    }
    viewport.addEventListener("wheel", wheel, { passive: false })
    const click = (event: MouseEvent) => {
      if (!press.dragged) return
      press.dragged = false
      event.stopPropagation()
      event.preventDefault()
    }
    viewport.addEventListener("click", click, true)
    const auxclick = (event: MouseEvent) => {
      if (event.button === 1) event.preventDefault()
    }
    viewport.addEventListener("auxclick", auxclick)
    const windowMove = (event: PointerEvent) => {
      if (!press.active) return
      if (press.id !== -1 && event.pointerId !== press.id) return
      const dx = event.clientX - press.x
      const dy = event.clientY - press.y
      if (!press.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return
      if (!press.moved && press.id !== -1 && viewport.isConnected) {
        try {
          viewport.setPointerCapture(press.id)
        } catch {}
      }
      press.moved = true
      press.x = event.clientX
      press.y = event.clientY
      steer({ ...view.camera, x: view.camera.x + dx, y: view.camera.y + dy })
    }
    const windowUp = (event: PointerEvent) => {
      if (!press.active) return
      if (press.id !== -1 && event.pointerId !== press.id) return
      endPan(event.pointerId)
    }
    window.addEventListener("pointermove", windowMove)
    window.addEventListener("pointerup", windowUp)
    window.addEventListener("pointercancel", windowUp)
    const isTyping = (target: EventTarget | null) =>
      target instanceof HTMLElement &&
      (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
    const windowKeyDown = (event: KeyboardEvent) => {
      if (event.code === "Space" && !isTyping(event.target)) {
        setView("space", true)
        return
      }
      if (event.key === "Escape") {
        setSelection("menu", undefined)
        if (!isTyping(event.target)) clearSelection()
      }
    }
    const windowKeyUp = (event: KeyboardEvent) => {
      if (event.code === "Space") setView("space", false)
    }
    window.addEventListener("keydown", windowKeyDown)
    window.addEventListener("keyup", windowKeyUp)
    const key = (event: KeyboardEvent) => {
      if (event.target !== viewport) return
      const actions: Record<string, () => void> = {
        "+": () => zoom(ZOOM_STEP),
        "=": () => zoom(ZOOM_STEP),
        "-": () => zoom(1 / ZOOM_STEP),
        _: () => zoom(1 / ZOOM_STEP),
        "0": fitAll,
        ArrowLeft: () => steer({ ...view.camera, x: view.camera.x + KEY_PAN }),
        ArrowRight: () => steer({ ...view.camera, x: view.camera.x - KEY_PAN }),
        ArrowUp: () => steer({ ...view.camera, y: view.camera.y + KEY_PAN }),
        ArrowDown: () => steer({ ...view.camera, y: view.camera.y - KEY_PAN }),
      }
      const action = actions[event.key]
      if (!action) return
      event.preventDefault()
      event.stopPropagation()
      action()
    }
    viewport.addEventListener("keydown", key)
    onCleanup(() => {
      observer.disconnect()
      viewport.removeEventListener("wheel", wheel)
      viewport.removeEventListener("click", click, true)
      viewport.removeEventListener("auxclick", auxclick)
      viewport.removeEventListener("keydown", key)
      window.removeEventListener("pointermove", windowMove)
      window.removeEventListener("pointerup", windowUp)
      window.removeEventListener("pointercancel", windowUp)
      window.removeEventListener("keydown", windowKeyDown)
      window.removeEventListener("keyup", windowKeyUp)
      stop()
    })
  })

  const letter = (index: number) => (index < 26 ? String.fromCharCode(65 + index) : String(index + 1))
  const screen = (index: number) => {
    const rect = layout()[index]
    if (!rect) return { x: 0, y: 0, width: 0 }
    return {
      x: rect.x * view.camera.scale + view.camera.x,
      y: rect.y * view.camera.scale + view.camera.y,
      width: rect.width * view.camera.scale,
    }
  }

  const handleArtboardInspect = (key: string, rect: { x: number; y: number }, data: unknown) => {
    const pan = designInspectPanStart(data)
    if (pan) {
      const box = viewport.getBoundingClientRect()
      const clientX = box.left + (rect.x + pan.x) * view.camera.scale + view.camera.x
      const clientY = box.top + (rect.y + pan.y) * view.camera.scale + view.camera.y
      startPan(clientX, clientY)
      return
    }
    const wheel = designInspectWheel(data)
    if (wheel) {
      const delta = wheel.deltaY * (wheel.deltaMode === 1 ? 16 : 1)
      const factor = Math.exp(-delta * (wheel.ctrlKey ? 0.01 : 0.0015))
      const x = (rect.x + wheel.point.x) * view.camera.scale + view.camera.x
      const y = (rect.y + wheel.point.y) * view.camera.scale + view.camera.y
      steer(zoomAt(view.camera, factor, { x, y }))
      return
    }
    if (designInspectDoubleClick(data)) {
      props.onOpen(key)
      return
    }
    const context = designInspectContextMenu(data)
    if (context) {
      const box = viewport.getBoundingClientRect()
      const clientX = box.left + (rect.x + context.point.x) * view.camera.scale + view.camera.x
      const clientY = box.top + (rect.y + context.point.y) * view.camera.scale + view.camera.y
      setSelection({
        key,
        picked: context.element,
        hoverKey: undefined,
        hover: undefined,
        menu: { x: clientX, y: clientY, key },
      })
      return
    }
    const picked = pickedDesignElement(data)
    if (picked) {
      setSelection({
        key,
        picked,
        draft: "",
        hoverKey: undefined,
        hover: undefined,
        menu: undefined,
      })
      focusPebble()
      return
    }
    const hover = designInspectHover(data)
    if (hover !== undefined) setSelection({ hoverKey: hover ? key : undefined, hover: hover ?? undefined })
  }

  return (
    <div class="flex h-full min-h-0 flex-col">
      <div class="flex shrink-0 items-center justify-end px-3 pb-2">
        <div class="flex items-center gap-0.5 rounded-full bg-v2-background-bg-layer-01 p-0.5 shadow-[inset_0_0_0_1px_var(--v2-border-border-muted)]">
          <TooltipV2 placement="bottom" value={language.t("secondBrain.canvas.zoomOut")}>
            <IconButtonV2
              icon={<span aria-hidden="true">−</span>}
              size="small"
              variant="ghost-muted"
              aria-label={language.t("secondBrain.canvas.zoomOut")}
              onClick={() => zoom(1 / ZOOM_STEP)}
            />
          </TooltipV2>
          <TooltipV2 placement="bottom" value={language.t("secondBrain.canvas.fitAll")}>
            <button
              type="button"
              data-slot="board-zoom"
              class="h-7 min-w-12 rounded-full px-2 type-control tabular-nums text-v2-text-text-base outline-none transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover focus-visible:shadow-[inset_0_0_0_2px_var(--v2-border-border-focus)] motion-reduce:transition-none"
              aria-label={language.t("secondBrain.canvas.fitAllZoom", {
                percent: Math.round(view.camera.scale * 100),
              })}
              onClick={fitAll}
            >
              {`${Math.round(view.camera.scale * 100)}%`}
            </button>
          </TooltipV2>
          <TooltipV2 placement="bottom" value={language.t("secondBrain.canvas.zoomIn")}>
            <IconButtonV2
              icon={<span aria-hidden="true">+</span>}
              size="small"
              variant="ghost-muted"
              aria-label={language.t("secondBrain.canvas.zoomIn")}
              onClick={() => zoom(ZOOM_STEP)}
            />
          </TooltipV2>
        </div>
      </div>
      <div class="min-h-0 flex-1 px-3 pb-3">
        <div
          ref={viewport}
          data-slot="design-board"
          data-following={view.follow ? "" : undefined}
          data-camera-moving={view.moving ? "" : undefined}
          role="region"
          aria-label={language.t("secondBrain.canvas.board")}
          tabIndex={0}
          class="relative size-full touch-none select-none overflow-hidden rounded-[12px] bg-v2-background-bg-layer-01 shadow-[inset_0_0_0_1px_var(--v2-border-border-muted)] outline-none focus-visible:shadow-[inset_0_0_0_2px_var(--v2-border-border-focus)]"
          classList={{ "cursor-grabbing": view.panning, "cursor-grab": view.space && !view.panning }}
          style={{
            "background-image": "radial-gradient(var(--v2-border-border-muted) 1px, transparent 1.5px)",
            "background-size": "20px 20px",
            "background-position": `${view.camera.x}px ${view.camera.y}px`,
          }}
          onPointerDown={(event) => {
            setSelection("menu", undefined)
            if (event.button === 1 || (event.button === 0 && view.space)) {
              event.preventDefault()
              startPan(event.clientX, event.clientY, event.pointerId)
              return
            }
            if (event.button === 0 && event.target === viewport) clearSelection()
          }}
          onContextMenu={(event) => {
            event.preventDefault()
            setSelection("menu", { x: event.clientX, y: event.clientY })
          }}
        >
          <div
            data-slot="design-board-world"
            class="absolute left-0 top-0 origin-top-left"
            style={{
              transform: `translate(${view.camera.x}px, ${view.camera.y}px) scale(${view.camera.scale})`,
              "--board-scale": String(view.camera.scale),
            }}
          >
            <For each={props.keys}>
              {(key, index) => (
                <Show when={props.design(key)}>
                  {(design) => {
                    const rect = () => layout()[index()] ?? { x: 0, y: 0, ...ARTBOARD }
                    return (
                      <BoardArtboard
                        boardKey={key}
                        design={design()}
                        title={props.title(design())}
                        rect={rect()}
                        label={language.t("secondBrain.canvas.view", { title: props.title(design()) })}
                        panning={view.panning || view.space}
                        hover={selection.hoverKey === key ? selection.hover : undefined}
                        chosen={selection.key === key ? selection.picked?.rect : undefined}
                        onInspect={(data) => handleArtboardInspect(key, rect(), data)}
                        onOpen={() => props.onOpen(key)}
                      />
                    )
                  }}
                </Show>
              )}
            </For>
          </div>
          <div class="pointer-events-none absolute inset-0">
            <For each={props.keys}>
              {(key, index) => (
                <Show when={props.design(key)}>
                  {(design) => (
                    <BoardLabel
                      boardKey={key}
                      title={language.t("secondBrain.canvas.boardTitle", {
                        letter: letter(index()),
                        title: props.title(design()),
                      })}
                      streaming={!!design().streaming}
                      x={screen(index()).x}
                      y={screen(index()).y}
                      width={screen(index()).width}
                      onOpen={() => props.onOpen(key)}
                      onUse={() => props.onUse(design())}
                    />
                  )}
                </Show>
              )}
            </For>
          </div>
          <CanvasPebble
            open={!!selection.picked || pending().length > 0}
            picked={selection.picked}
            pending={pending()}
            draft={selection.draft}
            focusToken={selection.focusToken}
            onDraft={(value) => setSelection("draft", value)}
            onPin={pinCurrent}
            onSend={sendNotes}
            onRemoveNote={(id) => {
              const key = activeKey()
              if (key) canvasNotesStore.remove(key, id)
            }}
            onClose={clearSelection}
          />
          <CanvasContextMenu
            point={selection.menu}
            hasElement={!!selection.picked}
            onAddPin={focusPebble}
            onAsk={focusPebble}
            onOpenFull={selection.menu?.key ? () => props.onOpen(selection.menu!.key!) : undefined}
            onResetView={fitAll}
            onClose={() => setSelection("menu", undefined)}
          />
        </div>
      </div>
    </div>
  )
}

function BoardArtboard(props: {
  boardKey: string
  design: CanvasDesign
  title: string
  rect: { x: number; y: number; width: number; height: number }
  label: string
  panning: boolean
  hover?: Rect
  chosen?: Rect
  onInspect: (data: unknown) => void
  onOpen: () => void
}) {
  const live = untrack(() => !!props.design.streaming)
  const large = createMemo(() => designTooLarge(props.design.source))
  const interactive = () => !props.design.streaming && !large() && !props.panning
  const notes = () => canvasNotesStore.list(props.boardKey)
  return (
    <div
      role="button"
      tabIndex={0}
      data-board-drawing={props.design.streaming ? "" : undefined}
      aria-label={props.label}
      class="absolute block overflow-hidden bg-v2-background-bg-layer-02 p-0 outline-none [border-radius:calc(8px/var(--board-scale))] shadow-[0_0_0_calc(1px/var(--board-scale))_var(--v2-border-border-muted)] focus-visible:[outline:calc(2px/var(--board-scale))_solid_var(--v2-border-border-focus)] data-[board-drawing]:[outline:calc(2px/var(--board-scale))_solid_var(--v2-background-bg-accent)] data-[board-drawing]:[outline-offset:calc(4px/var(--board-scale))]"
      style={{
        left: `${props.rect.x}px`,
        top: `${props.rect.y}px`,
        width: `${props.rect.width}px`,
        height: `${props.rect.height}px`,
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) props.onOpen()
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault()
          props.onOpen()
        }
      }}
    >
      <Show
        when={live && !large()}
        fallback={
          <DesignFrame
            design={props.design}
            title={props.title}
            class={interactive() ? "block size-full border-0" : "pointer-events-none block size-full border-0"}
            inspect={!props.design.streaming}
            board
            onInspect={props.onInspect}
            preview
          />
        }
      >
        <LiveDesignFrame
          design={props.design}
          title={props.title}
          class={interactive() ? "block size-full border-0" : "pointer-events-none block size-full border-0"}
          inspect={!props.design.streaming}
          board
          onInspect={props.onInspect}
        />
      </Show>
      <div class="pointer-events-none absolute inset-0">
        <div
          class="absolute rounded-[8px] border-[1.5px] border-v2-border-border-focus/50 transition-[left,top,width,height,opacity] duration-short ease-emphasized-decelerate motion-reduce:transition-none"
          classList={{ "opacity-100": !!props.hover, "opacity-0": !props.hover }}
          style={
            props.hover
              ? {
                  left: `${props.hover.x - 3}px`,
                  top: `${props.hover.y - 3}px`,
                  width: `${props.hover.width + 6}px`,
                  height: `${props.hover.height + 6}px`,
                }
              : undefined
          }
        />
        <div
          class="absolute rounded-[8px] border-2 border-v2-border-border-focus bg-v2-background-bg-accent/5 transition-[left,top,width,height,opacity] duration-medium ease-emphasized-decelerate motion-reduce:transition-none"
          classList={{ "opacity-100": !!props.chosen, "opacity-0": !props.chosen }}
          style={
            props.chosen
              ? {
                  left: `${props.chosen.x - 4}px`,
                  top: `${props.chosen.y - 4}px`,
                  width: `${props.chosen.width + 8}px`,
                  height: `${props.chosen.height + 8}px`,
                }
              : undefined
          }
        />
        <For each={notes()}>
          {(note) => {
            const at = () => notePosition(note, { x: 0, y: 0 })
            return (
              <span
                class="absolute flex items-center justify-center rounded-full border-2 border-v2-background-bg-base tabular-nums shadow-sm animate-enter [font-weight:600]"
                classList={{
                  "bg-v2-background-bg-accent text-v2-text-text-on-accent": !note.sent,
                  "bg-v2-background-bg-layer-02 text-v2-text-text-muted": note.sent,
                }}
                style={{
                  left: `${at().x}px`,
                  top: `${at().y}px`,
                  width: "calc(22px / var(--board-scale))",
                  height: "calc(22px / var(--board-scale))",
                  "font-size": "calc(10.5px / var(--board-scale))",
                  transform: "translate(-50%, -50%)",
                }}
              >
                {note.number}
              </span>
            )
          }}
        </For>
      </div>
    </div>
  )
}

function BoardLabel(props: {
  boardKey: string
  title: string
  streaming: boolean
  x: number
  y: number
  width: number
  onOpen: () => void
  onUse: () => void
}) {
  const language = useLanguage()
  const [size, setSize] = createStore({ title: 0, use: 0, done: 0 })
  let title!: HTMLButtonElement
  let use!: HTMLSpanElement
  let done!: HTMLSpanElement
  const measure = () =>
    setSize({
      title: title.scrollWidth || size.title,
      use: use.offsetWidth || size.use,
      done: done.offsetWidth || size.done,
    })
  onMount(() => {
    const observer = new ResizeObserver(measure)
    observer.observe(title)
    observer.observe(use)
    observer.observe(done)
    void document.fonts?.ready.then(measure)
    onCleanup(() => observer.disconnect())
  })
  createEffect(on(() => props.title, measure, { defer: true }))
  const showUse = () =>
    !props.streaming && size.title > 0 && size.use > 0 && props.width >= size.title + LABEL_GAP + size.use
  const showDone = () =>
    showUse() && size.done > 0 && props.width >= size.title + LABEL_GAP + size.use + LABEL_GAP + size.done
  return (
    <div
      data-slot="board-label"
      data-board-key={props.boardKey}
      class="absolute left-0 top-0 flex h-5 items-center gap-2 pb-0.5 text-[12px] leading-4"
      style={{
        transform: `translate(${props.x}px, calc(${props.y}px - 100%))`,
        width: `${props.width}px`,
      }}
    >
      <button
        ref={title}
        type="button"
        data-slot="board-label-title"
        class="pointer-events-auto min-w-0 truncate bg-transparent p-0 text-left text-v2-text-text-base [font-weight:500] outline-none hover:underline focus-visible:underline"
        onPointerDown={(event) => event.stopPropagation()}
        onClick={() => props.onOpen()}
      >
        {props.title}
      </button>
      <Show when={props.streaming}>
        <span class="shrink-0 text-v2-text-text-muted">{language.t("secondBrain.canvas.drawingCard")}</span>
      </Show>
      <span
        ref={done}
        aria-hidden={showDone() ? undefined : "true"}
        class="shrink-0 text-v2-text-text-muted"
        classList={{ "invisible absolute": !showDone() }}
      >
        {language.t("secondBrain.canvas.done")}
      </span>
      <span
        ref={use}
        data-slot="board-label-use"
        class="ml-auto flex shrink-0"
        classList={{ "invisible absolute": !showUse() }}
        aria-hidden={showUse() ? undefined : "true"}
      >
        <ButtonV2
          size="small"
          variant="ghost"
          class="h-5"
          classList={{ "pointer-events-auto": showUse() }}
          tabIndex={showUse() ? undefined : -1}
          onPointerDown={(event: PointerEvent) => event.stopPropagation()}
          onClick={() => props.onUse()}
        >
          {language.t("secondBrain.canvas.use")}
        </ButtonV2>
      </span>
    </div>
  )
}
