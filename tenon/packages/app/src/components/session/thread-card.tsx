import { Match, Show, Switch } from "solid-js"
import { Icon } from "@tenon/ui/v2/icon"
import { HarnessIcon } from "@/components/harness-icon"
import { useLanguage } from "@/context/language"
import type { ThreadCard } from "./delegated-threads"

export function ThreadCardRow(props: { card: ThreadCard; onOpen?: (sessionID: string) => void }) {
  const language = useLanguage()
  const open = () => {
    const id = props.card.sessionID
    if (id) props.onOpen?.(id)
  }
  return (
    <button
      type="button"
      data-slot="turn-steps-thread-card"
      data-state={props.card.state}
      disabled={!props.card.sessionID || !props.onOpen}
      class="-mx-1.5 flex w-[calc(100%+12px)] min-w-0 items-center gap-2 rounded-[8px] px-1.5 py-1 text-left text-[13px] leading-5 transition-colors duration-short ease-standard enabled:hover:bg-v2-background-bg-layer-02 motion-reduce:transition-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-v2-border-border-focus"
      aria-label={language.t("secondBrain.threadCard.open", { title: props.card.title })}
      onClick={open}
    >
      <Show
        when={props.card.harness}
        fallback={<Icon name="new-session" size="small" class="shrink-0 text-v2-icon-icon-muted" />}
      >
        {(harness) => (
          <span data-slot="thread-card-harness" class="flex shrink-0 items-center">
            <HarnessIcon instance={{ id: harness(), name: harness() }} class="size-3.5" tone="brand" />
          </span>
        )}
      </Show>
      <span class="shrink-0 text-v2-text-text-muted">
        {language.t(props.card.verb === "sent" ? "secondBrain.step.sentToThread" : "secondBrain.step.startedThread")}
      </span>
      <span class="min-w-0 truncate [font-weight:500] text-v2-text-text-base">{props.card.title}</span>
      <Show when={props.card.project}>
        {(project) => <span class="min-w-0 shrink truncate text-[12px] text-v2-text-text-muted">{project()}</span>}
      </Show>
      <span class="flex-1" />
      <span class="flex shrink-0 items-center gap-1.5 text-[12px] text-v2-text-text-muted">
        <Switch>
          <Match when={props.card.state === "running"}>
            <span class="size-1.5 rounded-full bg-v2-icon-icon-accent running-pulse" aria-hidden="true" />
            {language.t("secondBrain.sidebar.running")}
          </Match>
          <Match when={props.card.state === "needs"}>
            <span class="flex items-center text-v2-state-fg-warning">
              <Icon name="warning" size="small" />
            </span>
            {language.t("secondBrain.sidebar.needsYou")}
          </Match>
          <Match when={props.card.state === "done"}>{language.t("secondBrain.agents.done")}</Match>
          <Match when={props.card.state === "failed"}>
            <span class="text-v2-text-text-critical">{language.t("secondBrain.agents.failed")}</span>
          </Match>
          <Match when={props.card.state === "pending"}>{language.t("secondBrain.step.startingThread")}</Match>
        </Switch>
      </span>
      <Show when={props.card.sessionID && props.onOpen}>
        <Icon name="square-arrow-top-right" size="small" class="shrink-0 text-v2-icon-icon-muted" />
      </Show>
    </button>
  )
}
