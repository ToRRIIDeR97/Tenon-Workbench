import { Tooltip as KobalteTooltip } from "@kobalte/core/tooltip"
import {
  createEffect,
  createRoot,
  createSignal,
  createUniqueId,
  For,
  getOwner,
  Match,
  onCleanup,
  onMount,
  Show,
  splitProps,
  Switch,
  type JSX,
} from "solid-js"
import type { ComponentProps } from "solid-js"
import { createStore } from "solid-js/store"
import { tooltipOpenDelay } from "./tooltip-delay"
import "./tooltip-v2.css"

let lastClosedAt: number | undefined
let closeActive: (() => void) | undefined

export interface TooltipV2Props extends Omit<ComponentProps<typeof KobalteTooltip>, "openDelay" | "skipDelayDuration"> {
  value: JSX.Element
  class?: string
  contentClass?: string
  contentStyle?: JSX.CSSProperties
  inactive?: boolean
  forceOpen?: boolean
}

function createTooltip(
  trigger: () => HTMLElement | undefined,
  disabled: () => boolean | undefined,
  forceOpen: () => boolean | undefined,
) {
  let openTimer: ReturnType<typeof setTimeout> | undefined
  let hovered = false
  const [state, setState] = createStore({
    open: false,
    block: false,
    expand: false,
    mounted: false,
  })

  const open = () => !!forceOpen() || state.open

  const cancelOpening = () => {
    if (openTimer === undefined) return
    clearTimeout(openTimer)
    openTimer = undefined
  }

  const close = () => {
    cancelOpening()
    if (!state.open) return
    lastClosedAt = Date.now()
    if (closeActive === close) closeActive = undefined
    setState("open", false)
  }

  const show = () => {
    openTimer = undefined
    if (!hovered || state.block || disabled()) return
    if (closeActive !== close) closeActive?.()
    closeActive = close
    setState({ mounted: true, open: true })
  }

  const inside = () => {
    const active = document.activeElement
    const ref = trigger()
    if (!ref || !active) return false
    return ref.contains(active)
  }

  const hasExpanded = () => !!trigger()?.querySelector('[aria-expanded="true"], [data-expanded]')

  const drop = (expand = hasExpanded()) => {
    setState("expand", expand)
    if (expand) return
    if (trigger()?.matches(":hover")) return
    if (inside()) return
    setState("block", false)
  }

  const sync = () => {
    const expand = hasExpanded()
    setState("expand", expand)
    if (expand) {
      setState("block", true)
      close()
      return true
    }
    drop(false)
    return false
  }

  const arm = () => {
    setState("block", true)
    close()
  }

  const enter = (event: PointerEvent) => {
    if (event.pointerType === "touch") return
    hovered = true
    if (sync() || state.block || disabled() || state.open || openTimer !== undefined) return
    const delay = tooltipOpenDelay(lastClosedAt, Date.now())
    if (delay === 0) return show()
    openTimer = setTimeout(show, delay)
  }

  const leave = (event: PointerEvent) => {
    if (event.pointerType === "touch") return
    hovered = false
    close()
    drop()
  }

  createEffect(() => {
    if (forceOpen()) setState("mounted", true)
  })

  createEffect(() => {
    if (!state.open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") close()
    }
    const onScroll = (event: Event) => {
      const ref = trigger()
      if (event.target instanceof Node && ref && event.target.contains(ref)) close()
    }
    document.addEventListener("keydown", onKeyDown, true)
    window.addEventListener("scroll", onScroll, { capture: true })
    onCleanup(() => {
      document.removeEventListener("keydown", onKeyDown, true)
      window.removeEventListener("scroll", onScroll, { capture: true })
    })
  })

  onCleanup(() => {
    cancelOpening()
    if (closeActive === close) closeActive = undefined
  })

  return { state, open, close, drop, sync, arm, enter, leave, hovered: () => hovered }
}

type Tooltip = ReturnType<typeof createTooltip>

function TooltipFloating(props: {
  tooltip: Tooltip
  trigger: () => HTMLElement | undefined
  id: string
  value: JSX.Element
  options: Omit<TooltipV2Props, "value" | "children" | "class" | "inactive">
}) {
  const [local, others] = splitProps(props.options, [
    "contentClass",
    "contentStyle",
    "forceOpen",
    "ignoreSafeArea",
  ])
  return (
    <KobalteTooltip
      gutter={4}
      {...others}
      closeDelay={0}
      ignoreSafeArea={local.ignoreSafeArea ?? true}
      getAnchorRect={() => props.trigger()?.getBoundingClientRect()}
      open={props.tooltip.open()}
      onOpenChange={(next) => {
        if (next || local.forceOpen || props.tooltip.hovered()) return
        props.tooltip.close()
      }}
    >
      <KobalteTooltip.Portal>
        <KobalteTooltip.Content
          id={props.id}
          ref={(el) => {
            const theme = props.trigger()?.closest("[data-theme]")?.getAttribute("data-theme")
            if (theme) el.setAttribute("data-theme", theme)
          }}
          data-component="tooltip-v2"
          data-placement={props.options.placement}
          data-force-open={local.forceOpen}
          class={local.contentClass}
          style={local.contentStyle}
          onPointerDownOutside={(event) => event.preventDefault()}
        >
          {props.value}
        </KobalteTooltip.Content>
      </KobalteTooltip.Portal>
    </KobalteTooltip>
  )
}

export function TooltipV2(props: TooltipV2Props) {
  let ref: HTMLDivElement | undefined
  const contentId = `tooltip-v2-${createUniqueId()}`
  const [local, others] = splitProps(props, ["children", "class", "inactive", "value"])
  const tooltip = createTooltip(
    () => ref,
    () => others.disabled,
    () => others.forceOpen,
  )

  return (
    <Switch>
      <Match when={local.inactive}>{local.children}</Match>
      <Match when={true}>
        <div
          ref={ref}
          data-component="tooltip-v2-trigger"
          class={local.class}
          aria-describedby={tooltip.open() ? contentId : undefined}
          onPointerEnter={tooltip.enter}
          onPointerLeave={tooltip.leave}
          onFocusIn={() => tooltip.sync()}
          on:pointerdown={{ handleEvent: tooltip.arm, capture: true }}
          on:keydown={{
            handleEvent: (event: KeyboardEvent) => {
              if (event.key === "Enter" || event.key === " ") tooltip.arm()
            },
            capture: true,
          }}
          onKeyDown={(event: KeyboardEvent) => {
            if (event.key === "Escape") tooltip.close()
          }}
          onFocusOut={() => requestAnimationFrame(() => tooltip.drop())}
        >
          {local.children}
        </div>
        <Show when={tooltip.state.mounted}>
          <TooltipFloating
            tooltip={tooltip}
            trigger={() => ref}
            id={contentId}
            value={local.value}
            options={others}
          />
        </Show>
      </Match>
    </Switch>
  )
}

const TRIGGER = '[data-component="tooltip-v2-trigger"]'

type Hosted = { trigger: HTMLElement; tooltip: Tooltip; id: string; value: () => string; dispose: () => void }

export function TooltipV2Host(props: {
  root: () => HTMLElement | undefined
  options?: (trigger: HTMLElement) => Omit<TooltipV2Props, "value" | "children" | "class" | "inactive">
}) {
  const owner = getOwner()
  const [hosted, setHosted] = createSignal<ReadonlyArray<Hosted>>([])
  const known = new Map<HTMLElement, Hosted>()
  const text = (trigger: HTMLElement) => {
    const value: unknown = Reflect.get(trigger, "tenonTooltip")
    return typeof value === "string" ? value : ""
  }

  const host = (trigger: HTMLElement) => {
    const existing = known.get(trigger)
    if (existing) return existing
    const item = createRoot((dispose) => {
      const id = `tooltip-v2-${createUniqueId()}`
      const [value, setValue] = createSignal(text(trigger))
      const tooltip = createTooltip(
        () => trigger,
        () => false,
        () => false,
      )
      createEffect(() => {
        if (tooltip.open()) {
          setValue(text(trigger))
          trigger.setAttribute("aria-describedby", id)
          return
        }
        trigger.removeAttribute("aria-describedby")
      })
      return { trigger, tooltip, id, value, dispose }
    }, owner)
    known.set(trigger, item)
    setHosted((list) => [...list, item])
    return item
  }

  const triggerOf = (target: EventTarget | null) => {
    const root = props.root()
    if (!root || !(target instanceof Element)) return undefined
    const trigger = target.closest<HTMLElement>(TRIGGER)
    return trigger && root.contains(trigger) ? trigger : undefined
  }

  const crossing = (event: PointerEvent) => {
    const trigger = triggerOf(event.target)
    if (!trigger) return undefined
    if (event.relatedTarget instanceof Node && trigger.contains(event.relatedTarget)) return undefined
    return trigger
  }

  onMount(() => {
    const root = props.root()
    if (!root) return
    const over = (event: PointerEvent) => {
      const trigger = crossing(event)
      if (trigger) host(trigger).tooltip.enter(event)
    }
    const out = (event: PointerEvent) => {
      const trigger = crossing(event)
      if (trigger) known.get(trigger)?.tooltip.leave(event)
    }
    const focusIn = (event: FocusEvent) => {
      const trigger = triggerOf(event.target)
      if (trigger) host(trigger).tooltip.sync()
    }
    const focusOut = (event: FocusEvent) => {
      const trigger = triggerOf(event.target)
      const item = trigger && known.get(trigger)
      if (item) requestAnimationFrame(() => item.tooltip.drop())
    }
    const press = (event: PointerEvent) => {
      const trigger = triggerOf(event.target)
      if (trigger) host(trigger).tooltip.arm()
    }
    const keyCapture = (event: KeyboardEvent) => {
      const trigger = triggerOf(event.target)
      if (trigger && (event.key === "Enter" || event.key === " ")) host(trigger).tooltip.arm()
    }
    const key = (event: KeyboardEvent) => {
      const trigger = triggerOf(event.target)
      if (trigger && event.key === "Escape") known.get(trigger)?.tooltip.close()
    }
    const observer = new MutationObserver(() => {
      const gone = [...known.values()].filter((item) => !item.trigger.isConnected)
      if (gone.length === 0) return
      for (const item of gone) {
        item.tooltip.close()
        item.dispose()
        known.delete(item.trigger)
      }
      setHosted((list) => list.filter((item) => !gone.includes(item)))
    })
    root.addEventListener("pointerover", over)
    root.addEventListener("pointerout", out)
    root.addEventListener("focusin", focusIn)
    root.addEventListener("focusout", focusOut)
    root.addEventListener("pointerdown", press, true)
    root.addEventListener("keydown", keyCapture, true)
    root.addEventListener("keydown", key)
    observer.observe(root, { childList: true, subtree: true })
    onCleanup(() => {
      root.removeEventListener("pointerover", over)
      root.removeEventListener("pointerout", out)
      root.removeEventListener("focusin", focusIn)
      root.removeEventListener("focusout", focusOut)
      root.removeEventListener("pointerdown", press, true)
      root.removeEventListener("keydown", keyCapture, true)
      root.removeEventListener("keydown", key)
      observer.disconnect()
      for (const item of known.values()) item.dispose()
      known.clear()
    })
  })

  return (
    <For each={hosted()}>
      {(item) => (
        <Show when={item.tooltip.state.mounted}>
          <TooltipFloating
            tooltip={item.tooltip}
            trigger={() => item.trigger}
            id={item.id}
            value={item.value()}
            options={props.options?.(item.trigger) ?? {}}
          />
        </Show>
      )}
    </For>
  )
}

export interface PathTooltipProps extends Omit<TooltipV2Props, "value"> {
  name: JSX.Element
  path: string
}

export function PathTooltip(props: PathTooltipProps) {
  const [local, others] = splitProps(props, ["name", "path"])
  return (
    <TooltipV2
      {...others}
      value={
        <div data-slot="tooltip-v2-path">
          <span data-slot="tooltip-v2-path-name">{local.name}</span>
          <span data-slot="tooltip-v2-path-value">{local.path}</span>
        </div>
      }
    />
  )
}
