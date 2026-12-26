import { createEffect, createMemo, on } from "solid-js"
import { useDialog } from "@tenon/ui/context/dialog"
import { DialogSelectModelUnpaidV2 } from "@/components/dialog-select-model-unpaid-v2"
import type { PromptInputHarnessController } from "@/components/prompt-input/harness-controls"
import { PromptModelPill } from "@/components/prompt-input/model-pill"
import { useLanguage } from "@/context/language"
import { LocalProvider, useLocal, type ModelKey, type ModelSelection } from "@/context/local"
import { ModelsProvider } from "@/context/models"
import type { PromptModel } from "@/context/prompt"
import { SDKProvider, useSDK } from "@/context/sdk"
import { useProviders } from "@/hooks/use-providers"

export type BuiltInChoice = { prefer: () => ModelKey | undefined; pick: (model: ModelKey) => void }

export const pickingModel = <M extends Pick<ModelSelection, "set">>(model: M, pick: (model: ModelKey) => void): M => ({
  ...model,
  set: (item, options) => {
    model.set(item, options)
    if (item) pick(item)
  },
})

export function FolderModelPill(props: {
  directory: string
  harness: PromptInputHarnessController
  builtIn: boolean
  onModel: (model: PromptModel | undefined) => void
  choice?: BuiltInChoice
}) {
  return (
    <ModelsProvider directory={() => props.directory}>
      <SDKProvider directory={() => props.directory}>
        <LocalProvider>
          <BuiltInPill {...props} />
        </LocalProvider>
      </SDKProvider>
    </ModelsProvider>
  )
}

function BuiltInPill(props: Parameters<typeof FolderModelPill>[0]) {
  const local = useLocal()
  const sdk = useSDK()
  const dialog = useDialog()
  const language = useLanguage()
  const providers = useProviders(() => sdk().directory)
  const paid = () =>
    providers.paid().length > 0 || providers.connected().some((provider) => Object.keys(provider.models).length > 0)

  const preferred = createMemo(() => (props.builtIn ? props.choice?.prefer() : undefined), undefined, {
    equals: (left, right) => left?.providerID === right?.providerID && left?.modelID === right?.modelID,
  })
  createEffect(
    on([preferred, () => local.model.ready()], ([model, ready]) => {
      if (!model || !ready) return
      const current = local.model.current()
      if (current?.provider.id === model.providerID && current.id === model.modelID) return
      local.model.set({ providerID: model.providerID, modelID: model.modelID })
    }),
  )
  const selection = () => (props.choice ? pickingModel(local.model, props.choice.pick) : local.model)

  createEffect(() => {
    const model = local.model.current()
    props.onModel(
      model
        ? { providerID: model.provider.id, modelID: model.id, variant: local.model.variant.current() ?? null }
        : undefined,
    )
  })

  const choose = () => {
    if (!paid()) return void dialog.show(() => <DialogSelectModelUnpaidV2 model={selection()} />)
    void import("@/components/dialog-select-model").then(({ DialogSelectModel }) =>
      dialog.show(() => <DialogSelectModel model={selection()} />),
    )
  }

  return (
    <PromptModelPill
      harness={props.harness}
      builtIn={props.builtIn}
      builtInModel={{
        name: local.model.current()?.name ?? language.t("dialog.model.select.title"),
        choose,
      }}
      builtInVariant={{
        options: () => ["default", ...local.model.variant.list()],
        current: () => local.model.variant.current() ?? "default",
        set: (value) => local.model.variant.set(value === "default" ? undefined : value),
        disabled: () => false,
      }}
    />
  )
}
