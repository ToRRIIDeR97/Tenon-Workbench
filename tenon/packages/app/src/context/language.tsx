import * as i18n from "@solid-primitives/i18n"
import { createEffect, createMemo, createResource } from "solid-js"
import { createStore } from "solid-js/store"
import { createSimpleContext } from "@tenon/ui/context"
import { pluralCategory, type UiI18nPluralKey } from "@tenon/ui/context/i18n"
import type { StepKind } from "@tenon/session-ui/step-kind"
import { Persist, persisted } from "@/utils/persist"
import { dict as en } from "@/i18n/en"
import { dict as uiEn } from "@tenon/ui/i18n/en"
import {
  createDesktopNativeBundle,
  detectDesktopNativeLocale,
  DESKTOP_NATIVE_ENGLISH,
  DESKTOP_NATIVE_LABELS,
  DESKTOP_NATIVE_LOCALES,
  DESKTOP_NATIVE_LOCALE_TAGS,
  type DesktopNativeBundle,
  type DesktopNativeLocale,
} from "@/i18n/desktop-native"

export type Locale = DesktopNativeLocale
export type Direction = "ltr" | "rtl"

function localeDirection(_locale: Locale): Direction {
  return "ltr"
}

type RawDictionary = typeof en & typeof uiEn
type Dictionary = i18n.Flatten<RawDictionary>
type PluralKey =
  | UiI18nPluralKey
  | "session.question.pending"
  | "harness.settings.autoCompact.models.count"
  | "secondBrain.sidebar.newFolder.title"
  | "secondBrain.sidebar.newFolder.description"
  | "session.followupDock.summary"
  | "session.revertDock.summary"
  | "secondBrain.calendar.moreOnDate"
  | "secondBrain.canvas.notes.send"
  | "secondBrain.artifacts.notes.count"
  | "secondBrain.mcp.state.connectedTools"
  | "secondBrain.computerUse.stoppedThreads"
  | "secondBrain.sessionTab.messages"
  | "secondBrain.trackedEdits.count"
  | "secondBrain.modelProfiles.ruleCount"
  | "secondBrain.sessionTab.subagentsMissing"
  | "secondBrain.sidebar.cardRunning"
  | "secondBrain.sidebar.showSubthreadsCount"
  | "secondBrain.sidebar.hideSubthreadsCount"
  | "secondBrain.commandCentre.hub.projectsCount"
  | "secondBrain.commandCentre.hub.agentsCount"
  | "secondBrain.commandCentre.hub.tasksCount"
  | "secondBrain.commandCentre.hub.working"
  | "secondBrain.commandCentre.hub.needsCount"
  | "secondBrain.agentWrites.doneForYou"
  | "secondBrain.review.late"
  | "secondBrain.turnSteps.failed"
  | "secondBrain.turnSteps.declined"
  | "secondBrain.turnSteps.laneSteps"
  | "secondBrain.taskUpdate.planned"
  | "secondBrain.taskUpdate.completedMany"
  | "secondBrain.vault.moved"
  | "secondBrain.projects.detail.pages"
  | "secondBrain.projects.detail.threads"
  | "secondBrain.project.count.open"
  | "secondBrain.project.count.running"
  | "secondBrain.workflows.roleCount"
  | "secondBrain.permission.bash"
  | "secondBrain.permission.edit"
  | "secondBrain.permission.read"
  | "secondBrain.permission.webfetch"
  | "secondBrain.permission.mcp"
  | "secondBrain.permission.external"
  | "secondBrain.permission.other"
  | "secondBrain.permission.details"
  | "secondBrain.usage.notReportedCount"
  | "secondBrain.usage.subagentCount"
  | "secondBrain.usage.unreportedSubagents"
  | "secondBrain.usage.threadCount"
  | "secondBrain.usage.moreSubagents"
  | `secondBrain.turnSteps.${StepKind}`

function cookie(locale: Locale) {
  return `oc_locale=${encodeURIComponent(locale)}; Path=/; Max-Age=31536000; SameSite=Lax`
}

const LOCALES: readonly Locale[] = DESKTOP_NATIVE_LOCALES

const INTL = DESKTOP_NATIVE_LOCALE_TAGS

const base = i18n.flatten({ ...en, ...uiEn })
function loadDict(_locale: Locale) {
  return Promise.resolve(base)
}

export function loadLocaleDict(locale: Locale) {
  return loadDict(locale).then(() => undefined)
}

function detectLocale(): Locale {
  if (typeof navigator !== "object") return "en"
  return detectDesktopNativeLocale(navigator.languages?.length ? navigator.languages : [navigator.language])
}

export function normalizeLocale(value: string): Locale {
  return LOCALES.includes(value as Locale) ? (value as Locale) : "en"
}

function readStoredLocale() {
  if (typeof localStorage !== "object") return
  try {
    const raw = localStorage.getItem("tenon.global.dat:language")
    if (!raw) return
    const next = JSON.parse(raw) as { locale?: string }
    if (typeof next?.locale !== "string") return
    return normalizeLocale(next.locale)
  } catch {
    return
  }
}

const warm = readStoredLocale() ?? detectLocale()
const initialLocale =
  warm === "en"
    ? Promise.resolve(warm)
    : loadDict(warm).then(
        () => warm,
        () => "en" as const,
      )

export function loadInitialLocale() {
  return initialLocale
}

export const { use: useLanguage, provider: LanguageProvider } = createSimpleContext({
  name: "Language",
  gate: false,
  init: (props: { locale?: Locale; onNativeTranslations?: (bundle: DesktopNativeBundle) => void }) => {
    const initial = props.locale ?? readStoredLocale() ?? detectLocale()
    const [store, setStore, _, ready] = persisted(
      Persist.global("language", ["language.v1"]),
      createStore({
        locale: initial,
      }),
    )

    const locale = createMemo<Locale>(() => normalizeLocale(store.locale))
    const intl = createMemo(() => INTL[locale()])
    const [layout, setLayout] = createStore({ direction: undefined as Direction | undefined })
    const direction = createMemo(() => layout.direction ?? localeDirection(locale()))
    const layoutLocale = createMemo(() => {
      if (!layout.direction) return intl()
      return layout.direction === "rtl" ? "ar" : "en"
    })

    const [dict] = createResource(locale, loadDict, {
      initialValue: base,
    })

    const t = i18n.translator(() => dict() ?? base, i18n.resolveTemplate) as (
      key: keyof Dictionary,
      params?: Record<string, string | number | boolean>,
    ) => string

    const plural = (key: PluralKey, count: number, params?: Record<string, string | number | boolean>) => {
      const category = pluralCategory(intl(), count)
      const current = (dict.loading ? base : (dict() ?? base)) as Record<string, string>
      const candidate = `${key}.${category}`
      const fallback = `${key}.other`
      return i18n.resolveTemplate(current[candidate] ?? current[fallback] ?? fallback, { ...params, count })
    }

    const label = (value: Locale) => DESKTOP_NATIVE_LABELS[value]

    createEffect(() => {
      if (typeof document !== "object") return
      const value = locale()
      document.documentElement.lang = intl()
      document.documentElement.dir = direction()
      document.cookie = cookie(value)
    })

    createEffect(() => {
      if (!props.onNativeTranslations || dict.loading) return
      const current = dict()
      if (!current) return
      props.onNativeTranslations(
        createDesktopNativeBundle(locale(), (key) => current[key] ?? DESKTOP_NATIVE_ENGLISH[key]),
      )
    })

    return {
      ready,
      locale,
      intl,
      direction,
      layoutLocale,
      locales: LOCALES,
      label,
      t,
      plural,
      setLocale(next: Locale) {
        setStore("locale", normalizeLocale(next))
      },
      setDirection(next: Direction) {
        setLayout("direction", next === localeDirection(locale()) ? undefined : next)
      },
    }
  },
})
