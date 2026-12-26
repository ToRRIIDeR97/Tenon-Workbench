import { useQuery } from "@tanstack/solid-query"
import { Harness } from "@tenon/schema/harness"
import { createEffect, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { FolderModelPill, type BuiltInChoice } from "@/components/prompt-input/folder-model-pill"
import type { PromptInputHarnessController } from "@/components/prompt-input/harness-controls"
import { MODEL_RETRIES, MODEL_RETRY_MS, defaultModel } from "@/components/prompt-input/harness-controller"
import { harnessRetryDelay, withRememberedModels } from "@/components/prompt-input/harness-memory"
import { PromptModelPill } from "@/components/prompt-input/model-pill"
import { preferredDefaultHarness, rememberingHarness } from "@/components/prompt-input/harness-choice"
import { usePlatform } from "@/context/platform"
import type { PromptModel } from "@/context/prompt"
import { useServer } from "@/context/server"
import { useServerSDK } from "@/context/server-sdk"
import { useSettings, withVisibleModels } from "@/context/settings"
import { listHarnessesRemembered, rememberedHarnesses } from "@/utils/server"

export type ComposerHarness = ReturnType<typeof createComposerHarness>

type BoundHarness = {
  instanceID: Harness.InstanceID
  model?: Harness.ModelSelection
  locked: boolean
  set: (instanceID: Harness.InstanceID, model?: Harness.ModelSelection) => void
}

export function createComposerHarness(input: {
  scope: string
  directory: () => string
  initial: () => { harnessID: string; model?: Harness.ModelSelection } | undefined
  bound?: () => BoundHarness | undefined
  builtIn?: BuiltInChoice
}) {
  const settings = useSettings()
  const platform = usePlatform()
  const server = useServer()
  const serverSDK = useServerSDK()
  const [state, setState] = createStore({
    harnessInstanceID: Harness.CodeTonomy as Harness.InstanceID,
    harnessModel: undefined as Harness.ModelSelection | undefined,
    builtInModel: undefined as PromptModel | undefined,
    picked: false,
  })
  createEffect(() => {
    const choice = input.initial()
    if (!choice || state.picked) return
    setState({ harnessInstanceID: Harness.InstanceID.make(choice.harnessID), harnessModel: choice.model })
  })

  const query = useQuery(() => ({
    queryKey: [input.scope, "harnesses", server.key, input.directory()],
    enabled: !!input.directory(),
    queryFn: () =>
      listHarnessesRemembered({ server: serverSDK().server.http, fetch: platform.fetch }, input.directory()),
    placeholderData: () => rememberedHarnesses(serverSDK().server.http.url, input.directory()),
    staleTime: 30_000,
    refetchOnMount: true,
    retry: true,
    retryDelay: (failures) => harnessRetryDelay(failures),
    refetchInterval: (current) => {
      const selected = current.state.data?.find((item) => item.id === state.harnessInstanceID)
      const waiting =
        selected?.driver !== Harness.OpenCodeDriver && selected?.status === "available" && selected.models.length === 0
      return waiting && current.state.dataUpdateCount <= MODEL_RETRIES ? MODEL_RETRY_MS : false
    },
  }))
  const remembered = () => rememberedHarnesses(serverSDK().server.http.url, input.directory())
  const instances = () =>
    withRememberedModels(query.isPending ? remembered() : query.data, remembered())?.map((item) =>
      withVisibleModels(item, settings.harnesses.hiddenModels(item.id), settings.harnesses.hiddenProviders(item.id)),
    )
  createEffect(() => {
    if (query.isPending) return
    const available = instances()
    if (!available) return
    const current = available.find((instance) => instance.id === state.harnessInstanceID)
    if (current?.status !== "available") {
      if (query.isPlaceholderData) return
      const fallback = preferredDefaultHarness(available)
      if (fallback) setState({ harnessInstanceID: fallback.id, harnessModel: defaultModel(fallback) })
      return
    }
    if (current.models.some((model) => model.id === state.harnessModel?.id)) return
    setState("harnessModel", defaultModel(current))
  })

  const bound = () => input.bound?.()
  const harnessID = () => bound()?.instanceID ?? state.harnessInstanceID
  const harnessModel = () => {
    const target = bound()
    return target ? target.model : state.harnessModel
  }
  const controller: PromptInputHarnessController = {
    instances,
    loading: () => query.isPending && !remembered(),
    revalidate: () => void (query.isStale && query.refetch()),
    harnessLocked: () => bound()?.locked === true,
    current: harnessID,
    select: (instanceID) => {
      const next = instances()?.find((instance) => instance.id === instanceID)
      const target = bound()
      if (target) return target.set(instanceID, next ? defaultModel(next) : undefined)
      setState({ harnessInstanceID: instanceID, harnessModel: next ? defaultModel(next) : undefined, picked: true })
    },
    model: {
      current: harnessModel,
      set: (model) => {
        const target = bound()
        if (target) return target.set(target.instanceID, model)
        setState("harnessModel", model)
      },
    },
  }

  const builtIn = () =>
    (instances()?.find((item) => item.id === harnessID())?.driver ??
      (harnessID() === Harness.OpenCode ? Harness.OpenCodeDriver : undefined)) === Harness.OpenCodeDriver

  return {
    controller,
    directory: input.directory,
    builtIn,
    waiting: () => query.isPending && harnessID() !== Harness.OpenCode,
    harnessID,
    harnessModel,
    builtInModel: () => (builtIn() ? state.builtInModel : undefined),
    builtInChoice: input.builtIn,
    setBuiltInModel: (model: PromptModel | undefined) => setState("builtInModel", model),
  }
}

export function ComposerModelPill(props: { harness: ComposerHarness }) {
  const settings = useSettings()
  const controller = rememberingHarness(props.harness.controller, settings.harnesses.setLastUsed)
  return (
    <Show
      when={props.harness.directory()}
      keyed
      fallback={<PromptModelPill harness={controller} builtIn={props.harness.builtIn()} />}
    >
      {(folder) => (
        <FolderModelPill
          directory={folder}
          harness={controller}
          builtIn={props.harness.builtIn()}
          onModel={props.harness.setBuiltInModel}
          choice={props.harness.builtInChoice}
        />
      )}
    </Show>
  )
}
