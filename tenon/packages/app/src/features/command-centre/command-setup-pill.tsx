import { Popover } from "@kobalte/core/popover"
import { Harness } from "@tenon/schema/harness"
import { ButtonV2 } from "@tenon/ui/v2/button-v2"
import { Icon } from "@tenon/ui/v2/icon"
import { IconButtonV2 } from "@tenon/ui/v2/icon-button-v2"
import { SelectV2 } from "@tenon/ui/v2/select-v2"
import { createMemo, For, Show } from "solid-js"
import { createStore, produce } from "solid-js/store"
import { Choice } from "@/components/prompt-input/model-pill"
import { useLanguage } from "@/context/language"
import type { LeadSetup, SetupMember } from "@/features/second-brain/client"
import {
  createLeadSetups,
  MAX_NAME,
  MAX_SETUPS,
  MAX_WORKERS,
  memberLabel,
  removeSetup,
  saveSetup,
  setupName,
} from "./lead-setups"

type Instances = ReadonlyArray<Harness.Instance>
type Draft = { id: string; name: string; lead: SetupMember; workers: SetupMember[] }

export function CommandSetupPill(props: { instances: Instances | undefined }) {
  const language = useLanguage()
  const setups = createLeadSetups()
  const [state, setState] = createStore({
    open: false,
    editing: false,
    fresh: false,
    draft: undefined as Draft | undefined,
  })
  let trigger: HTMLButtonElement | undefined
  let panel: HTMLDivElement | undefined

  const agents = createMemo(() => (props.instances ?? []).filter((item) => item.id !== Harness.OpenCode))
  const name = (setup: Pick<LeadSetup, "name" | "lead" | "workers">) =>
    setupName(setup, (member) => memberLabel(props.instances, member))
  const same = () => language.t("secondBrain.commandCentre.setups.same")
  const current = () => {
    const active = setups.active()
    return active ? name(active) : same()
  }

  const setOpen = (open: boolean) => setState({ open, editing: false, draft: undefined })
  const focusSoon = (selector: string) => queueMicrotask(() => panel?.querySelector<HTMLElement>(selector)?.focus())
  const choose = async (id: string | undefined) => {
    if (await setups.save((store) => ({ ...(id ? { active: id } : {}), setups: store.setups }))) setOpen(false)
  }
  const edit = (setup: LeadSetup | undefined) => {
    const agent = agents().find((item) => item.status === "available")?.id ?? agents()[0]?.id
    if (!setup && !agent) return
    setState({
      editing: true,
      fresh: !setup,
      draft: setup
        ? {
            id: setup.id,
            name: setup.name,
            lead: { ...setup.lead },
            workers: setup.workers.map((worker) => ({ ...worker })),
          }
        : { id: crypto.randomUUID(), name: "", lead: { agent: agent! }, workers: [{ agent: agent! }] },
    })
    focusSoon("input")
  }
  const back = () => {
    setState({ editing: false, draft: undefined })
    focusSoon('[aria-checked="true"], [data-row]')
  }
  const save = async () => {
    const draft = state.draft
    if (!draft) return
    const setup: LeadSetup = {
      id: draft.id,
      name: draft.name.trim(),
      lead: { ...draft.lead },
      workers: draft.workers.map((worker) => ({ ...worker })),
    }
    if (await setups.save((store) => saveSetup(store, setup))) setOpen(false)
  }
  const remove = async () => {
    const id = state.draft?.id
    if (id && (await setups.save((store) => removeSetup(store, id)))) back()
  }

  const move = (event: KeyboardEvent) => {
    if (event.key === "Escape" && state.editing && !event.defaultPrevented) {
      event.preventDefault()
      event.stopPropagation()
      return back()
    }
    if (state.editing || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return
    const rows = [...(panel?.querySelectorAll<HTMLElement>("[data-row]:not(:disabled)") ?? [])]
    const at = rows.indexOf(document.activeElement as HTMLElement)
    const next = Math.max(0, Math.min(rows.length - 1, at + (event.key === "ArrowDown" ? 1 : -1)))
    event.preventDefault()
    rows[next]?.focus()
  }

  return (
    <Popover open={state.open} onOpenChange={setOpen} placement="top-start" gutter={6} modal={false}>
      <Popover.Trigger
        ref={trigger}
        type="button"
        data-action="command-setup-pill"
        aria-label={language.t("secondBrain.commandCentre.setups.pill", { name: current() })}
        title={language.t("secondBrain.commandCentre.setups.hint")}
        class="flex h-8 min-w-0 max-w-[280px] items-center gap-1.5 rounded-full px-2.5 type-control text-v2-text-text-muted outline-none transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover hover:text-v2-text-text-base active:bg-v2-overlay-simple-overlay-pressed data-[expanded]:bg-v2-overlay-simple-overlay-hover data-[expanded]:text-v2-text-text-base focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-v2-border-border-focus motion-reduce:transition-none"
      >
        <span class="shrink-0">{language.t("secondBrain.commandCentre.setups.label")}</span>
        <span class="min-w-0 truncate text-v2-text-text-base">{current()}</span>
        <Icon name="chevron-down" size="small" class="shrink-0 text-v2-icon-icon-muted" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          data-component="popover-content"
          aria-label={language.t("secondBrain.commandCentre.setups.title")}
          class="w-[min(340px,100vw-32px)] [&_[data-slot=popover-body]]:p-1.5"
          onOpenAutoFocus={(event: Event) => {
            event.preventDefault()
            focusSoon('[aria-checked="true"], [data-row]')
          }}
        >
          <div data-slot="popover-body">
            <div
              ref={panel}
              data-component="command-setups"
              class="flex max-h-[min(480px,70vh)] flex-col overflow-y-auto text-[13px]"
              onKeyDown={move}
            >
              <Show
                when={state.draft}
                fallback={
                  <>
                    <div role="menu" class="flex flex-col gap-px">
                      <Choice
                        label={same()}
                        selected={!setups.active()}
                        disabled={setups.saving()}
                        onSelect={() => void choose(undefined)}
                      />
                      <For each={setups.store().setups}>
                        {(setup) => (
                          <div role="none" class="flex items-center gap-1">
                            <div role="none" class="min-w-0 flex-1">
                              <Choice
                                label={name(setup)}
                                selected={setup.id === setups.active()?.id}
                                disabled={setups.saving()}
                                onSelect={() => void choose(setup.id)}
                              />
                            </div>
                            <IconButtonV2
                              size="small"
                              variant="ghost-muted"
                              icon={<Icon name="edit" size="small" />}
                              aria-label={language.t("secondBrain.commandCentre.setups.edit", { name: name(setup) })}
                              onClick={() => edit(setup)}
                            />
                          </div>
                        )}
                      </For>
                    </div>
                    <div class="mx-1.5 my-1 h-px bg-v2-border-border-muted" />
                    <button
                      type="button"
                      data-row
                      data-action="command-setup-new"
                      disabled={!setups.ready() || agents().length === 0 || setups.store().setups.length >= MAX_SETUPS}
                      class="flex min-h-9 w-full items-center gap-2 rounded-[12px] px-2.5 py-1.5 text-left text-v2-text-text-muted outline-none transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-v2-border-border-focus disabled:text-v2-text-text-disabled motion-reduce:transition-none"
                      onClick={() => edit(undefined)}
                    >
                      <Icon name="plus" size="small" />
                      {language.t("secondBrain.commandCentre.setups.new")}
                    </button>
                  </>
                }
              >
                {(draft) => (
                  <form
                    data-component="command-setup-editor"
                    class="flex flex-col gap-3 p-1.5"
                    onSubmit={(event) => {
                      event.preventDefault()
                      void save()
                    }}
                  >
                    <label class="flex flex-col gap-1">
                      <span class="type-meta text-v2-text-text-muted">
                        {language.t("secondBrain.commandCentre.setups.name")}
                      </span>
                      <input
                        type="text"
                        maxLength={MAX_NAME}
                        value={draft().name}
                        placeholder={name({ ...draft(), name: "" })}
                        onInput={(event) => setState("draft", "name", event.currentTarget.value)}
                        class="h-8 w-full rounded-full bg-v2-background-bg-layer-01 px-3 text-[13px] text-v2-text-text-base shadow-[inset_0_0_0_1px_var(--v2-border-border-base)] outline-none placeholder:text-v2-text-text-faint focus:shadow-[inset_0_0_0_2px_var(--v2-border-border-focus)]"
                      />
                    </label>
                    <MemberFields
                      title={language.t("secondBrain.commandCentre.setups.lead")}
                      agents={agents()}
                      member={draft().lead}
                      onChange={(member) => setState("draft", "lead", member)}
                    />
                    <For each={draft().workers}>
                      {(worker, index) => (
                        <MemberFields
                          title={language.t("secondBrain.commandCentre.setups.worker", { number: index() + 1 })}
                          agents={agents()}
                          member={worker}
                          onChange={(member) => setState("draft", "workers", index(), member)}
                          onRemove={() =>
                            setState(
                              "draft",
                              "workers",
                              produce((workers) => void workers.splice(index(), 1)),
                            )
                          }
                        />
                      )}
                    </For>
                    <Show when={draft().workers.length < MAX_WORKERS}>
                      <ButtonV2
                        type="button"
                        size="small"
                        variant="ghost-muted"
                        icon="plus"
                        class="self-start"
                        data-action="command-setup-add-worker"
                        onClick={() =>
                          setState("draft", "workers", draft().workers.length, {
                            ...(draft().workers.at(-1) ?? draft().lead),
                          })
                        }
                      >
                        {language.t("secondBrain.commandCentre.setups.addWorker")}
                      </ButtonV2>
                    </Show>
                    <Show when={setups.failed()}>
                      <p role="alert" class="m-0 type-meta text-v2-text-text-critical">
                        {language.t("secondBrain.commandCentre.setups.failed")}
                      </p>
                    </Show>
                    <div class="flex items-center gap-1.5">
                      <Show when={!state.fresh}>
                        <ButtonV2
                          type="button"
                          size="small"
                          variant="ghost-muted"
                          data-action="command-setup-delete"
                          disabled={setups.saving()}
                          onClick={() => void remove()}
                        >
                          {language.t("secondBrain.commandCentre.setups.delete")}
                        </ButtonV2>
                      </Show>
                      <span class="flex-1" />
                      <ButtonV2 type="button" size="small" variant="ghost-muted" onClick={back}>
                        {language.t("common.cancel")}
                      </ButtonV2>
                      <ButtonV2 type="submit" size="small" data-action="command-setup-save" disabled={setups.saving()}>
                        {language.t("common.save")}
                      </ButtonV2>
                    </div>
                  </form>
                )}
              </Show>
              <Show when={setups.failed() && !state.draft}>
                <p role="alert" class="m-0 px-2.5 py-1 type-meta text-v2-text-text-critical">
                  {language.t("secondBrain.commandCentre.setups.failed")}
                </p>
              </Show>
            </div>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover>
  )
}

type Option = { value: string; label: string }

function MemberFields(props: {
  title: string
  agents: Instances
  member: SetupMember
  onChange: (member: SetupMember) => void
  onRemove?: () => void
}) {
  const language = useLanguage()
  const instance = () => props.agents.find((item) => item.id === props.member.agent)
  const model = () => instance()?.models.find((item) => item.id === props.member.model)
  const standard = (): Option => ({ value: "", label: language.t("harness.settings.defaults.modelDefault") })
  const agents = createMemo<Option[]>(() => {
    const known = props.agents.map((item) => ({ value: item.id as string, label: item.name }))
    return instance() ? known : [{ value: props.member.agent, label: props.member.agent }, ...known]
  })
  const models = createMemo<Option[]>(() => {
    const known = (instance()?.models ?? []).map((item) => ({ value: item.id, label: item.name }))
    const missing = props.member.model && !model() ? [{ value: props.member.model, label: props.member.model }] : []
    return [standard(), ...missing, ...known]
  })
  const efforts = createMemo<Option[]>(() => [
    { value: "", label: language.t("harness.default") },
    ...(model()?.reasoningEfforts ?? []).map((id) => ({ value: id, label: id })),
  ])
  const field = (input: { label: string; options: Option[]; value: string; onSelect: (value: string) => void }) => (
    <SelectV2
      appearance="inline"
      triggerLabel={`${props.title} ${input.label}`}
      options={input.options}
      current={input.options.find((option) => option.value === input.value) ?? input.options[0]}
      gutter={6}
      value={(option) => option.value}
      label={(option) => option.label}
      onSelect={(option) => option && option.value !== input.value && input.onSelect(option.value)}
    />
  )
  return (
    <fieldset class="m-0 flex min-w-0 flex-col gap-0.5 border-0 p-0">
      <div class="flex min-h-7 items-center justify-between">
        <legend class="float-left p-0 type-meta text-v2-text-text-muted">{props.title}</legend>
        <Show when={props.onRemove}>
          {(remove) => (
            <IconButtonV2
              type="button"
              size="small"
              variant="ghost-muted"
              icon={<Icon name="close" size="small" />}
              aria-label={language.t("secondBrain.commandCentre.setups.remove", { name: props.title })}
              onClick={() => remove()()}
            />
          )}
        </Show>
      </div>
      <div class="flex min-w-0 flex-wrap items-center gap-1">
        {field({
          label: language.t("secondBrain.commandCentre.setups.agent"),
          options: agents(),
          value: props.member.agent,
          onSelect: (agent) => props.onChange({ agent, model: undefined, effort: undefined }),
        })}
        {field({
          label: language.t("secondBrain.commandCentre.setups.model"),
          options: models(),
          value: props.member.model ?? "",
          onSelect: (id) => props.onChange({ agent: props.member.agent, model: id || undefined, effort: undefined }),
        })}
        <Show when={efforts().length > 1}>
          {field({
            label: language.t("secondBrain.commandCentre.setups.effort"),
            options: efforts(),
            value: props.member.effort ?? "",
            onSelect: (effort) => props.onChange({ ...props.member, effort: effort || undefined }),
          })}
        </Show>
      </div>
    </fieldset>
  )
}
