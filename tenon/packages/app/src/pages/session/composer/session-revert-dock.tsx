import { For, Show, createEffect, createMemo } from "solid-js"
import { createStore } from "solid-js/store"
import { ButtonV2 } from "@tenon/ui/v2/button-v2"
import { LoaderV2 } from "@tenon/ui/v2/loader-v2"
import { Reveal } from "@tenon/ui/v2/reveal"
import { useLanguage } from "@/context/language"
import { createExitList } from "./exit-list"
import { SessionDockCard } from "./session-dock-card"
import type { SessionComposerRevertDock } from "./session-composer-region-controller"

export function SessionRevertTray(props: { dock: () => SessionComposerRevertDock | undefined }) {
  const rolled = () => (props.dock()?.items.length ? props.dock() : undefined)
  const last = createMemo<SessionComposerRevertDock | undefined>((previous) => rolled() ?? previous)
  return (
    <Reveal open={!!rolled()}>
      <Show when={last()}>
        {(dock) => (
          <SessionRevertDock
            items={dock().items}
            restoring={dock().restoring}
            disabled={dock().disabled}
            onRestore={(id) => dock().onRestore(id)}
          />
        )}
      </Show>
    </Reveal>
  )
}

export function SessionRevertDock(props: {
  items: { id: string; text: string }[]
  restoring?: string
  disabled?: boolean
  onRestore: (id: string) => void
}) {
  const language = useLanguage()
  const [store, setStore] = createStore({
    collapsed: true,
  })

  createEffect(() => {
    props.items.length
    props.items[0]?.id
    setStore("collapsed", true)
  })

  const toggle = () => setStore("collapsed", (value) => !value)
  const total = createMemo(() => props.items.length)
  const label = createMemo(() => language.plural("session.revertDock.summary", total()))
  const preview = createMemo(() => props.items[0]?.text ?? "")
  const entries = createExitList(
    () => props.items,
    (item) => item.id,
  )

  return (
    <SessionDockCard
      component="session-revert-dock"
      label={label()}
      icon="outline-reset"
      preview={preview()}
      collapsed={store.collapsed}
      onToggle={toggle}
    >
      <For each={entries()}>
        {(entry, index) => (
          <Reveal open={entry.open}>
            <div
              data-pending={props.restoring === entry.key ? "true" : undefined}
              classList={{
                "flex min-h-9 items-center gap-2 py-1.5": true,
                "border-t border-v2-border-border-muted": index() > 0,
              }}
            >
              <span class="min-w-0 flex-1 truncate text-[13px] leading-5 text-v2-text-text-muted">
                {entry.item.text}
              </span>
              <ButtonV2
                size="small"
                variant="neutral"
                class="shrink-0"
                disabled={props.disabled || !!props.restoring}
                onClick={() => props.onRestore(entry.key)}
              >
                <Show when={props.restoring === entry.key}>
                  <LoaderV2 width={12} height={12} />
                </Show>
                {language.t("session.revertDock.restore")}
              </ButtonV2>
            </div>
          </Reveal>
        )}
      </For>
    </SessionDockCard>
  )
}
