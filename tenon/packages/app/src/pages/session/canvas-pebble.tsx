import { For, Show, createEffect, onCleanup } from "solid-js"
import type { PickedDesignElement } from "@tenon/session-ui/design-inspect"
import { Icon } from "@tenon/ui/v2/icon"
import { useLanguage } from "@/context/language"
import { usePrompt } from "@/context/prompt"
import { submitComposer } from "@/components/prompt-input/reply-bridge"
import type { CanvasNote } from "@/pages/session/canvas-notes"

export function useCanvasNoteSender() {
  const language = useLanguage()
  const prompt = usePrompt()
  return (title: string, sending: readonly CanvasNote[], submit = true) => {
    if (sending.length === 0) return
    const text = [
      language.t("secondBrain.canvas.notes.intro", { title }),
      ...sending.map((note) =>
        note.text
          ? language.t("secondBrain.canvas.notes.line", {
              number: note.number,
              selector: note.selector,
              text: note.text,
              note: note.note,
            })
          : language.t("secondBrain.canvas.notes.lineNoText", {
              number: note.number,
              selector: note.selector,
              note: note.note,
            }),
      ),
    ].join("\n")
    const parts = [...prompt.current()]
    const end = parts.reduce((total, part) => total + ("content" in part ? part.content.length : 0), 0)
    parts.push({ type: "text", content: `\n${text}\n`, start: end, end: end + text.length + 2 })
    prompt.set(parts, end + text.length + 2)
    if (submit) submitComposer()
  }
}

export function CanvasPebble(props: {
  open: boolean
  picked?: PickedDesignElement
  pending: readonly CanvasNote[]
  draft: string
  focusToken?: number
  onDraft: (value: string) => void
  onPin: () => void
  onSend: () => void
  onRemoveNote: (id: string) => void
  onClose: () => void
}) {
  const language = useLanguage()
  let input: HTMLInputElement | undefined

  createEffect(() => {
    const token = props.focusToken
    if (!props.open || token === undefined) return
    queueMicrotask(() => input?.focus())
  })

  const canSend = () => props.draft.trim().length > 0 || props.pending.length > 0

  return (
    <div
      data-slot="canvas-pebble-anchor"
      class="pointer-events-none absolute bottom-5 left-1/2 z-20 w-[min(392px,calc(100%-32px))] -translate-x-1/2 transition-[transform,opacity] duration-medium ease-emphasized-decelerate motion-reduce:transition-none"
      classList={{
        "translate-y-0 scale-100 opacity-100": props.open,
        "translate-y-2.5 scale-[0.96] opacity-0": !props.open,
      }}
    >
      <form
        data-slot="canvas-pebble"
        class="flex w-full flex-col rounded-[24px] bg-v2-background-bg-floating/95 p-2 shadow-[0_0_0_1px_var(--v2-border-border-muted),var(--v2-elevation-raised)] backdrop-blur-md"
        classList={{ "pointer-events-auto": props.open, "pointer-events-none": !props.open }}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
        onSubmit={(event) => {
          event.preventDefault()
          if (canSend()) props.onSend()
        }}
      >
        <div class="flex h-7 items-center justify-between gap-2 pl-1.5 pr-0.5">
          <span class="flex h-6 min-w-0 max-w-[216px] items-center gap-1.5 rounded-full bg-v2-background-bg-accent-container px-2.5 font-mono text-[11px] leading-none text-v2-text-text-on-accent-container">
            <span class="size-1.5 shrink-0 rounded-full bg-v2-background-bg-accent" />
            <span class="truncate">
              {props.picked
                ? props.picked.selector
                : language.t("secondBrain.canvas.notes.ready", { count: props.pending.length })}
            </span>
          </span>
          <div class="flex shrink-0 items-center gap-1">
            <Show when={props.picked}>
              <button
                type="button"
                data-action="canvas-pebble-pin"
                class="flex h-6 items-center gap-1 rounded-full bg-v2-overlay-simple-overlay-hover px-2.5 text-[11.5px] leading-none text-v2-text-text-base [font-weight:500] outline-none transition-[background-color,transform] duration-short ease-standard hover:bg-v2-background-bg-layer-02 active:scale-95 focus-visible:shadow-[inset_0_0_0_2px_var(--v2-border-border-focus)] motion-reduce:transition-none"
                onClick={() => {
                  if (!props.draft.trim()) {
                    input?.focus()
                    return
                  }
                  props.onPin()
                }}
              >
                <Icon name="pin" size="small" />
                <span>{language.t("secondBrain.canvas.notes.pin")}</span>
                <Show when={props.pending.length > 0}>
                  <span class="flex h-[15px] min-w-[15px] items-center justify-center rounded-full bg-v2-background-bg-accent px-1 text-[10px] leading-none tabular-nums text-v2-text-text-on-accent [font-weight:600]">
                    {props.pending.length}
                  </span>
                </Show>
              </button>
            </Show>
            <button
              type="button"
              data-action="canvas-pebble-close"
              aria-label={language.t("secondBrain.canvas.notes.close")}
              class="flex size-6 items-center justify-center rounded-full text-v2-text-text-muted outline-none transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover hover:text-v2-text-text-base focus-visible:shadow-[inset_0_0_0_2px_var(--v2-border-border-focus)] motion-reduce:transition-none"
              onClick={() => props.onClose()}
            >
              <Icon name="close" size="small" />
            </button>
          </div>
        </div>

        <div
          class="grid transition-[grid-template-rows] duration-medium ease-emphasized-decelerate motion-reduce:transition-none"
          classList={{
            "grid-rows-[1fr]": props.pending.length > 0,
            "grid-rows-[0fr]": props.pending.length === 0,
          }}
        >
          <div class="overflow-hidden">
            <div class="flex flex-wrap gap-1.5 px-1.5 pb-0.5 pt-1.5">
              <For each={props.pending}>
                {(note) => (
                  <span class="flex h-[22px] max-w-[176px] items-center gap-1 rounded-full bg-v2-background-bg-layer-01 pl-1 pr-1.5 text-[11px] text-v2-text-text-base shadow-[inset_0_0_0_1px_var(--v2-border-border-muted)] animate-enter">
                    <span class="flex size-[15px] shrink-0 items-center justify-center rounded-full bg-v2-background-bg-accent text-[9.5px] leading-none tabular-nums text-v2-text-text-on-accent [font-weight:600]">
                      {note.number}
                    </span>
                    <span class="truncate font-mono text-[10.5px]">{note.selector}</span>
                    <button
                      type="button"
                      aria-label={language.t("secondBrain.canvas.notes.remove", { number: note.number })}
                      class="flex size-3.5 shrink-0 items-center justify-center rounded-full text-v2-text-text-muted hover:text-v2-text-text-base"
                      onClick={() => props.onRemoveNote(note.id)}
                    >
                      <Icon name="close-small" size="small" />
                    </button>
                  </span>
                )}
              </For>
            </div>
          </div>
        </div>

        <div class="mx-1.5 my-1.5 h-px bg-v2-border-border-muted" />

        <div class="flex h-8 items-center gap-2 pl-2">
          <input
            ref={input}
            data-slot="canvas-pebble-input"
            type="text"
            class="h-8 min-w-0 flex-1 bg-transparent text-[13px] leading-8 text-v2-text-text-base placeholder:text-v2-text-text-muted outline-none"
            value={props.draft}
            placeholder={language.t("secondBrain.canvas.notes.placeholder")}
            aria-label={language.t("secondBrain.canvas.notes.placeholder")}
            onInput={(event) => props.onDraft(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.stopPropagation()
                props.onClose()
              }
            }}
          />
          <button
            type="submit"
            data-action="canvas-pebble-send"
            disabled={!canSend()}
            aria-label={language.t("secondBrain.canvas.notes.sendSingle")}
            class="flex size-8 shrink-0 items-center justify-center rounded-full bg-v2-background-bg-contrast text-v2-text-text-on-contrast outline-none transition-[opacity,transform] duration-short ease-standard active:scale-90 disabled:cursor-default disabled:opacity-30 focus-visible:shadow-[0_0_0_2px_var(--v2-border-border-focus)] motion-reduce:transition-none"
          >
            <Icon name="arrow-up" size="small" />
          </button>
        </div>
      </form>
    </div>
  )
}

export function CanvasContextMenu(props: {
  point?: { x: number; y: number }
  hasElement: boolean
  onAddPin: () => void
  onAsk: () => void
  onOpenFull?: () => void
  onResetView?: () => void
  onClose: () => void
}) {
  const language = useLanguage()

  createEffect(() => {
    if (!props.point) return
    const onDown = () => props.onClose()
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") props.onClose()
    }
    window.addEventListener("pointerdown", onDown)
    window.addEventListener("keydown", onKey)
    onCleanup(() => {
      window.removeEventListener("pointerdown", onDown)
      window.removeEventListener("keydown", onKey)
    })
  })

  const position = () => {
    const point = props.point
    if (!point) return { left: "0px", top: "0px" }
    const maxX = typeof window === "undefined" ? point.x : Math.max(8, window.innerWidth - 208)
    const maxY = typeof window === "undefined" ? point.y : Math.max(8, window.innerHeight - 148)
    return {
      left: `${Math.min(Math.max(8, point.x), maxX)}px`,
      top: `${Math.min(Math.max(8, point.y), maxY)}px`,
    }
  }

  return (
    <Show when={props.point}>
      <div
        role="menu"
        data-slot="canvas-context-menu"
        class="fixed z-30 flex min-w-[196px] origin-top-left flex-col gap-0.5 rounded-[14px] bg-v2-background-bg-floating/95 p-1.5 shadow-[0_0_0_1px_var(--v2-border-border-muted),var(--v2-elevation-raised)] backdrop-blur-md animate-enter"
        style={position()}
        onPointerDown={(event) => event.stopPropagation()}
        onContextMenu={(event) => event.preventDefault()}
      >
        <Show when={props.hasElement}>
          <button
            type="button"
            role="menuitem"
            data-action="canvas-menu-pin"
            class="flex h-[30px] items-center justify-between rounded-[9px] px-2.5 text-left text-[12px] text-v2-text-text-base outline-none transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover focus-visible:bg-v2-overlay-simple-overlay-hover motion-reduce:transition-none"
            onClick={() => {
              props.onClose()
              props.onAddPin()
            }}
          >
            <span>{language.t("secondBrain.canvas.menu.addPin")}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            data-action="canvas-menu-ask"
            class="flex h-[30px] items-center justify-between rounded-[9px] px-2.5 text-left text-[12px] text-v2-text-text-base outline-none transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover focus-visible:bg-v2-overlay-simple-overlay-hover motion-reduce:transition-none"
            onClick={() => {
              props.onClose()
              props.onAsk()
            }}
          >
            <span>{language.t("secondBrain.canvas.menu.ask")}</span>
          </button>
        </Show>
        <Show when={props.onOpenFull}>
          <button
            type="button"
            role="menuitem"
            data-action="canvas-menu-open"
            class="flex h-[30px] items-center justify-between rounded-[9px] px-2.5 text-left text-[12px] text-v2-text-text-base outline-none transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover focus-visible:bg-v2-overlay-simple-overlay-hover motion-reduce:transition-none"
            onClick={() => {
              props.onClose()
              props.onOpenFull?.()
            }}
          >
            <span>{language.t("secondBrain.canvas.menu.open")}</span>
          </button>
        </Show>
        <Show when={props.onResetView}>
          <button
            type="button"
            role="menuitem"
            data-action="canvas-menu-reset"
            class="flex h-[30px] items-center justify-between rounded-[9px] px-2.5 text-left text-[12px] text-v2-text-text-base outline-none transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover focus-visible:bg-v2-overlay-simple-overlay-hover motion-reduce:transition-none"
            onClick={() => {
              props.onClose()
              props.onResetView?.()
            }}
          >
            <span>{language.t("secondBrain.canvas.menu.reset")}</span>
          </button>
        </Show>
      </div>
    </Show>
  )
}
