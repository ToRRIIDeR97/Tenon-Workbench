import { useNavigate } from "@solidjs/router"
import { ButtonV2 } from "@tenon/ui/v2/button-v2"
import { TextInputV2 } from "@tenon/ui/v2/text-input-v2"
import { Match, Show, Switch, createMemo } from "solid-js"
import type { GithubTaskRow as IslandRow } from "@tenon/ui-leptos"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { useServer } from "@/context/server"
import { useServerSDK } from "@/context/server-sdk"
import { sessionHref } from "@/utils/session-route"
import { projectGithubWork } from "@/utils/server"
import { createCachedResource } from "@/utils/page-cache"
import { sameFields, useIsland } from "@/utils/island"
import { githubTaskRows, type GithubTaskRow, type GithubWork } from "./github-tasks"

const [repoSaves, setRepoSaves] = createStore<Record<string, number>>({})

export function ProjectGithubTasks(props: {
  projectId: string
  folder: string | undefined
  show: "open" | "all"
  linked?: ReadonlySet<number>
}) {
  const language = useLanguage()
  const platform = usePlatform()
  const serverSDK = useServerSDK()
  const server = useServer()
  const navigate = useNavigate()
  const refresh = { next: false }
  const [work, workActions] = createCachedResource(
    `github.work:${server.key}`,
    () => (props.folder ? { folder: props.folder, saved: repoSaves[props.folder] ?? 0 } : undefined),
    (input): Promise<GithubWork> => {
      const options = refresh.next ? { refresh: true } : {}
      refresh.next = false
      return projectGithubWork({ server: serverSDK().server.http, fetch: platform.fetch }, input.folder, options).catch(
        (error: unknown) => ({ status: "error", message: error instanceof Error ? error.message : String(error) }),
      )
    },
  )
  const rows = createMemo(() => {
    const value = work.latest
    return value?.status === "ok" ? githubTaskRows(value, props.show, Date.now(), props.linked) : []
  })
  const refetch = () => {
    refresh.next = true
    void workActions.refetch()
  }
  const openCount = () => {
    const value = work.latest
    return value?.status === "ok" ? value.issues.filter((issue) => issue.state === "open").length : 0
  }

  return (
    <Show when={props.folder ? work.latest : undefined}>
      {(value) => (
        <div data-component="project-github-tasks" class="flex flex-col divide-y divide-v2-border-border-muted">
          <div class="flex min-h-10 flex-wrap items-center gap-2 px-4 py-1.5">
            <span class="type-caption text-v2-text-text-muted">
              {value().status === "ok"
                ? language.t("secondBrain.github.header", {
                    repo: (value() as { repo: string }).repo,
                    count: openCount(),
                  })
                : language.t("secondBrain.github.title")}
            </span>
            <span class="flex-1" />
            <ButtonV2 size="small" variant="ghost" icon="reset" disabled={work.loading} onClick={() => void refetch()}>
              {language.t("secondBrain.github.refresh")}
            </ButtonV2>
          </div>
          <Switch>
            <Match when={value().status === "no-repo"}>
              <p class="px-4 py-2 type-meta text-v2-text-text-muted">{language.t("secondBrain.github.noRepo")}</p>
            </Match>
            <Match when={value().status === "no-gh"}>
              <p class="px-4 py-2 type-meta text-v2-text-text-muted">{language.t("secondBrain.github.noGh")}</p>
            </Match>
            <Match when={value().status === "signed-out"}>
              <p class="px-4 py-2 type-meta text-v2-text-text-muted">{language.t("secondBrain.github.signedOut")}</p>
            </Match>
            <Match when={value().status === "error"}>
              <p class="px-4 py-2 type-meta text-v2-text-text-muted">
                {language.t("secondBrain.github.failed", { message: (value() as { message: string }).message })}
              </p>
            </Match>
            <Match when={value().status === "ok" && rows().length === 0}>
              <p class="px-4 py-2 type-meta text-v2-text-text-muted">{language.t("secondBrain.github.none")}</p>
            </Match>
          </Switch>
          <GithubTaskList
            rows={rows()}
            open={(url) => platform.openExternal(url)}
            openThread={(id) => navigate(sessionHref(server.key, id))}
          />
        </div>
      )}
    </Show>
  )
}

function GithubTaskList(props: {
  rows: ReadonlyArray<GithubTaskRow>
  open: (url: string) => void
  openThread: (id: string) => void
}) {
  const language = useLanguage()
  const view = (row: GithubTaskRow): IslandRow => {
    const pull = row.pulls.find((item) => item.state === "open") ?? row.pulls[0]
    const detail = [
      row.kind === "pull" ? "" : `#${row.number}`,
      pull
        ? row.kind === "issue" && row.done && pull.state === "merged"
          ? language.t("secondBrain.github.doneWhenMerged", { number: pull.number })
          : language.t("secondBrain.github.pull", { number: pull.number })
        : "",
      row.author ? language.t("secondBrain.github.by", { author: row.author }) : "",
    ]
      .filter(Boolean)
      .join(" · ")
    const badge = row.status
      ? language.t(`secondBrain.github.status.${row.status}`)
      : row.done
        ? ""
        : language.t("secondBrain.github.issue")
    const tone = !row.status
      ? "issue"
      : row.status === "checks-failing" || row.status === "changes-requested"
        ? "warn"
        : "muted"
    return {
      key: `${row.kind}:${row.number}`,
      pull: row.kind === "pull",
      number: row.number,
      url: row.url,
      done: row.done,
      title: row.title,
      detail,
      badge,
      tone,
      thread: row.thread
        ? {
            id: row.thread.id,
            title: row.thread.title,
            label: language.t("secondBrain.github.fromThread", { title: row.thread.title }),
          }
        : null,
    }
  }
  const rows = createMemo(() => props.rows.map(view), [], {
    equals: (a, b) =>
      a.length === b.length &&
      a.every((row, index) => {
        const other = b[index]!
        const { thread, ...rest } = row
        const { thread: next, ...others } = other
        return sameFields(rest, others) && (thread === next || (!!thread && !!next && sameFields(thread, next)))
      }),
  })
  let list!: HTMLUListElement
  useIsland(
    (bindings) =>
      new bindings.GithubTaskRows(
        list,
        rows(),
        (url) => props.open(url),
        (id) => props.openThread(id),
      ),
    rows,
    (island) => island.update(rows()),
  )
  return <ul ref={list} class="flex flex-col divide-y divide-v2-border-border-muted" />
}

export function ProjectRepository(props: { folder: string | undefined }) {
  const language = useLanguage()
  const platform = usePlatform()
  const serverSDK = useServerSDK()
  const server = () => ({ server: serverSDK().server.http, fetch: platform.fetch })
  const [edit, setEdit] = createStore({ open: false, value: "", busy: false })
  const [work, { mutate }] = createCachedResource(
    `github.repository:${serverSDK().server.http.url}`,
    () => props.folder,
    (folder): Promise<GithubWork> =>
      projectGithubWork(server(), folder, {}).catch((error: unknown) => ({
        status: "error",
        message: error instanceof Error ? error.message : String(error),
      })),
  )
  const current = () => {
    const value = work.latest
    return value?.status === "ok" ? value : undefined
  }
  const save = () => {
    const folder = props.folder
    if (!folder || edit.busy) return
    setEdit("busy", true)
    void projectGithubWork(server(), folder, { repo: edit.value.trim(), save: true })
      .then((next) => {
        mutate(next)
        setRepoSaves(folder, (count = 0) => count + 1)
        setEdit({ open: false, busy: false })
      })
      .catch((error: unknown) => {
        setEdit("busy", false)
        mutate({ status: "error", message: error instanceof Error ? error.message : String(error) })
      })
  }
  return (
    <Show when={props.folder ? work.latest : undefined}>
      <section
        data-component="project-repository"
        class="flex flex-col gap-2 rounded-[16px] bg-v2-background-bg-layer-01 p-4 shadow-[inset_0_0_0_1px_var(--v2-border-border-muted)]"
      >
        <div class="flex items-center gap-3">
          <div class="flex min-w-0 flex-1 flex-col">
            <span class="type-section text-v2-text-text-base">{language.t("secondBrain.github.repository")}</span>
            <span class="break-words type-meta text-v2-text-text-muted">
              {current()
                ? language.t(
                    current()!.source === "project"
                      ? "secondBrain.github.repoFromProject"
                      : "secondBrain.github.repoFromOrigin",
                    { repo: current()!.repo },
                  )
                : work.latest?.status === "no-gh"
                  ? language.t("secondBrain.github.noGh")
                  : work.latest?.status === "signed-out"
                    ? language.t("secondBrain.github.signedOut")
                    : work.latest?.status === "error"
                      ? language.t("secondBrain.github.failed", {
                          message: (work.latest as { message: string }).message,
                        })
                      : language.t("secondBrain.github.repoNone")}
            </span>
          </div>
          <ButtonV2
            size="small"
            variant="ghost"
            aria-expanded={edit.open}
            onClick={() => setEdit({ open: !edit.open, value: current()?.repo ?? "" })}
          >
            {language.t("secondBrain.github.change")}
          </ButtonV2>
        </div>
        <Show when={edit.open}>
          <form
            class="flex flex-wrap items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault()
              save()
            }}
          >
            <TextInputV2
              type="text"
              class="min-w-0 flex-1 font-mono"
              value={edit.value}
              placeholder={language.t("secondBrain.github.repositoryPlaceholder")}
              aria-label={language.t("secondBrain.github.repository")}
              onInput={(event) => setEdit("value", event.currentTarget.value)}
            />
            <ButtonV2 type="submit" size="small" variant="contrast" disabled={edit.busy}>
              {language.t("common.save")}
            </ButtonV2>
          </form>
        </Show>
      </section>
    </Show>
  )
}
