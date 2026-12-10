import { For } from "solid-js"
import { createStore } from "solid-js/store"
import { useParams } from "@solidjs/router"
import { Popover } from "@tenon/ui/popover"
import { Icon } from "@tenon/ui/v2/icon"
import { TooltipV2 } from "@tenon/ui/v2/tooltip-v2"
import { useLanguage } from "@/context/language"
import { usePermission } from "@/context/permission"
import type { PermissionMode } from "@/context/permission-auto-respond"
import { useSDK } from "@/context/sdk"
import { Choice } from "./model-pill"

const MODE_ACTION = { "data-action": "permission-mode" }

const MODES = [
  {
    id: "ask",
    icon: "shield",
    label: "secondBrain.permissionMode.ask",
    detail: "secondBrain.permissionMode.ask.detail",
  },
  {
    id: "edit",
    icon: "edit",
    label: "secondBrain.permissionMode.edit",
    detail: "secondBrain.permissionMode.edit.detail",
  },
  {
    id: "full",
    icon: "circle-check",
    label: "secondBrain.permissionMode.full",
    detail: "secondBrain.permissionMode.full.detail",
  },
] as const

export function PermissionModePill() {
  const permission = usePermission()
  const sdk = useSDK()
  const params = useParams<{ id?: string }>()
  return (
    <PermissionModeControl
      mode={permission.mode(params.id, sdk().directory)}
      onPick={(next) => permission.setMode(params.id, sdk().directory, next)}
    />
  )
}

export function PermissionModeControl(props: {
  mode: PermissionMode
  onPick: (mode: PermissionMode) => void
  label?: string
}) {
  const language = useLanguage()
  const [state, setState] = createStore({ open: false })
  const current = () => MODES.find((item) => item.id === props.mode) ?? MODES[0]
  const label = () => props.label ?? language.t("secondBrain.permissionMode.title")
  const pick = (next: PermissionMode) => {
    props.onPick(next)
    setState("open", false)
  }

  return (
    <TooltipV2 placement="top" value={`${label()}: ${language.t(current().label)}`}>
      <Popover
        open={state.open}
        onOpenChange={(open) => setState("open", open)}
        placement="top-start"
        gutter={6}
        class="w-[220px] [&_[data-slot=popover-body]]:p-1.5"
        triggerAs="button"
        triggerProps={{
          type: "button",
          ...MODE_ACTION,
          "aria-label": label(),
          class:
            "flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-3 type-control text-v2-text-text-muted transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover hover:text-v2-text-text-base data-[expanded]:bg-v2-overlay-simple-overlay-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-v2-border-border-focus motion-reduce:transition-none",
        }}
        trigger={
          <>
            <span data-slot="pill-icon" class="hidden shrink-0">
              <Icon name={current().icon} size="small" />
            </span>
            <span data-slot="pill-label" class="whitespace-nowrap">
              {language.t(current().label)}
            </span>
            <span data-slot="pill-chevron" class="flex shrink-0">
              <Icon name="chevron-down" size="small" class="shrink-0 text-v2-icon-icon-muted" />
            </span>
          </>
        }
      >
        <div role="menu" class="flex flex-col gap-px text-[13px]">
          <For each={MODES}>
            {(item) => (
              <Choice
                label={language.t(item.label)}
                detail={language.t(item.detail)}
                selected={item.id === props.mode}
                onSelect={() => pick(item.id)}
              />
            )}
          </For>
        </div>
      </Popover>
    </TooltipV2>
  )
}
