import { For, Show, createMemo } from "solid-js"
import { createStore } from "solid-js/store"
import { ButtonV2 } from "@tenon/ui/v2/button-v2"
import { LoaderV2 } from "@tenon/ui/v2/loader-v2"
import { Reveal } from "@tenon/ui/v2/reveal"
import { useLanguage } from "@/context/language"
import { createExitList } from "./exit-list"
import { SessionDockCard } from "./session-dock-card"

export function SessionFollowupDock(props: {
  items: { id: string; text: string }[]
  pending?: string
  actions?: {
    onRemove: (id: string) => void
    onSend: (id: string) => void
  }
}) {
  const language = useLanguage()
  const [store, setStore] = createStore({
    collapsed: false,
  })

  const toggle = () => setStore("collapsed", (value) => !value)
  const total = createMemo(() => props.items.length)
  const label = createMemo(() => language.plural("session.followupDock.summary", total()))
  const preview = createMemo(() => props.items[0]?.text ?? "")
  const entries = createExitList(
    () => props.items,
    (item) => item.id,
  )

  return (
    <SessionDockCard
      component="session-followup-dock"
      label={label()}
      icon="prompt"
      preview={preview()}
      collapsed={store.collapsed}
      onToggle={toggle}
    >
      <For each={entries()}>
        {(entry, index) => (
          <Reveal open={entry.open}>
            <div
              data-queued-id={entry.key}
              data-pending={props.pending === entry.key ? "true" : undefined}
              classList={{
                "flex min-h-9 items-center gap-2 py-1.5": true,
                "border-t border-v2-border-border-muted": index() > 0,
              }}
            >
              <span class="min-w-0 flex-1 truncate text-[13px] leading-5 text-v2-text-text-base">
                {entry.item.text}
              </span>
              <Show when={props.actions}>
                {(actions) => (
                  <>
                    <ButtonV2
                      size="small"
                      variant="neutral"
                      class="shrink-0"
                      disabled={!!props.pending}
                      onClick={() => actions().onSend(entry.key)}
                    >
                      <Show when={props.pending === entry.key}>
                        <LoaderV2 width={12} height={12} />
                      </Show>
                      {language.t("session.followupDock.sendNow")}
                    </ButtonV2>
                    <ButtonV2
                      size="small"
                      variant="ghost-muted"
                      class="shrink-0"
                      disabled={!!props.pending}
                      onClick={() => actions().onRemove(entry.key)}
                    >
                      {language.t("secondBrain.followupDock.remove")}
                    </ButtonV2>
                  </>
                )}
              </Show>
            </div>
          </Reveal>
        )}
      </For>
    </SessionDockCard>
  )
}
