import { Icon } from "@tenon/ui/v2/icon"
import { Show } from "solid-js"
import { useLanguage } from "@/context/language"
import { useCommandCentre, type CommandNudge, type CommandNudgeUrgency } from "./command-centre"

const dotClass = (urgency: CommandNudgeUrgency) => {
  if (urgency === "error") return "bg-v2-state-fill-danger"
  if (urgency === "attention") return "bg-v2-state-fill-warning"
  return "bg-v2-icon-icon-accent running-pulse"
}

export function CommandNudgeCard(props: { nudge: CommandNudge; onOpen?: () => void }) {
  const language = useLanguage()
  const centre = useCommandCentre()
  const body = () => (
    <>
      <span class={`mt-1.5 size-2 shrink-0 rounded-full ${dotClass(props.nudge.urgency)}`} />
      <span class="flex min-w-0 flex-1 flex-col gap-0.5">
        <span class="text-[13px] leading-[18px] text-v2-text-text-base">{props.nudge.summary}</span>
        <Show when={props.nudge.rest}>
          {(count) => (
            <span class="type-meta text-v2-text-text-muted">
              {language.t("secondBrain.commandCentre.reach.more", { count: count() })}
            </span>
          )}
        </Show>
        <Show when={centre.voice.sessionID() === props.nudge.sessionID}>
          <VoiceStatus phase={centre.voice.phase()} heard={centre.voice.heard()} />
        </Show>
      </span>
    </>
  )
  return (
    <div
      data-slot="command-nudge"
      data-urgency={props.nudge.urgency}
      role="status"
      class="pointer-events-auto flex max-w-[min(380px,calc(100vw-32px))] items-start gap-2 rounded-[18px] bg-v2-background-bg-floating py-2.5 pl-3.5 pr-2 shadow-[var(--v2-elevation-floating)] ring-1 ring-v2-border-border-strong"
    >
      <Show when={props.onOpen} fallback={<div class="flex min-w-0 flex-1 items-start gap-2">{body()}</div>}>
        {(open) => (
          <button
            type="button"
            class="flex min-w-0 flex-1 items-start gap-2 text-left outline-none focus-visible:rounded-[10px] focus-visible:ring-2 focus-visible:ring-v2-border-border-focus"
            onClick={() => open()()}
          >
            {body()}
          </button>
        )}
      </Show>
      <button
        type="button"
        data-action="command-nudge-dismiss"
        aria-label={language.t("secondBrain.commandCentre.strip.dismissNudge")}
        class="flex size-6 shrink-0 items-center justify-center rounded-full text-v2-text-text-muted transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover hover:text-v2-text-text-base focus-visible:outline focus-visible:outline-2 focus-visible:outline-v2-border-border-focus"
        onClick={() => centre.dismissNudge()}
      >
        <Icon name="close" size="small" />
      </button>
    </div>
  )
}

export function VoiceStatus(props: { phase: string; heard?: string }) {
  const language = useLanguage()
  const label = () => {
    if (props.phase === "speaking") return language.t("secondBrain.commandCentre.strip.speaking")
    if (props.phase === "listening") return props.heard || language.t("secondBrain.commandCentre.voice.listening")
    if (props.phase === "thinking") return language.t("secondBrain.commandCentre.working")
    if (props.phase === "heard" && props.heard)
      return language.t("secondBrain.commandCentre.voice.heard", { text: props.heard })
    return ""
  }
  const live = () => props.phase === "listening" && !!props.heard
  return (
    <Show when={label()}>
      <span
        data-slot="command-voice-status"
        data-phase={props.phase}
        class="inline-flex min-w-0 items-center gap-1.5 type-meta text-v2-text-text-muted"
      >
        <Show when={props.phase !== "heard"}>
          <span aria-hidden="true" class="size-1.5 shrink-0 rounded-full bg-v2-icon-icon-accent running-pulse" />
        </Show>
        <Show
          when={live()}
          fallback={
            <span role="status" class="line-clamp-2">
              {label()}
            </span>
          }
        >
          <span class="sr-only" role="status">
            {language.t("secondBrain.commandCentre.voice.listening")}
          </span>
          <span
            aria-hidden="true"
            data-slot="command-voice-words"
            class="flex max-h-[3lh] flex-col justify-end overflow-hidden"
          >
            <span class="text-v2-text-text-base">{label()}</span>
          </span>
        </Show>
      </span>
    </Show>
  )
}
