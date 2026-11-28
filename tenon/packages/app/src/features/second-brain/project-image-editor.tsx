import { ButtonV2 } from "@tenon/ui/v2/button-v2"
import { Icon } from "@tenon/ui/v2/icon"
import { createResource, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/context/language"
import type { ImageFrame } from "./client"
import { clampFrame, frameStyle, MAX_ZOOM, panFrame, type Size, zoomFrame } from "./image-frame"
import { sliderClass } from "./project-rail"

const KEY_STEP = 12

export function ProjectImageEditor(props: {
  shape: "banner" | "square"
  src: string
  frame: ImageFrame
  busy?: boolean
  title?: string
  onFrame: (frame: ImageFrame) => void
  onCancel: () => void
  onSave: () => void
}) {
  const language = useLanguage()
  const [natural] = createResource(() => props.src, naturalSize)
  const [drag, setDrag] = createStore({ active: false, x: 0, y: 0 })
  let area: HTMLDivElement | undefined
  let root: HTMLDivElement | undefined
  const box = (): Size => {
    const rect = area?.getBoundingClientRect()
    return { width: rect?.width ?? 1, height: rect?.height ?? 1 }
  }
  const pan = (dx: number, dy: number) => {
    const size = natural()
    if (size) props.onFrame(panFrame(props.frame, { dx, dy }, box(), size))
  }
  const arrows: Record<string, [number, number]> = {
    ArrowLeft: [-KEY_STEP, 0],
    ArrowRight: [KEY_STEP, 0],
    ArrowUp: [0, -KEY_STEP],
    ArrowDown: [0, KEY_STEP],
  }
  onMount(() => {
    area?.focus({ preventScroll: true })
    const outside = (event: PointerEvent) => {
      if (props.shape === "square" && root && !root.contains(event.target as Node)) props.onCancel()
    }
    document.addEventListener("pointerdown", outside, true)
    onCleanup(() => document.removeEventListener("pointerdown", outside, true))
  })
  const percent = () => ((clampFrame(props.frame).zoom - 1) / (MAX_ZOOM - 1)) * 100

  const surface = (
    <div
      ref={area}
      tabIndex={0}
      role="application"
      aria-label={language.t("secondBrain.project.image.area")}
      data-project-image-area
      classList={{
        "absolute inset-0 touch-none select-none outline-none": true,
        "cursor-grabbing": drag.active,
        "cursor-grab": !drag.active,
      }}
      onPointerDown={(event) => {
        if (event.button !== 0) return
        event.currentTarget.setPointerCapture(event.pointerId)
        setDrag({ active: true, x: event.clientX, y: event.clientY })
      }}
      onPointerMove={(event) => {
        if (!drag.active) return
        pan(event.clientX - drag.x, event.clientY - drag.y)
        setDrag({ x: event.clientX, y: event.clientY })
      }}
      onPointerUp={() => setDrag("active", false)}
      onPointerCancel={() => setDrag("active", false)}
      onKeyDown={(event) => {
        const step = arrows[event.key]
        if (step) {
          event.preventDefault()
          return pan(step[0], step[1])
        }
        if (event.key === "Enter") return props.onSave()
        if (event.key !== "Escape") return
        event.stopPropagation()
        props.onCancel()
      }}
    />
  )

  const zoom = (
    <label class="flex w-[200px] items-center gap-2">
      <Icon name="magnifying-glass" size="small" class="shrink-0 text-v2-icon-icon-muted" />
      <input
        type="range"
        min="1"
        max={String(MAX_ZOOM)}
        step="0.01"
        aria-label={language.t("secondBrain.project.image.zoom")}
        data-project-image-zoom
        value={clampFrame(props.frame).zoom}
        class={sliderClass}
        style={{
          background: `linear-gradient(to right, var(--v2-background-bg-accent) ${percent()}%, var(--v2-background-bg-layer-03) ${percent()}%)`,
        }}
        onInput={(event) => props.onFrame(zoomFrame(props.frame, Number(event.currentTarget.value)))}
      />
    </label>
  )

  const actions = (
    <>
      <ButtonV2 size="small" variant="ghost" disabled={props.busy} onClick={() => props.onCancel()}>
        {language.t("common.cancel")}
      </ButtonV2>
      <ButtonV2
        size="small"
        variant="contrast"
        data-project-image-save
        disabled={props.busy || !natural()}
        onClick={() => props.onSave()}
      >
        {props.busy ? language.t("secondBrain.saving") : language.t("common.save")}
      </ButtonV2>
    </>
  )

  return (
    <Show
      when={props.shape === "square"}
      fallback={
        <div ref={root} data-project-image-editor="banner" class="absolute inset-0 z-10">
          <span
            aria-hidden="true"
            class="pointer-events-none absolute inset-0 rounded-[inherit] shadow-[inset_0_0_0_2px_var(--v2-border-border-focus)]"
          />
          {surface}
          <div class="absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-3 whitespace-nowrap rounded-full bg-v2-background-bg-base py-1 pl-4 pr-1 shadow-[0_0_0_1px_var(--v2-border-border-muted)] animate-enter">
            {zoom}
            <span class="type-meta text-v2-text-text-muted">{language.t("secondBrain.project.image.drag")}</span>
            {actions}
          </div>
        </div>
      }
    >
      <div
        ref={root}
        data-project-image-editor="square"
        class="absolute left-0 top-[calc(100%+8px)] z-30 flex w-[248px] flex-col gap-3 rounded-[24px] bg-v2-background-bg-floating p-4 shadow-[var(--v2-elevation-floating),0_0_0_1px_var(--v2-border-border-muted)] animate-enter"
      >
        <span class="type-section text-v2-text-text-base">{props.title}</span>
        <div class="relative mx-auto size-44 overflow-hidden rounded-[48px] bg-v2-background-bg-layer-01 shadow-[inset_0_0_0_1px_var(--v2-border-border-muted)]">
          <img
            alt=""
            src={props.src}
            draggable={false}
            class="pointer-events-none absolute inset-0 size-full object-cover"
            style={frameStyle(props.frame)}
          />
          {surface}
        </div>
        <div class="flex justify-center">{zoom}</div>
        <div class="flex justify-end gap-1.5">{actions}</div>
      </div>
    </Show>
  )
}

function naturalSize(src: string) {
  return new Promise<Size>((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve({ width: image.naturalWidth || 1, height: image.naturalHeight || 1 })
    image.onerror = () => reject(new Error("image_unreadable"))
    image.src = src
  })
}
