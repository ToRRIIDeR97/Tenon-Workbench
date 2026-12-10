import { Tooltip as KobalteTooltip } from "@kobalte/core/tooltip"
import { createEffect, createUniqueId, Match, onCleanup, Show, splitProps, Switch, type JSX } from "solid-js"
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

export function TooltipV2(props: TooltipV2Props) {
  let ref: HTMLDivElement | undefined
  let openTimer: ReturnType<typeof setTimeout> | undefined
  let hovered = false
  const contentId = `tooltip-v2-${createUniqueId()}`
  const [state, setState] = createStore({
    open: false,
    block: false,
    expand: false,
    mounted: false,
  })
  const [local, others] = splitProps(props, [
    "children",
    "class",
    "contentClass",
    "contentStyle",
    "inactive",
    "forceOpen",
    "ignoreSafeArea",
    "value",
  ])

  const open = () => !!local.forceOpen || state.open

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
    if (!hovered || state.block || others.disabled) return
    if (closeActive !== close) closeActive?.()
    closeActive = close
    setState({ mounted: true, open: true })
  }

  const inside = () => {
    const active = document.activeElement
    if (!ref || !active) return false
    return ref.contains(active)
  }

  const hasExpanded = () => !!ref?.querySelector('[aria-expanded="true"], [data-expanded]')

  const drop = (expand = hasExpanded()) => {
    setState("expand", expand)
    if (expand) return
    if (ref?.matches(":hover")) return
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
    if (sync() || state.block || others.disabled || state.open || openTimer !== undefined) return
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
    if (local.forceOpen) setState("mounted", true)
  })

  createEffect(() => {
    if (!state.open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") close()
    }
    const onScroll = (event: Event) => {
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

  return (
    <Switch>
      <Match when={local.inactive}>{local.children}</Match>
      <Match when={true}>
        <div
          ref={ref}
          data-component="tooltip-v2-trigger"
          class={local.class}
          aria-describedby={open() ? contentId : undefined}
          onPointerEnter={enter}
          onPointerLeave={leave}
          onFocusIn={() => sync()}
          on:pointerdown={{ handleEvent: arm, capture: true }}
          on:keydown={{
            handleEvent: (event: KeyboardEvent) => {
              if (event.key === "Enter" || event.key === " ") arm()
            },
            capture: true,
          }}
          onKeyDown={(event: KeyboardEvent) => {
            if (event.key === "Escape") close()
          }}
          onFocusOut={() => requestAnimationFrame(() => drop())}
        >
          {local.children}
        </div>
        <Show when={state.mounted}>
          <KobalteTooltip
            gutter={4}
            {...others}
            closeDelay={0}
            ignoreSafeArea={local.ignoreSafeArea ?? true}
            getAnchorRect={() => ref?.getBoundingClientRect()}
            open={open()}
            onOpenChange={(next) => {
              if (next || local.forceOpen || hovered) return
              close()
            }}
          >
            <KobalteTooltip.Portal>
              <KobalteTooltip.Content
                id={contentId}
                ref={(el) => {
                  const theme = ref?.closest("[data-theme]")?.getAttribute("data-theme")
                  if (theme) el.setAttribute("data-theme", theme)
                }}
                data-component="tooltip-v2"
                data-placement={props.placement}
                data-force-open={local.forceOpen}
                class={local.contentClass}
                style={local.contentStyle}
                onPointerDownOutside={(event) => event.preventDefault()}
              >
                {local.value}
              </KobalteTooltip.Content>
            </KobalteTooltip.Portal>
          </KobalteTooltip>
        </Show>
      </Match>
    </Switch>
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
