import { type JSX, createUniqueId } from "solid-js"
import { Icon, type IconProps } from "@tenon/ui/v2/icon"
import { Reveal, RevealShow } from "@tenon/ui/v2/reveal"

export function SessionDockCard(props: {
  component: string
  label: string
  icon: IconProps["name"]
  preview: string
  collapsed: boolean
  onToggle: () => void
  children: JSX.Element
}) {
  const bodyID = `session-dock-body-${createUniqueId()}`
  return (
    <section
      data-component={props.component}
      aria-label={props.label}
      class="w-full overflow-hidden rounded-[24px] bg-v2-background-bg-base shadow-[inset_0_0_0_1px_var(--v2-border-border-muted)]"
    >
      <button
        type="button"
        class="flex h-11 w-full items-center gap-2.5 pl-[18px] pr-3 text-left focus-visible:rounded-[24px] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-v2-border-border-focus"
        aria-expanded={props.collapsed ? "false" : "true"}
        aria-controls={bodyID}
        onClick={props.onToggle}
      >
        <Icon name={props.icon} class="shrink-0 text-v2-icon-icon-muted" />
        <span class="shrink-0 whitespace-nowrap text-[13px] leading-5 text-v2-text-text-base [font-weight:500]">
          {props.label}
        </span>
        <RevealShow when={props.collapsed && props.preview} class="min-w-0 flex-1">
          {(text) => <span class="block truncate text-[13px] leading-5 text-v2-text-text-muted">{text()}</span>}
        </RevealShow>
        <span class="ml-auto grid size-7 shrink-0 place-items-center rounded-full text-v2-icon-icon-muted">
          <Icon
            name="outline-chevron-down"
            size="small"
            class="transition-transform duration-short ease-standard motion-reduce:transition-none"
            style={{ transform: `rotate(${props.collapsed ? 180 : 0}deg)` }}
          />
        </span>
      </button>
      <div id={bodyID}>
        <Reveal open={!props.collapsed}>
          <div class="flex max-h-42 flex-col overflow-y-auto border-t border-v2-border-border-muted py-1 pr-2 pl-[18px]">
            {props.children}
          </div>
        </Reveal>
      </div>
    </section>
  )
}
