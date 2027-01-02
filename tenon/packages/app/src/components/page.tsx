import { Icon } from "@tenon/ui/v2/icon"
import { IconButtonV2 } from "@tenon/ui/v2/icon-button-v2"
import { LoaderV2 } from "@tenon/ui/v2/loader-v2"
import { TooltipV2 } from "@tenon/ui/v2/tooltip-v2"
import { children, Show, type JSX, type ParentProps } from "solid-js"

export const pagePanelClass =
  "rounded-[var(--v2-radius-lg)] bg-v2-background-bg-base shadow-[0_0_0_1px_var(--v2-border-border-muted)]"

export const dashboardCardClass =
  "rounded-[var(--v2-radius-lg)] bg-v2-background-bg-layer-01 shadow-[inset_0_0_0_1px_var(--v2-border-border-muted)]"

export const dashboardKpiGridClass =
  "m-0 grid grid-cols-2 rounded-[var(--v2-radius-lg)] bg-v2-background-bg-layer-01 shadow-[inset_0_0_0_1px_var(--v2-border-border-muted)] @min-[560px]:grid-cols-4"

export function PageFrame(
  props: ParentProps<{ labelledBy?: string; label?: string; scroll?: boolean; class?: string }>,
) {
  return (
    <section
      class="titlebar-inset-top flex size-full min-h-0 flex-col p-2 min-[600px]:pl-0"
      aria-labelledby={props.labelledBy}
      aria-label={props.label}
    >
      <div class="flex min-h-0 flex-1 flex-col">
        <div
          class={`min-h-0 flex-1 ${props.scroll === false ? "flex flex-col overflow-hidden" : "overflow-y-auto"} ${pagePanelClass} ${props.class ?? ""}`}
        >
          {props.children}
        </div>
      </div>
    </section>
  )
}

export const pageColumnClass = "mx-auto flex w-full max-w-[720px] flex-col gap-6 px-6 pt-6 pb-10 sm:px-10"
export const pageWideColumnClass = "mx-auto flex w-full max-w-[1040px] flex-col gap-6 px-6 pt-6 pb-10 sm:px-10"
export const pageDashboardColumnClass =
  "mx-auto w-full max-w-[1040px] px-6 pt-6 pb-10 sm:px-10 @min-[1400px]:max-w-none"

export function PageHeader(props: {
  id?: string
  title: string
  crumb?: boolean
  column?: "narrow" | "wide" | "split" | "dashboard"
  back?: { label: string; onClick: () => void }
  actions?: JSX.Element
}) {
  return (
    <header
      class="flex min-h-14 shrink-0 flex-wrap items-center gap-x-3 gap-y-2.5 px-6 pt-3 pb-2"
      classList={{
        "mx-auto w-full sm:px-10": !!props.column,
        "max-w-[720px]": props.column === "narrow",
        "max-w-[1040px]": props.column === "wide",
        "max-w-[1200px]": props.column === "split",
        "max-w-[1040px] @min-[1400px]:max-w-none": props.column === "dashboard",
      }}
    >
      <Show when={props.back}>
        {(back) => (
          <TooltipV2 value={back().label}>
            <IconButtonV2
              type="button"
              variant="ghost-muted"
              class="-ml-2"
              aria-label={back().label}
              icon={<Icon name="arrow-left" />}
              onClick={() => back().onClick()}
            />
          </TooltipV2>
        )}
      </Show>
      <Show
        when={!props.crumb}
        fallback={
          <p id={props.id} class="min-w-[min(100%,11rem)] flex-1 truncate type-control text-v2-text-text-muted">
            {props.title}
          </p>
        }
      >
        <h1
          id={props.id}
          class="max-w-full min-w-[min(100%,11rem)] flex-1 shrink-0 truncate type-page-title text-v2-text-text-base"
        >
          {props.title}
        </h1>
      </Show>
      <Show when={props.actions}>
        <div class="flex max-w-full flex-wrap items-center gap-1.5">{props.actions}</div>
      </Show>
    </header>
  )
}

export function PageSection(
  props: ParentProps<{
    id?: string
    title: string
    count?: number
    flush?: boolean
    onTitle?: () => void
    actions?: JSX.Element
    class?: string
  }>,
) {
  return (
    <section class={`flex flex-col gap-1.5 ${props.class ?? ""}`} aria-labelledby={props.id}>
      <div class="flex min-h-7 items-center gap-1.5" classList={{ "pl-3": !props.flush, "px-0.5": !!props.flush }}>
        <h2 id={props.id} class="flex min-w-0 flex-1 items-baseline gap-2 type-section text-v2-text-text-base">
          <Show when={props.onTitle} fallback={<span class="truncate">{props.title}</span>}>
            <button
              type="button"
              class="-ml-2 flex h-7 min-w-0 items-center gap-0.5 rounded-full pr-1 pl-2 text-left transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover active:bg-v2-overlay-simple-overlay-pressed focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-v2-border-border-focus motion-reduce:transition-none"
              onClick={() => props.onTitle?.()}
            >
              <span class="truncate">{props.title}</span>
              <Icon name="chevron-right" size="small" class="shrink-0 text-v2-icon-icon-muted" />
            </button>
          </Show>
          <Show when={props.count !== undefined}>
            <span class="shrink-0 type-meta tabular-nums text-v2-text-text-muted">{props.count}</span>
          </Show>
        </h2>
        {props.actions}
      </div>
      {props.children}
    </section>
  )
}

export function PageEmpty(
  props: ParentProps<{ title?: string; loading?: boolean; error?: boolean; action?: JSX.Element; class?: string }>,
) {
  const body = children(() => props.children)
  return (
    <div
      role={props.error ? "alert" : props.loading ? "status" : undefined}
      class={`flex flex-1 flex-col items-center px-6 pt-24 pb-16 text-center ${props.class ?? ""}`}
      classList={{ "loading-delayed": !!props.loading }}
    >
      <Show when={props.title}>
        <div class="flex max-w-sm items-center gap-2">
          <Show when={props.loading}>
            <LoaderV2 class="shrink-0 text-v2-icon-icon-muted" />
          </Show>
          <p class="type-row-title text-v2-text-text-base [font-weight:600]">{props.title}</p>
        </div>
      </Show>
      <Show when={body()}>
        <p classList={{ "max-w-sm type-body text-v2-text-text-muted": true, "mt-1": !!props.title }}>{body()}</p>
      </Show>
      <Show when={props.action}>
        <div class="mt-4">{props.action}</div>
      </Show>
    </div>
  )
}

export const pageRowClass =
  "flex w-full min-w-0 items-center gap-3 rounded-[var(--v2-radius-sm)] px-3 py-2 text-left transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover active:bg-v2-overlay-simple-overlay-pressed focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-v2-border-border-focus motion-reduce:transition-none"
