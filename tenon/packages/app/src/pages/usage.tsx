import { useNavigate } from "@solidjs/router"
import { Harness } from "@tenon/schema/harness"
import { ButtonV2 } from "@tenon/ui/v2/button-v2"
import { Icon } from "@tenon/ui/v2/icon"
import { SegmentedControlItemV2, SegmentedControlV2 } from "@tenon/ui/v2/segmented-control-v2"
import { SelectV2 } from "@tenon/ui/v2/select-v2"
import { createMemo, createSignal, For, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { createCachedResource } from "@/utils/page-cache"
import { HarnessIcon } from "@/components/harness-icon"
import { PageEmpty, PageFrame, PageHeader, dashboardCardClass, pageDashboardColumnClass } from "@/components/page"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { usePlatform } from "@/context/platform"
import { useServer } from "@/context/server"
import { useServerSDK } from "@/context/server-sdk"
import { readUsage, type UsageSort, type UsageSummary, type UsageThread } from "@/features/second-brain/client"
import {
  bucketDays,
  composition,
  dayDate,
  fillDays,
  folderName,
  formatCost,
  formatTokens,
  localDay,
  totalTokens,
  USAGE_RANGES,
  usageWindow,
  type DayBar,
  type TokenKind,
  type UsageRange,
} from "@/features/usage/usage-model"
import { settled } from "@/utils/resource"
import { sessionHref } from "@/utils/session-route"

const MAX_BARS = 45

const USAGE_SORTS: ReadonlyArray<UsageSort> = ["tokens", "cost", "recent"]

const DEFAULT_CUSTOM_DAYS = 29

const dateField =
  "h-9 min-w-0 rounded-full bg-v2-background-bg-base px-3 type-control text-v2-text-text-base outline-none [box-shadow:inset_0_0_0_1px_var(--v2-border-border-base)] focus:[box-shadow:inset_0_0_0_2px_var(--v2-border-border-focus)]"

const KIND_FILL: Record<TokenKind, string> = {
  input: "var(--v2-background-bg-accent)",
  output: "color-mix(in srgb, var(--v2-background-bg-accent) 62%, var(--v2-background-bg-base))",
  reasoning: "color-mix(in srgb, var(--v2-background-bg-accent) 34%, var(--v2-background-bg-base))",
  cacheWrite: "var(--v2-background-bg-layer-04)",
  cacheRead: "var(--v2-background-bg-layer-03)",
}

const HARNESS_NAMES: Record<string, string> = {
  [Harness.OpenCodeAcp]: "OpenCode",
  [Harness.ClaudeCode]: "Claude Code",
  [Harness.Codex]: "Codex",
  [Harness.Antigravity]: "Antigravity",
  [Harness.CodeTonomy]: Harness.DefaultAgentName,
  "command-code": "Command Code",
  gemini: "Gemini CLI",
}

const grow = "transition-transform duration-long ease-emphasized-decelerate motion-reduce:transition-none"

export default function UsagePage() {
  const language = useLanguage()
  const layout = useLayout()
  const platform = usePlatform()
  const server = useServer()
  const serverSDK = useServerSDK()
  const navigate = useNavigate()
  const [filter, setFilter] = createStore({
    range: "month" as UsageRange,
    from: "",
    to: "",
    harness: "",
    model: "",
    sort: "tokens" as UsageSort,
  })
  const range = () => filter.range
  const [revealed, setRevealed] = createSignal(false)
  const [hovered, setHovered] = createSignal<number>()
  const [open, setOpen] = createSignal<string>()
  const locale = () => language.intl()

  const request = createMemo(() => usageWindow(filter.range, { from: filter.from, to: filter.to }, Date.now()))
  const [usage, { refetch }] = createCachedResource(
    `usage:${server.key}`,
    () => ({
      range: filter.range,
      from: filter.range === "custom" ? filter.from : "",
      to: filter.range === "custom" ? filter.to : "",
      harness: filter.harness,
      model: filter.model,
      sort: filter.sort,
      workspace: layout.home.workspace() ?? "",
    }),
    (input) => {
      const window = usageWindow(input.range, input, Date.now())
      return readUsage(
        {
          server: serverSDK().server,
          fetch: platform.fetch,
          target: { directory: input.workspace || undefined },
        },
        {
          since: window.since,
          until: window.until,
          offset: new Date().getTimezoneOffset(),
          harness: input.harness || undefined,
          model: input.model || undefined,
          sort: input.sort,
        },
      )
    },
  )
  const summary = () => settled(usage)
  const total = () => {
    const value = summary()
    return value ? totalTokens(value.totals) : 0
  }
  const bars = createMemo(() => {
    const value = summary()
    if (!value) return []
    return bucketDays(fillDays(value.days, request().since, request().end), MAX_BARS)
  })
  const maxBar = () => Math.max(1, ...bars().map((bar) => bar.total))
  const maxHarness = () => Math.max(1, ...(summary()?.harnesses.map((item) => item.total) ?? []))

  onMount(() => requestAnimationFrame(() => requestAnimationFrame(() => setRevealed(true))))

  const harnessName = (id: string) =>
    id === Harness.OpenCode ? language.t("harness.tenonWorkbench") : (HARNESS_NAMES[id] ?? id)
  const tokens = (value: number) => formatTokens(value, locale())
  const dayLabel = (day: string) => dayDate(day).toLocaleDateString(locale(), { month: "short", day: "numeric" })
  const openThread = (id: string) => navigate(sessionHref(server.key, id))
  const kindLabel = (kind: TokenKind) => language.t(`secondBrain.usage.kind.${kind}`)
  const rangeLabel = (value: UsageRange) => language.t(`secondBrain.usage.range.${value}`)
  const sortLabel = (value: UsageSort) => language.t(`secondBrain.usage.sort.${value}`)
  const available = createMemo<UsageSummary["available"]>((known) => summary()?.available ?? known, [])
  const harnessOptions = createMemo(() => {
    const ids = available().map((item) => item.harness)
    const shown = filter.harness && !ids.includes(filter.harness) ? [...ids, filter.harness] : ids
    return [
      { value: "", label: language.t("secondBrain.usage.filter.allHarnesses") },
      ...shown.map((id) => ({ value: id, label: harnessName(id) })),
    ]
  })
  const modelsFor = (harness: string) =>
    available()
      .filter((item) => !harness || item.harness === harness)
      .flatMap((item) => item.models)
  const modelOptions = createMemo(() => {
    const models = modelsFor(filter.harness)
    const shown = [...new Set(filter.model ? [...models, filter.model] : models)].sort()
    return [
      { value: "", label: language.t("secondBrain.usage.filter.allModels") },
      ...shown.map((model) => ({ value: model, label: model })),
    ]
  })
  const filtered = () => !!filter.harness || !!filter.model
  const pickRange = (value: UsageRange) => {
    setOpen(undefined)
    if (value !== "custom") return setFilter("range", value)
    const now = Date.now()
    const since = request().since || dayDate(summary()?.days[0]?.day ?? localDay(now)).getTime()
    setFilter({
      range: "custom",
      from: filter.from || localDay(Math.max(since, now - DEFAULT_CUSTOM_DAYS * 24 * 60 * 60 * 1000)),
      to: filter.to || localDay(now),
    })
  }
  const pickDays = (bar: DayBar) => {
    setOpen(undefined)
    setHovered(undefined)
    setFilter({ range: "custom", from: bar.day, to: bar.last })
  }
  const longDay = (day: string) =>
    dayDate(day).toLocaleDateString(locale(), { month: "short", day: "numeric", year: "numeric" })
  const summaryLabel = () => {
    if (filter.range !== "custom") return language.t(`secondBrain.usage.summary.${filter.range}`)
    const ordered = filter.from <= filter.to ? [filter.from, filter.to] : [filter.to, filter.from]
    if (ordered[0] === ordered[1])
      return language.t("secondBrain.usage.summary.customDay", { day: longDay(ordered[0]) })
    return language.t("secondBrain.usage.summary.custom", { from: longDay(ordered[0]), to: longDay(ordered[1]) })
  }
  const emptyTitle = () => {
    if (filtered()) return language.t("secondBrain.usage.empty.filteredTitle")
    if (filter.range === "custom") return language.t("secondBrain.usage.empty.customTitle")
    if (filter.range === "today") return language.t("secondBrain.usage.empty.todayTitle")
    return language.t("secondBrain.usage.empty.rangeTitle", {
      range: rangeLabel(filter.range).toLocaleLowerCase(locale()),
    })
  }
  const emptyBody = () =>
    language.t(filtered() ? "secondBrain.usage.empty.filteredBody" : "secondBrain.usage.empty.rangeBody")
  const dayRangeLabel = (bar: DayBar) =>
    bar.day === bar.last ? dayLabel(bar.day) : `${dayLabel(bar.day)} – ${dayLabel(bar.last)}`
  const cacheShare = () => {
    const value = summary()
    const sum = total()
    if (!value || sum <= 0) return "0%"
    return `${Math.round((value.totals.cacheRead / sum) * 100)}%`
  }
  const axis = () => {
    const list = bars()
    const last = list.length - 1
    const picks = [...new Set([0, Math.round(last / 3), Math.round((last * 2) / 3), last])].filter(
      (index) => index >= 0,
    )
    return picks.map((index) => list[index])
  }

  return (
    <PageFrame labelledBy="usage-title" class="@container">
      <PageHeader
        id="usage-title"
        column="dashboard"
        title={language.t("secondBrain.usage.title")}
        actions={
          <div class="-m-1 max-w-full overflow-x-auto p-1 no-scrollbar">
            <SegmentedControlV2
              class="[&_button]:!px-2.5 @min-[440px]:[&_button]:!px-3.5"
              aria-label={language.t("secondBrain.usage.range.label")}
              value={range()}
              onChange={(value) => {
                const next = USAGE_RANGES.find((item) => item === value)
                if (next) pickRange(next)
              }}
            >
              <For each={USAGE_RANGES}>
                {(value) => <SegmentedControlItemV2 value={value}>{rangeLabel(value)}</SegmentedControlItemV2>}
              </For>
            </SegmentedControlV2>
          </div>
        }
      />
      <div
        data-slot="usage-filters"
        class="mx-auto flex w-full max-w-[1040px] flex-wrap items-center gap-2 px-6 pt-1 pb-2 sm:px-10 @min-[1400px]:max-w-none"
      >
        <Show when={filter.range === "custom"}>
          <label class="flex items-center gap-1.5 type-meta text-v2-text-text-muted">
            {language.t("secondBrain.usage.filter.from")}
            <input
              type="date"
              data-action="usage-from"
              class={dateField}
              value={filter.from}
              max={localDay(Date.now())}
              onChange={(event) => event.currentTarget.value && setFilter("from", event.currentTarget.value)}
            />
          </label>
          <label class="flex items-center gap-1.5 type-meta text-v2-text-text-muted">
            {language.t("secondBrain.usage.filter.to")}
            <input
              type="date"
              data-action="usage-to"
              class={dateField}
              value={filter.to}
              max={localDay(Date.now())}
              onChange={(event) => event.currentTarget.value && setFilter("to", event.currentTarget.value)}
            />
          </label>
        </Show>
        <Show when={available().length > 0 || filtered()}>
          <SelectV2
            data-action="usage-harness"
            aria-label={language.t("secondBrain.usage.filter.harness")}
            options={harnessOptions()}
            current={harnessOptions().find((option) => option.value === filter.harness)}
            value={(option) => (option.value ? `harness:${option.value}` : "all")}
            label={(option) => option.label}
            class="!w-full min-w-0 sm:!w-48"
            sameWidth={false}
            onSelect={(option) => {
              if (!option) return
              setOpen(undefined)
              setFilter({
                harness: option.value,
                model: filter.model && modelsFor(option.value).includes(filter.model) ? filter.model : "",
              })
            }}
          />
          <SelectV2
            data-action="usage-model"
            aria-label={language.t("secondBrain.usage.filter.model")}
            options={modelOptions()}
            current={modelOptions().find((option) => option.value === filter.model)}
            value={(option) => (option.value ? `model:${option.value}` : "all")}
            label={(option) => option.label}
            class="!w-full min-w-0 sm:!w-56"
            sameWidth={false}
            onSelect={(option) => {
              if (!option) return
              setOpen(undefined)
              setFilter("model", option.value)
            }}
          />
        </Show>
        <Show when={filtered()}>
          <ButtonV2
            variant="ghost-muted"
            size="small"
            data-action="usage-clear-filters"
            onClick={() => setFilter({ harness: "", model: "" })}
          >
            {language.t("secondBrain.usage.filter.clear")}
          </ButtonV2>
        </Show>
      </div>
      <Show
        when={summary()}
        fallback={
          <Show when={usage.error} fallback={<PageEmpty loading title={language.t("secondBrain.usage.loading")} />}>
            <PageEmpty
              error
              title={language.t("secondBrain.usage.error.title")}
              action={
                <ButtonV2 variant="neutral" size="small" onClick={() => void refetch()}>
                  {language.t("secondBrain.usage.retry")}
                </ButtonV2>
              }
            >
              {language.t("secondBrain.usage.error.body")}
            </PageEmpty>
          </Show>
        }
      >
        {(value) => (
          <Show
            when={total() > 0}
            fallback={
              <Show
                when={range() !== "all" || filtered()}
                fallback={
                  <PageEmpty title={language.t("secondBrain.usage.empty.title")}>
                    {language.t("secondBrain.usage.empty.body")}
                  </PageEmpty>
                }
              >
                <PageEmpty title={emptyTitle()}>{emptyBody()}</PageEmpty>
              </Show>
            }
          >
            <div
              class={`${pageDashboardColumnClass} grid gap-x-7 gap-y-6 @min-[900px]:grid-cols-[minmax(0,1fr)_minmax(0,1.08fr)] @min-[1400px]:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)] @min-[1400px]:gap-x-12`}
              data-component="usage-page"
              aria-busy={usage.loading}
            >
              <div class="contents @min-[1400px]:flex @min-[1400px]:min-w-0 @min-[1400px]:flex-col @min-[1400px]:gap-6">
                <section
                  class={`${dashboardCardClass} overflow-hidden @min-[900px]:col-span-2 @min-[1400px]:col-span-1`}
                  aria-label={language.t("secondBrain.usage.composition")}
                >
                  <dl class="m-0 grid grid-cols-2 @min-[640px]:grid-cols-4">
                    <div class="flex min-w-0 flex-col-reverse justify-end gap-0.5 px-3.5 py-3 sm:px-4">
                      <dt class="type-meta leading-4 text-v2-text-text-muted">{summaryLabel()}</dt>
                      <dd
                        data-slot="usage-total"
                        class="m-0 type-page-title tabular-nums text-v2-text-text-base @min-[440px]:type-display"
                      >
                        {tokens(total())}
                      </dd>
                    </div>
                    <div class="flex min-w-0 flex-col-reverse justify-end gap-0.5 border-l border-v2-border-border-muted px-3.5 py-3 sm:px-4">
                      <dt class="type-meta leading-4 text-v2-text-text-muted">
                        {language.t("secondBrain.usage.kpi.cost")}
                      </dt>
                      <dd class="m-0 type-page-title tabular-nums text-v2-text-text-base @min-[440px]:type-display">
                        {formatCost(value().cost, locale())}
                      </dd>
                    </div>
                    <div class="flex min-w-0 flex-col-reverse justify-end gap-0.5 border-t border-v2-border-border-muted px-3.5 py-3 sm:px-4 @min-[640px]:border-t-0 @min-[640px]:border-l">
                      <dt class="type-meta leading-4 text-v2-text-text-muted">
                        {language.t("secondBrain.usage.kpi.cachedOf", { cached: tokens(value().totals.cacheRead) })}
                      </dt>
                      <dd class="m-0 type-page-title tabular-nums text-v2-text-text-base @min-[440px]:type-display">
                        {cacheShare()}
                      </dd>
                    </div>
                    <div class="flex min-w-0 flex-col-reverse justify-end gap-0.5 border-t border-l border-v2-border-border-muted px-3.5 py-3 sm:px-4 @min-[640px]:border-t-0">
                      <dt class="type-meta leading-4 text-v2-text-text-muted">
                        {language.t("secondBrain.usage.kpi.threads")}
                      </dt>
                      <dd class="m-0 type-page-title tabular-nums text-v2-text-text-base @min-[440px]:type-display">
                        {value().threads}
                      </dd>
                    </div>
                  </dl>
                  <div class="flex flex-col gap-2.5 border-t border-v2-border-border-muted px-4 py-3">
                    <div class="flex h-2.5 gap-0.5 overflow-hidden rounded-full" aria-hidden="true">
                      <For each={composition(value().totals).filter((part) => part.share > 0)}>
                        {(part, index) => (
                          <span
                            class={`block h-full shrink-0 origin-left ${grow}`}
                            style={{
                              width: `max(3px, calc(${part.share * 100}% - 2px))`,
                              background: KIND_FILL[part.kind],
                              transform: revealed() ? "scaleX(1)" : "scaleX(0)",
                              "transition-delay": `${index() * 70 + 120}ms`,
                            }}
                          />
                        )}
                      </For>
                    </div>
                    <ul class="flex flex-wrap gap-x-4 gap-y-1.5 type-meta">
                      <For each={composition(value().totals)}>
                        {(part) => (
                          <li class="flex items-center gap-1.5">
                            <span class="size-2 shrink-0 rounded-full" style={{ background: KIND_FILL[part.kind] }} />
                            <span class="text-v2-text-text-muted">{kindLabel(part.kind)}</span>
                            <span class="text-v2-text-text-base tabular-nums">{tokens(part.value)}</span>
                          </li>
                        )}
                      </For>
                    </ul>
                  </div>
                </section>

                <section
                  class={`${dashboardCardClass} flex flex-col gap-3 p-4 sm:p-5 @min-[900px]:col-span-2 @min-[1400px]:col-span-1`}
                  aria-labelledby="usage-by-day"
                >
                  <div class="flex flex-wrap items-center gap-x-4 gap-y-1">
                    <h2 id="usage-by-day" class="flex-1 type-section text-v2-text-text-base">
                      {language.t("secondBrain.usage.byDay")}
                    </h2>
                    <div class="flex flex-wrap items-center gap-x-4 gap-y-1">
                      <span class="flex items-center gap-1.5 type-meta text-v2-text-text-muted">
                        <span class="size-2 rounded-full" style={{ background: KIND_FILL.input }} />
                        {language.t("secondBrain.usage.day.fresh")}
                      </span>
                      <span class="flex items-center gap-1.5 type-meta text-v2-text-text-muted">
                        <span class="size-2 rounded-full" style={{ background: KIND_FILL.cacheRead }} />
                        {language.t("secondBrain.usage.day.cached")}
                      </span>
                    </div>
                  </div>
                  <div class="grid grid-cols-[auto_minmax(0,1fr)] items-stretch gap-x-3 gap-y-2">
                    <div
                      class="relative mt-1 min-w-9 text-right type-caption tabular-nums text-v2-text-text-muted select-none"
                      aria-hidden="true"
                    >
                      <span class="invisible block">{tokens(maxBar())}</span>
                      <span class="absolute right-0 bottom-full translate-y-1/2 leading-none">{tokens(maxBar())}</span>
                      <span class="absolute right-0 bottom-[66.6667%] translate-y-1/2 leading-none">
                        {tokens(Math.round((maxBar() * 2) / 3))}
                      </span>
                      <span class="absolute right-0 bottom-[33.3333%] translate-y-1/2 leading-none">
                        {tokens(Math.round(maxBar() / 3))}
                      </span>
                      <span class="absolute right-0 bottom-0 leading-none">0</span>
                    </div>
                    <div class="relative pt-1" onMouseLeave={() => setHovered(undefined)}>
                      <div class="pointer-events-none absolute inset-x-0 top-1 bottom-0" aria-hidden="true">
                        <For each={[1 / 3, 2 / 3, 1]}>
                          {(line) => (
                            <span
                              class="absolute inset-x-0 h-px bg-v2-border-border-muted"
                              style={{ bottom: `${line * 100}%` }}
                            />
                          )}
                        </For>
                      </div>
                      <ol
                        class="relative flex h-32 items-end gap-1 @min-[1400px]:h-48"
                        aria-label={language.t("secondBrain.usage.byDay")}
                      >
                        <For each={bars()}>
                          {(bar, index) => (
                            <DayColumn
                              bar={bar}
                              index={index()}
                              max={maxBar()}
                              revealed={revealed()}
                              dimmed={hovered() !== undefined && hovered() !== index()}
                              label={`${dayRangeLabel(bar)}: ${tokens(bar.total)}`}
                              pick={language.t(
                                bar.day === bar.last
                                  ? "secondBrain.usage.day.pickOne"
                                  : "secondBrain.usage.day.pickMany",
                              )}
                              onHover={() => setHovered(index())}
                              onPick={() => pickDays(bar)}
                            />
                          )}
                        </For>
                      </ol>
                      <Show when={hovered() !== undefined && bars()[hovered()!]}>
                        {(bar) => (
                          <div
                            role="tooltip"
                            class="pointer-events-none absolute top-0 z-10 hidden w-52 rounded-[var(--v2-radius-md)] bg-v2-background-bg-floating p-3 shadow-[0_0_0_1px_var(--v2-border-border-muted),var(--v2-elevation-floating)] @min-[560px]:block"
                            style={{
                              left: `clamp(0px, calc(${((hovered()! + 0.5) / bars().length) * 100}% - 104px), calc(100% - 208px))`,
                            }}
                          >
                            <p class="mb-1.5 type-section text-v2-text-text-base">{dayRangeLabel(bar())}</p>
                            <TipRow label={language.t("secondBrain.usage.day.total")} value={tokens(bar().total)} />
                            <TipRow label={language.t("secondBrain.usage.day.fresh")} value={tokens(bar().fresh)} />
                            <TipRow label={language.t("secondBrain.usage.day.cached")} value={tokens(bar().cached)} />
                            <p class="mt-1.5 type-meta text-v2-text-text-muted">
                              {language.t(
                                bar().day === bar().last
                                  ? "secondBrain.usage.day.pickOne"
                                  : "secondBrain.usage.day.pickMany",
                              )}
                            </p>
                          </div>
                        )}
                      </Show>
                    </div>
                    <div
                      class="col-start-2 flex justify-between type-caption tabular-nums text-v2-text-text-muted"
                      aria-hidden="true"
                    >
                      <For each={axis()}>{(bar) => <span>{dayLabel(bar.day)}</span>}</For>
                    </div>
                  </div>
                  <div
                    class="flex min-h-6 flex-wrap items-baseline gap-x-3 gap-y-0.5 type-meta text-v2-text-text-muted @min-[560px]:hidden"
                    aria-live="polite"
                  >
                    <Show when={hovered() !== undefined && bars()[hovered()!]}>
                      {(bar) => (
                        <>
                          <span class="text-v2-text-text-base [font-weight:600]">{dayRangeLabel(bar())}</span>
                          <span>
                            {language.t("secondBrain.usage.day.total")}{" "}
                            <span class="tabular-nums text-v2-text-text-base">{tokens(bar().total)}</span>
                          </span>
                          <span>
                            {language.t("secondBrain.usage.day.fresh")}{" "}
                            <span class="tabular-nums text-v2-text-text-base">{tokens(bar().fresh)}</span>
                          </span>
                          <span>
                            {language.t("secondBrain.usage.day.cached")}{" "}
                            <span class="tabular-nums text-v2-text-text-base">{tokens(bar().cached)}</span>
                          </span>
                        </>
                      )}
                    </Show>
                  </div>
                </section>

                <section
                  class={`@container ${dashboardCardClass} flex min-w-0 flex-col overflow-hidden`}
                  aria-labelledby="usage-by-harness"
                >
                  <div class="px-4 pt-3.5 pb-2">
                    <h2 id="usage-by-harness" class="type-section text-v2-text-text-base">
                      {language.t("secondBrain.usage.byHarness")}
                    </h2>
                  </div>
                  <div class="overflow-x-auto">
                    <table class="w-full table-fixed border-collapse type-body-compact">
                      <thead>
                        <tr class="border-b border-v2-border-border-muted type-caption text-v2-text-text-muted">
                          <th class="py-1.5 pr-2 pl-4 text-left font-[inherit]">
                            {language.t("secondBrain.usage.column.harness")}
                          </th>
                          <th class="hidden w-16 px-2 py-1.5 @min-[540px]:table-cell" aria-hidden="true" />
                          <th class="w-[72px] whitespace-nowrap px-2 py-1.5 text-right font-[inherit]">
                            {language.t("secondBrain.usage.column.tokens")}
                          </th>
                          <th class="hidden w-[104px] whitespace-nowrap px-2 py-1.5 text-right font-[inherit] @min-[420px]:table-cell">
                            {language.t("secondBrain.usage.column.subagents")}
                          </th>
                          <th class="w-[76px] whitespace-nowrap py-1.5 pr-4 pl-2 text-right font-[inherit]">
                            {language.t("secondBrain.usage.column.cost")}
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        <For each={value().harnesses}>
                          {(item) => (
                            <tr class="border-b border-v2-border-border-muted last:border-b-0">
                              <td class="min-w-0 py-2.5 pr-2 pl-4">
                                <div class="flex min-w-0 items-center gap-2">
                                  <HarnessIcon
                                    instance={{ id: item.harness, name: harnessName(item.harness) }}
                                    class="size-4 shrink-0"
                                  />
                                  <div class="min-w-0">
                                    <p class="truncate type-row-title text-v2-text-text-base">
                                      {harnessName(item.harness)}
                                    </p>
                                    <Show when={item.models.length > 0}>
                                      <p
                                        class="truncate type-meta text-v2-text-text-muted"
                                        title={item.models.join(", ")}
                                      >
                                        {item.models.join(", ")}
                                      </p>
                                    </Show>
                                    <Show when={item.subagents > 0}>
                                      <p class="truncate type-caption tabular-nums text-v2-text-text-muted @min-[420px]:hidden">
                                        {language.t("secondBrain.usage.column.subagents")}: {tokens(item.subagents)}
                                      </p>
                                    </Show>
                                  </div>
                                </div>
                              </td>
                              <td class="hidden w-16 px-2 py-2.5 @min-[540px]:table-cell" aria-hidden="true">
                                <span class="block h-1 overflow-hidden rounded-full bg-v2-background-bg-layer-03">
                                  <span
                                    class={`block h-full origin-left rounded-full bg-v2-background-bg-accent ${grow}`}
                                    style={{ transform: `scaleX(${revealed() ? item.total / maxHarness() : 0})` }}
                                  />
                                </span>
                              </td>
                              <td class="whitespace-nowrap px-2 py-2.5 text-right tabular-nums text-v2-text-text-base">
                                {tokens(item.total)}
                              </td>
                              <td class="hidden whitespace-nowrap px-2 py-2.5 text-right tabular-nums @min-[420px]:table-cell">
                                <Show
                                  when={item.subagents > 0}
                                  fallback={
                                    <span class="text-v2-text-text-faint">
                                      {item.unreported > 0 ? language.t("secondBrain.usage.notReported") : "–"}
                                    </span>
                                  }
                                >
                                  <span class="text-v2-text-text-muted">{tokens(item.subagents)}</span>
                                  <Show when={item.unreported > 0}>
                                    <span class="block type-meta text-v2-text-text-faint">
                                      {language.plural("secondBrain.usage.notReportedCount", item.unreported, {
                                        count: item.unreported,
                                      })}
                                    </span>
                                  </Show>
                                </Show>
                              </td>
                              <td class="whitespace-nowrap py-2.5 pr-4 pl-2 text-right tabular-nums text-v2-text-text-base">
                                {formatCost(item.cost, locale())}
                              </td>
                            </tr>
                          )}
                        </For>
                      </tbody>
                    </table>
                  </div>
                </section>
              </div>

              <section
                class={`${dashboardCardClass} flex min-w-0 flex-col p-2 sm:p-2.5 @min-[1400px]:col-start-2 @min-[1400px]:row-start-1`}
                aria-labelledby="usage-heaviest"
              >
                <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 px-2 pt-1.5 pb-2">
                  <div class="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                    <h2 id="usage-heaviest" class="type-section text-v2-text-text-base">
                      {language.t("secondBrain.usage.heaviest")}
                    </h2>
                    <span class="type-meta text-v2-text-text-muted">
                      {language.t("secondBrain.usage.heaviestNote")}
                    </span>
                  </div>
                  <SelectV2
                    appearance="inline"
                    data-action="usage-sort"
                    aria-label={language.t("secondBrain.usage.sort.label")}
                    options={[...USAGE_SORTS]}
                    current={filter.sort}
                    label={sortLabel}
                    placement="bottom-end"
                    onSelect={(value) => {
                      if (!value) return
                      setOpen(undefined)
                      setFilter("sort", value)
                    }}
                  />
                </div>
                <ul class="flex flex-col">
                  <For each={value().heaviest}>
                    {(thread) => (
                      <ThreadRow
                        thread={thread}
                        open={open() === thread.id}
                        onToggle={() => setOpen(open() === thread.id ? undefined : thread.id)}
                        onOpen={openThread}
                        harnessName={harnessName}
                        tokens={tokens}
                      />
                    )}
                  </For>
                </ul>
              </section>
            </div>
          </Show>
        )}
      </Show>
    </PageFrame>
  )
}

function TipRow(props: { label: string; value: string }) {
  return (
    <p class="flex justify-between gap-2 type-meta">
      <span class="text-v2-text-text-muted">{props.label}</span>
      <span class="text-v2-text-text-base tabular-nums">{props.value}</span>
    </p>
  )
}

function DayColumn(props: {
  bar: DayBar
  index: number
  max: number
  revealed: boolean
  dimmed: boolean
  label: string
  pick: string
  onHover: () => void
  onPick: () => void
}) {
  const style = (value: number) => ({
    height: `${(value / props.max) * 100}%`,
    transform: props.revealed ? "scaleY(1)" : "scaleY(0)",
    "transition-delay": `${props.index * 14 + 180}ms`,
  })
  return (
    <li
      class="flex h-full min-w-0 flex-1 transition-opacity duration-short ease-standard motion-reduce:transition-none"
      classList={{ "opacity-45": props.dimmed }}
      onMouseEnter={() => props.onHover()}
    >
      <button
        type="button"
        data-action="usage-day"
        class="flex h-full w-full min-w-0 cursor-pointer flex-col justify-end rounded-t-[4px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-v2-border-border-focus"
        aria-label={`${props.label}. ${props.pick}`}
        onFocus={() => props.onHover()}
        onClick={() => props.onPick()}
      >
        <Show
          when={props.bar.total > 0}
          fallback={<span class="block h-[2px] w-full rounded-full bg-v2-border-border-muted" aria-hidden="true" />}
        >
          <span
            class={`block w-full origin-bottom rounded-t-[4px] ${grow}`}
            style={{ ...style(props.bar.cached), background: KIND_FILL.cacheRead }}
          />
          <span
            class={`block w-full origin-bottom rounded-b-[2px] ${grow}`}
            classList={{ "rounded-t-[4px]": props.bar.cached === 0 }}
            style={{ ...style(props.bar.fresh), background: KIND_FILL.input }}
          />
        </Show>
      </button>
    </li>
  )
}

function ThreadRow(props: {
  thread: UsageThread
  open: boolean
  onToggle: () => void
  onOpen: (id: string) => void
  harnessName: (id: string) => string
  tokens: (value: number) => string
}) {
  const language = useLanguage()
  const title = () => props.thread.title || language.t("secondBrain.usage.untitled")
  const expandable = () => props.thread.subagentCount > 0 || props.thread.unreported > 0
  const meta = () =>
    [folderName(props.thread.directory), props.harnessName(props.thread.harness), props.thread.model]
      .filter(Boolean)
      .join(" · ")
  return (
    <li class="flex flex-col">
      <div class="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 rounded-[var(--v2-radius-sm)] px-2.5 py-2 transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover motion-reduce:transition-none">
        <button
          type="button"
          class="min-w-0 rounded-[var(--v2-radius-sm)] text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-v2-border-border-focus"
          title={language.t("secondBrain.usage.openThread")}
          onClick={() => props.onOpen(props.thread.id)}
        >
          <span class="flex min-w-0 items-center gap-2">
            <span class="truncate type-row-title text-v2-text-text-base">{title()}</span>
            <Show when={props.thread.subagentCount > 0}>
              <span class="shrink-0 rounded-full bg-v2-background-bg-layer-02 px-2 py-0.5 type-meta text-v2-text-text-muted">
                {language.plural("secondBrain.usage.subagentCount", props.thread.subagentCount, {
                  count: props.thread.subagentCount,
                })}
              </span>
            </Show>
          </span>
          <span class="block truncate type-meta text-v2-text-text-muted">{meta()}</span>
        </button>
        <div class="flex items-center gap-1">
          <span class="type-row-title text-v2-text-text-base tabular-nums">{props.tokens(props.thread.total)}</span>
          <Show when={expandable()}>
            <button
              type="button"
              class="grid size-7 place-items-center rounded-full text-v2-icon-icon-muted transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover focus-visible:outline-2 focus-visible:outline-v2-border-border-focus motion-reduce:transition-none"
              aria-expanded={props.open}
              aria-label={language.t("secondBrain.usage.showSubagents", { title: title() })}
              onClick={() => props.onToggle()}
            >
              <Icon
                name="chevron-down"
                size="small"
                class={`transition-transform duration-medium ease-emphasized-decelerate motion-reduce:transition-none ${props.open ? "rotate-180" : ""}`}
              />
            </button>
          </Show>
        </div>
      </div>
      <div
        class="grid transition-[grid-template-rows] duration-medium ease-emphasized-decelerate motion-reduce:transition-none"
        style={{ "grid-template-rows": props.open ? "1fr" : "0fr" }}
        inert={!props.open}
      >
        <div class="overflow-hidden">
          <ul class="flex flex-col gap-0.5 pt-0.5 pb-2 pl-3">
            <SubRow label={language.t("secondBrain.usage.mainThread")} value={props.tokens(props.thread.main)} />
            <For each={props.thread.subagents}>
              {(item) => (
                <SubRow
                  branch
                  label={item.name}
                  detail={item.description}
                  source={
                    item.source === "thread"
                      ? language.t("secondBrain.usage.source.thread")
                      : item.source === "opencode-session"
                        ? language.t("secondBrain.usage.source.opencodeSession")
                        : item.source === "claude-transcript"
                          ? language.t("secondBrain.usage.source.claudeTranscript")
                          : language.t("secondBrain.usage.source.harness", {
                              harness: props.harnessName(props.thread.harness),
                            })
                  }
                  value={
                    item.total === undefined ? language.t("secondBrain.usage.notReported") : props.tokens(item.total)
                  }
                  onOpen={item.sessionID ? () => props.onOpen(item.sessionID!) : undefined}
                />
              )}
            </For>
            <Show when={props.thread.subagentCount > props.thread.subagents.length}>
              <li class="py-1 pl-6 type-meta text-v2-text-text-faint">
                {language.plural(
                  "secondBrain.usage.moreSubagents",
                  props.thread.subagentCount - props.thread.subagents.length,
                  { count: props.thread.subagentCount - props.thread.subagents.length },
                )}
              </li>
            </Show>
            <Show when={props.thread.unreported > 0}>
              <li class="py-1 pl-6 type-meta text-v2-text-text-faint">
                {language.plural("secondBrain.usage.unreportedSubagents", props.thread.unreported, {
                  count: props.thread.unreported,
                })}
              </li>
            </Show>
          </ul>
        </div>
      </div>
    </li>
  )
}

function SubRow(props: {
  label: string
  value: string
  detail?: string
  source?: string
  branch?: boolean
  onOpen?: () => void
}) {
  return (
    <li class="grid grid-cols-[14px_minmax(0,1fr)_auto] items-center gap-2 py-1 pr-2.5">
      <span
        class="h-5 w-3 -translate-y-2 rounded-bl-[6px]"
        classList={{ "border-b border-l border-v2-border-border-strong": !!props.branch }}
        aria-hidden="true"
      />
      <div class="min-w-0">
        <p class="truncate type-meta">
          <Show
            when={props.onOpen}
            fallback={<span class="text-v2-text-text-base [font-weight:600]">{props.label}</span>}
          >
            <button
              type="button"
              class="rounded-[4px] text-v2-text-text-base [font-weight:600] hover:underline focus-visible:outline-2 focus-visible:outline-v2-border-border-focus"
              onClick={() => props.onOpen?.()}
            >
              {props.label}
            </button>
          </Show>
          <Show when={props.detail}>
            <span class="text-v2-text-text-muted"> {props.detail}</span>
          </Show>
        </p>
        <Show when={props.source}>
          <p class="truncate type-meta text-v2-text-text-faint">{props.source}</p>
        </Show>
      </div>
      <span class="type-meta text-v2-text-text-base tabular-nums">{props.value}</span>
    </li>
  )
}
