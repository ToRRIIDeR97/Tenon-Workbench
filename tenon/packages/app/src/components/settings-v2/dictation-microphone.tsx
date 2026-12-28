import { ButtonV2 } from "@tenon/ui/v2/button-v2"
import { SelectV2 } from "@tenon/ui/v2/select-v2"
import { For, Show, createMemo, createSignal, onCleanup, onMount } from "solid-js"
import { useLanguage } from "@/context/language"
import { usePlatform, type DictationDevice, type DictationFailure } from "@/context/platform"
import { SettingsListV2 } from "./parts/list"
import { SettingsRowV2 } from "./parts/row"
import "./settings-v2.css"

type MicPhase = "idle" | "testing" | "missing" | "blocked" | "wedged" | "failed"

const METER_BARS = 24

export function DictationMicrophone() {
  const language = useLanguage()
  const platform = usePlatform()
  const dictation = () => platform.dictation
  const [devices, setDevices] = createSignal<DictationDevice[]>([])
  const [defaultName, setDefaultName] = createSignal<string | undefined>()
  const [selected, setSelected] = createSignal("")
  const [phase, setPhase] = createSignal<MicPhase>("idle")
  const [failure, setFailure] = createSignal<DictationFailure | undefined>()
  const [notice, setNotice] = createSignal<string | undefined>()
  const [testingName, setTestingName] = createSignal<string | undefined>()
  let bars: HTMLSpanElement[] = []
  let levels: number[] = []
  let frame = 0

  const deviceName = () => {
    const id = selected()
    return devices().find((device) => device.id === id)?.name ?? defaultName() ?? devices()[0]?.name
  }

  const options = createMemo(() => [
    {
      value: "",
      label: defaultName()
        ? language.t("dictation.mic.default", { name: defaultName() ?? "" })
        : language.t("dictation.mic.defaultGeneric"),
    },
    ...devices().map((device) => ({
      value: device.id,
      label: device.isDefault ? `${device.name} · ${language.t("dictation.mic.systemDefault")}` : device.name,
    })),
  ])

  const current = () => options().find((option) => option.value === selected()) ?? options()[0]

  const failureText = (error: DictationFailure) => {
    if (error.help?.key) return language.t(error.help.key as Parameters<typeof language.t>[0])
    if (error.code === "no_microphone" || error.code === "microphone_lost" || error.code === "microphone_failed")
      return language.t("dictation.mic.missing")
    if (error.code === "already_recording" || error.code === "transcribing") return language.t("dictation.mic.wedged")
    if (error.code === "microphone_busy") return language.t("dictation.error.microphone_busy")
    if (error.code === "engine_unavailable" || error.code === "engine_exited")
      return language.t(`dictation.error.${error.code}` as Parameters<typeof language.t>[0])
    return language.t("dictation.error.generic")
  }

  const statusText = () => {
    const currentPhase = phase()
    if (currentPhase === "testing")
      return language.t("dictation.mic.testing", { device: testingName() ?? deviceName() ?? "" })
    if (currentPhase === "missing") return language.t("dictation.mic.missing")
    if (currentPhase === "wedged") return language.t("dictation.mic.wedged")
    if (currentPhase === "blocked") return failure() ? failureText(failure()!) : language.t("dictation.mic.missing")
    if (currentPhase === "failed") return failure() ? failureText(failure()!) : language.t("dictation.error.generic")
    return notice() ?? language.t("dictation.mic.ready")
  }

  const warn = () => phase() === "missing" || phase() === "blocked" || phase() === "wedged" || phase() === "failed"

  const applyFailure = (error: DictationFailure) => {
    setFailure(error)
    setNotice(undefined)
    if (error.help?.key || error.code === "permission_denied") return setPhase("blocked")
    if (error.code === "already_recording" || error.code === "transcribing") return setPhase("wedged")
    if (error.code === "no_microphone" || error.code === "microphone_lost" || error.code === "microphone_failed")
      return setPhase("missing")
    setPhase("failed")
  }

  const load = async (fallbackPhase?: MicPhase) => {
    const engine = dictation()
    if (!engine?.devices) return devices()
    const list = await engine.devices().catch(() => undefined)
    if (!list) return devices()
    setDevices(list.devices)
    setDefaultName(list.defaultName)
    setSelected(list.selected ?? "")
    if (list.error) {
      applyFailure(list.error)
      return list.devices
    }
    if (list.devices.length === 0) {
      setFailure(undefined)
      setPhase(fallbackPhase ?? "missing")
      return list.devices
    }
    if (phase() === "missing" || phase() === "failed") setPhase("idle")
    return list.devices
  }

  const stopTest = async () => {
    levels = []
    setTestingName(undefined)
    await dictation()
      ?.stopTest?.()
      .catch(() => undefined)
    if (phase() === "testing") setPhase("idle")
  }

  const startTest = async () => {
    const engine = dictation()
    if (!engine?.test) return
    levels = []
    setFailure(undefined)
    setNotice(undefined)
    const device = deviceName()
    setTestingName(device)
    setPhase("testing")
    const result = await engine.test().catch(() => ({ error: { code: "engine_unavailable" } as DictationFailure }))
    setTestingName(undefined)
    if (result.error) {
      levels = []
      applyFailure(result.error)
      return
    }
    setPhase("idle")
    const tested = "name" in result ? result.name : undefined
    if (tested) setNotice(language.t("dictation.mic.tested", { device: tested }))
  }

  const checkAgain = async () => {
    if (phase() === "testing") await stopTest()
    levels = []
    const list = await load()
    if (!list || list.length === 0) {
      setFailure(undefined)
      setPhase("missing")
      return
    }
    await startTest()
  }

  const reset = async () => {
    if (phase() === "testing") await stopTest()
    levels = []
    await dictation()
      ?.reset?.()
      .catch(() => undefined)
    setFailure(undefined)
    setPhase("idle")
    setNotice(language.t("dictation.mic.resetDone"))
    await load()
  }

  const choose = async (device: string) => {
    if (phase() === "testing") await stopTest()
    setNotice(undefined)
    await dictation()
      ?.setDevice?.(device)
      .catch(() => undefined)
    setSelected(device)
    await load()
  }

  const offDevice = dictation()?.onDevice?.((change) => {
    if (change.state === "lost") {
      levels = []
      setTestingName(undefined)
      setFailure(undefined)
      setPhase("missing")
      return
    }
    void load().then((list) => {
      if (!list || list.length === 0) return
      setFailure(undefined)
      setPhase("idle")
      setNotice(
        change.name
          ? language.t("dictation.strip.back", { device: change.name })
          : language.t("dictation.strip.backNoName"),
      )
    })
  })
  const offBands = dictation()?.onBands?.((values) => {
    levels = values
  })
  const offLevel = dictation()?.onLevel((rms) => {
    if (levels.length > 0) return
    const value = Math.min(1, rms * 4)
    levels = Array.from({ length: METER_BARS }, (_, index) => {
      const distance = Math.abs(index - (METER_BARS - 1) / 2) / ((METER_BARS - 1) / 2)
      return value * (1 - distance * 0.7)
    })
  })

  onMount(() => {
    void load()
    const draw = () => {
      const active = phase() === "testing"
      bars.forEach((bar, index) => {
        const raw = active ? (levels[index] ?? 0) : 0
        bar.style.transform = `scaleY(${(0.14 + 0.86 * Math.max(0, Math.min(1, raw))).toFixed(2)})`
      })
      frame = requestAnimationFrame(draw)
    }
    frame = requestAnimationFrame(draw)
  })

  onCleanup(() => {
    cancelAnimationFrame(frame)
    offDevice?.()
    offBands?.()
    offLevel?.()
    if (phase() === "testing")
      void dictation()
        ?.stopTest?.()
        .catch(() => undefined)
  })

  return (
    <Show when={dictation()}>
      <div class="settings-v2-section" data-component="dictation-microphone" data-phase={phase()}>
        <h4 class="settings-v2-section-title">{language.t("dictation.mic.title")}</h4>
        <p class="type-meta text-v2-text-text-muted">{language.t("dictation.mic.description")}</p>
        <SettingsListV2>
          <SettingsRowV2
            title={language.t("dictation.mic.device")}
            description={language.t("dictation.mic.deviceNote")}
          >
            <SelectV2
              appearance="inline"
              data-action="dictation-mic-device"
              options={options()}
              current={current()}
              placement="bottom-end"
              gutter={6}
              value={(option) => option.value}
              label={(option) => option.label}
              onSelect={(option) => {
                if (option) void choose(option.value)
              }}
            />
          </SettingsRowV2>
          <SettingsRowV2 title={language.t("dictation.mic.level")} description={statusText()}>
            <div class="flex items-center gap-2">
              <span
                data-slot="dictation-mic-meter"
                aria-hidden="true"
                class="flex h-6 w-[120px] items-center gap-[2px]"
              >
                <For each={Array.from({ length: METER_BARS })}>
                  {() => (
                    <span
                      ref={(element) => {
                        bars.push(element)
                      }}
                      class="h-full flex-1 origin-center rounded-[2px] bg-v2-background-bg-accent"
                      style={{ transform: "scaleY(0.14)" }}
                    />
                  )}
                </For>
              </span>
              <Show when={phase() === "testing"}>
                <ButtonV2 size="small" variant="tonal" data-action="dictation-mic-stop" onClick={() => void stopTest()}>
                  {language.t("dictation.mic.stopTest")}
                </ButtonV2>
              </Show>
              <Show when={phase() === "idle"}>
                <ButtonV2
                  size="small"
                  variant="tonal"
                  data-action="dictation-mic-test"
                  onClick={() => void startTest()}
                >
                  {language.t("dictation.mic.test")}
                </ButtonV2>
              </Show>
              <Show when={phase() === "missing" || phase() === "failed"}>
                <ButtonV2
                  size="small"
                  variant="contrast"
                  data-action="dictation-mic-check"
                  onClick={() => void checkAgain()}
                >
                  {language.t("dictation.mic.checkAgain")}
                </ButtonV2>
              </Show>
              <Show when={phase() === "blocked"}>
                <ButtonV2
                  size="small"
                  variant="contrast"
                  data-action="dictation-mic-open-settings"
                  onClick={() => void dictation()?.openPermissionSettings()}
                >
                  {language.t("dictation.permission.open")}
                </ButtonV2>
              </Show>
              <Show when={phase() === "wedged"}>
                <ButtonV2
                  size="small"
                  variant="contrast"
                  data-action="dictation-mic-reset"
                  onClick={() => void reset()}
                >
                  {language.t("dictation.mic.reset")}
                </ButtonV2>
              </Show>
            </div>
          </SettingsRowV2>
        </SettingsListV2>
        <Show when={warn()}>
          <p class="type-meta text-v2-state-fg-warning" role="alert" data-slot="dictation-mic-alert">
            {statusText()}
          </p>
        </Show>
      </div>
    </Show>
  )
}
