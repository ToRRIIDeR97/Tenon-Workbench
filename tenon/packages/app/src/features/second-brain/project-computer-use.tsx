import { Show, createMemo, createResource } from "solid-js"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { useServerSDK } from "@/context/server-sdk"
import { getComputerUse, listHarnessSettings } from "@/utils/server"
import { sameFields, useIsland } from "@/utils/island"
import {
  computerUseByHarness,
  computerUseNotice,
  grantRows,
  installCommand,
  type ComputerUseState,
} from "./project-computer-use-model"

export function ProjectComputerUse(props: { folder: string | undefined }) {
  const language = useLanguage()
  const platform = usePlatform()
  const serverSDK = useServerSDK()
  const server = () => ({ server: serverSDK().server.http, fetch: platform.fetch })
  const [state] = createResource(
    () => props.folder,
    (folder) => getComputerUse(server(), folder).catch(() => undefined),
  )
  const [harnesses] = createResource(
    () => props.folder,
    (folder) =>
      listHarnessSettings(server(), folder).catch(() => [] as Awaited<ReturnType<typeof listHarnessSettings>>),
  )
  const byHarness = createMemo(() =>
    computerUseByHarness(
      (harnesses.latest ?? [])
        .filter((entry) => entry.enabled)
        .map((entry) => ({ id: String(entry.id), name: entry.name, driver: String(entry.driver) })),
    ),
  )
  return (
    <Show when={state.latest}>
      {(current) => (
        <section
          data-component="project-computer-use"
          class="flex flex-col gap-2 rounded-[16px] bg-v2-background-bg-layer-01 p-4 shadow-[inset_0_0_0_1px_var(--v2-border-border-muted)]"
        >
          <div class="flex min-w-0 flex-col">
            <span class="type-section text-v2-text-text-base">{language.t("secondBrain.computerUse.title")}</span>
            <span class="type-meta text-v2-text-text-muted">
              {(current().stopped ?? 0) > 0
                ? language.plural("secondBrain.computerUse.stoppedThreads", current().stopped ?? 0, {
                    count: current().stopped ?? 0,
                  })
                : language.t("secondBrain.computerUse.description")}
            </span>
          </div>
          <Show when={computerUseNotice(current()) === "install"}>
            <p class="type-meta text-v2-text-text-muted">{language.t("secondBrain.computerUse.install")}</p>
            <code class="select-all break-all rounded-[10px] bg-v2-background-bg-base px-2.5 py-1.5 font-mono text-[11px] text-v2-text-text-base">
              {installCommand(current().platform)}
            </code>
          </Show>
          <Show when={current().platform === "darwin" && current().installed}>
            <GrantList state={current()} open={(settings) => platform.openExternal(settings)} />
          </Show>
          <Show when={current().installed && current().platform === "win32"}>
            <p class="type-meta text-v2-text-text-muted">{language.t("secondBrain.computerUse.windows")}</p>
          </Show>
          <Show when={computerUseNotice(current()) === "permissions"}>
            <p class="type-meta text-v2-text-text-muted">{language.t("secondBrain.computerUse.permissions")}</p>
            <code class="select-all break-all rounded-[10px] bg-v2-background-bg-base px-2.5 py-1.5 font-mono text-[11px] text-v2-text-text-base">
              {current().grantCommand ?? "cua-driver permissions grant"}
            </code>
          </Show>
          <div class="flex flex-col">
            <span class="type-body-compact text-v2-text-text-base">
              {language.t("secondBrain.computerUse.byHarness")}
            </span>
            <span class="type-meta text-v2-text-text-muted">
              {[
                byHarness().own.length > 0
                  ? language.t("secondBrain.computerUse.own", { names: byHarness().own.join(", ") })
                  : "",
                language.t("secondBrain.computerUse.tenons", { names: byHarness().tenon.join(", ") }),
                byHarness().none.length > 0
                  ? language.t("secondBrain.computerUse.none", { names: byHarness().none.join(", ") })
                  : "",
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </div>
        </section>
      )}
    </Show>
  )
}

function GrantList(props: { state: ComputerUseState; open: (settings: string) => void }) {
  const language = useLanguage()
  const view = createMemo(
    () => ({
      rows: grantRows(props.state).map((row) => ({
        label: language.t(row.label),
        granted: row.granted,
        settings: row.settings,
      })),
      granted: language.t("secondBrain.computerUse.granted"),
      open: language.t("secondBrain.computerUse.openPrivacy"),
    }),
    undefined,
    {
      equals: (a, b) =>
        !!a &&
        sameFields({ ...a, rows: undefined }, { ...b, rows: undefined }) &&
        a.rows.length === b.rows.length &&
        a.rows.every((row, index) => sameFields(row, b.rows[index]!)),
    },
  )
  let list!: HTMLDivElement
  useIsland(
    (bindings) => new bindings.GrantRows(list, view(), (settings) => props.open(settings)),
    view,
    (island) => island.update(view()),
  )
  return <div ref={list} class="flex flex-col divide-y divide-v2-border-border-muted" />
}
