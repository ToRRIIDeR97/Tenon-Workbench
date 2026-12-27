import { Icon } from "@tenon/ui/v2/icon"
import { TooltipV2 } from "@tenon/ui/v2/tooltip-v2"
import { Show } from "solid-js"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { useCommandCentre } from "./command-centre"
import { ttsSupported } from "./command-tts"

export function LivePill() {
  const language = useLanguage()
  const platform = usePlatform()
  const { voice } = useCommandCentre()
  const on = () => voice.live() || voice.talking()
  const label = () => {
    if (!on()) return language.t("secondBrain.commandCentre.live")
    if (voice.phase() === "listening") return language.t("secondBrain.commandCentre.voice.listening")
    if (voice.phase() === "speaking") return language.t("secondBrain.commandCentre.strip.speaking")
    return language.t("secondBrain.commandCentre.live")
  }
  const hint = () => {
    if (!on()) return "secondBrain.commandCentre.live.off"
    if (voice.ear() === "open") return "secondBrain.commandCentre.live.listening"
    if (voice.ear() === "paused") return "secondBrain.commandCentre.live.paused"
    return "secondBrain.commandCentre.live.on"
  }
  return (
    <Show when={ttsSupported() || platform.speech}>
      <TooltipV2 placement="top" value={language.t(hint())}>
        <button
          type="button"
          role="switch"
          data-action="command-live"
          aria-checked={on()}
          aria-label={language.t("secondBrain.commandCentre.live")}
          onClick={() => voice.setLive(!on())}
          classList={{
            "flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[12px] [font-weight:530] transition-colors duration-short ease-standard focus-visible:outline focus-visible:outline-2 focus-visible:outline-v2-border-border-focus motion-reduce:transition-none": true,
            "bg-v2-background-bg-accent-container text-v2-text-text-on-accent-container": on(),
            "text-v2-text-text-muted hover:bg-v2-overlay-simple-overlay-hover hover:text-v2-text-text-base": !on(),
          }}
        >
          <Icon name={on() ? "volume" : "volume-off"} size="small" />
          {label()}
        </button>
      </TooltipV2>
    </Show>
  )
}
