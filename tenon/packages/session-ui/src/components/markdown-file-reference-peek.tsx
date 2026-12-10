import { createEffect, createMemo, createResource, createSignal, For, Match, onCleanup, Show, Switch } from "solid-js"
import { render } from "solid-js/web"
import { ButtonV2 } from "@tenon/ui/v2/button-v2"
import { Presence } from "@tenon/ui/v2/presence"
import type { UiI18n } from "@tenon/ui/context/i18n"
import type { FileReferenceActions } from "../context/file-reference"
import {
  fileReferenceRangeLabel,
  localLinkTarget,
  outsideFileReferencePath,
  parseFileReference,
  resolveFileReferencePath,
  settleFileReference,
  type FileReference,
} from "./markdown-file-reference"
import { languageFromPath, splitHighlightedLines } from "./markdown-file-reference-highlight"
import { disposeStreamingCode, highlightStreamingCode } from "./markdown-worker"
import type { MarkdownToken } from "./markdown-worker-protocol"

export type FileReferenceLabels = {
  open: string
  openOutside: string
  missingOutside: string
  copy: string
  copied: string
  loading: string
  missing: string
  folderMissing: string
  binary: string
  empty: string
  more: (count: number) => string
  items: (count: number) => string
}

export function fileReferenceLabels(i18n: UiI18n): FileReferenceLabels {
  return {
    open: i18n.t("secondBrain.fileReference.open"),
    openOutside: i18n.t("secondBrain.fileReference.openOutside"),
    missingOutside: i18n.t("secondBrain.fileReference.missingOutside"),
    copy: i18n.t("secondBrain.fileReference.copyPath"),
    copied: i18n.t("ui.message.copied"),
    loading: i18n.t("secondBrain.fileReference.loading"),
    missing: i18n.t("secondBrain.fileReference.missing"),
    folderMissing: i18n.t("secondBrain.fileReference.folderMissing"),
    binary: i18n.t("secondBrain.fileReference.binary"),
    empty: i18n.t("secondBrain.fileReference.empty"),
    more: (count) => i18n.plural("secondBrain.fileReference.more", count, { count }),
    items: (count) => i18n.plural("secondBrain.fileReference.items", count, { count }),
  }
}

const SHOW_DELAY = 300
const HIDE_DELAY = 150
const PREVIEW_LINES = 12
const LINE_CHARS = 240
const chipSelector = "code[data-file-reference], a[data-file-reference]"
const chipAttributes = [
  "data-file-reference",
  "data-file-reference-start",
  "data-file-reference-end",
  "data-file-reference-kind",
  "data-file-reference-outside",
  "role",
  "tabindex",
]

export type FileReferenceEntryLookup = (path: string) => Promise<"file" | "directory" | undefined>

const entries = new Map<string, "file" | "directory" | "missing" | "pending">()

export function markFileReferences(root: Element, directory: string | undefined, lookup?: FileReferenceEntryLookup) {
  root.querySelectorAll<HTMLAnchorElement>("a[href]").forEach((link) => {
    const target = directory ? localLinkTarget(link.getAttribute("href") ?? "") : undefined
    const inside = target && resolveFileReferencePath(target, directory!)
    const outside = target && !inside ? outsideFileReferencePath(target, directory!) : undefined
    const path = inside || outside
    if (!path) {
      if (!link.hasAttribute("data-file-reference")) return
      chipAttributes.forEach((name) => link.removeAttribute(name))
      return
    }
    link.dataset.fileReference = path
    if (outside) link.dataset.fileReferenceOutside = "true"
    else link.removeAttribute("data-file-reference-outside")
    link.removeAttribute("data-file-reference-kind")
    if (target && /[/\\]$/.test(target)) link.dataset.fileReferenceKind = "folder"
  })
  root.querySelectorAll<HTMLElement>(":not(pre) > code").forEach((code) => {
    const parsed = directory && !code.closest("a") ? parseFileReference(code.textContent ?? "") : undefined
    const inside = parsed && resolveFileReferencePath(parsed.path, directory!)
    const outside =
      parsed && !inside && parsed.kind !== "either" ? outsideFileReferencePath(parsed.path, directory!) : undefined
    const path = inside || outside
    const reference =
      !parsed || !path
        ? undefined
        : outside
          ? parsed
          : settleFileReference(parsed, listedEntry(root, directory!, path, lookup))
    if (!reference || !path) {
      if (!code.hasAttribute("data-file-reference")) return
      chipAttributes.forEach((name) => code.removeAttribute(name))
      return
    }
    code.dataset.fileReference = path
    if (outside) code.dataset.fileReferenceOutside = "true"
    else code.removeAttribute("data-file-reference-outside")
    code.setAttribute("role", "button")
    code.tabIndex = 0
    if (reference.kind === "folder") code.dataset.fileReferenceKind = "folder"
    else code.removeAttribute("data-file-reference-kind")
    if (!reference.start || !reference.end) {
      code.removeAttribute("data-file-reference-start")
      code.removeAttribute("data-file-reference-end")
      return
    }
    code.dataset.fileReferenceStart = String(reference.start)
    code.dataset.fileReferenceEnd = String(reference.end)
  })
}

function listedEntry(root: Element, directory: string, path: string, lookup?: FileReferenceEntryLookup) {
  const key = `${directory}\n${path}`
  const known = entries.get(key)
  if (known === "file" || known === "directory") return known
  if (known || !lookup) return
  entries.set(key, "pending")
  void lookup(path)
    .then(
      (type) => type ?? "missing",
      () => "missing" as const,
    )
    .then((type) => {
      entries.set(key, type)
      if (type !== "missing" && root.isConnected) markFileReferences(root, directory, lookup)
    })
}

function chipReference(chip: HTMLElement): FileReference {
  const start = Number(chip.dataset.fileReferenceStart) || undefined
  const end = Number(chip.dataset.fileReferenceEnd) || start
  const kind = chip.dataset.fileReferenceKind === "folder" ? "folder" : undefined
  const outside = chip.dataset.fileReferenceOutside === "true" || undefined
  return { path: chip.dataset.fileReference!, start, end, kind, outside }
}

export function setupFileReferences(
  root: HTMLElement,
  actions: () => FileReferenceActions | undefined,
  labels: () => FileReferenceLabels,
) {
  const [target, setTarget] = createSignal<{ chip: HTMLElement; reference: FileReference }>()
  const [menu, setMenu] = createSignal<{ x: number; y: number; reference: FileReference }>()
  const [placement, setPlacement] = createSignal(0)
  let host: HTMLDivElement | undefined
  let dispose: (() => void) | undefined
  let showTimer: ReturnType<typeof setTimeout> | undefined
  let hideTimer: ReturnType<typeof setTimeout> | undefined

  const chipFrom = (node: EventTarget | null) => {
    if (!(node instanceof Element)) return
    const chip = node.closest<HTMLElement>(chipSelector)
    if (!chip || !root.contains(chip)) return
    return chip
  }
  const inPeek = (node: EventTarget | null) => node instanceof Node && !!host?.contains(node)
  const clearTimers = () => {
    clearTimeout(showTimer)
    clearTimeout(hideTimer)
  }

  const ensureHost = () => {
    if (host) return
    host = document.createElement("div")
    document.body.appendChild(host)
    dispose = render(
      () => (
        <>
          <FileReferencePeek
            target={target()}
            placement={placement()}
            actions={actions}
            labels={labels}
            onOpen={(reference) => {
              hide()
              actions()?.onFileReference(reference)
            }}
            onReveal={(reference) => {
              hide()
              actions()?.onRevealFileReference?.(reference)
            }}
            onEnter={clearTimers}
            onLeave={scheduleHide}
            onDismiss={() => {
              const chip = target()?.chip
              hide()
              chip?.focus()
            }}
          />
          <FileReferenceContextMenu
            menu={menu()}
            actions={actions}
            labels={labels}
            onClose={() => setMenu(undefined)}
          />
        </>
      ),
      host,
    )
  }

  const show = (chip: HTMLElement) => {
    clearTimers()
    const current = actions()
    if (!current || menu()) return
    if (target()?.chip === chip) return
    ensureHost()
    setTarget({ chip, reference: chipReference(chip) })
    attachViewportListeners()
  }
  const hide = () => {
    clearTimers()
    detachViewportListeners()
    setTarget(undefined)
  }
  const scheduleHide = () => {
    clearTimeout(showTimer)
    clearTimeout(hideTimer)
    hideTimer = setTimeout(hide, HIDE_DELAY)
  }
  const open = (chip: HTMLElement) => {
    hide()
    setMenu(undefined)
    actions()?.onFileReference(chipReference(chip))
  }
  const onContextMenu = (event: MouseEvent) => {
    const chip = chipFrom(event.target)
    if (!chip || !actions()) return
    event.preventDefault()
    hide()
    ensureHost()
    setMenu({ x: event.clientX, y: event.clientY, reference: chipReference(chip) })
  }

  const onPointerOver = (event: PointerEvent) => {
    const chip = chipFrom(event.target)
    if (!chip) return
    clearTimeout(hideTimer)
    if (target()?.chip === chip) return
    clearTimeout(showTimer)
    showTimer = setTimeout(() => show(chip), SHOW_DELAY)
  }
  const onPointerOut = (event: PointerEvent) => {
    const chip = chipFrom(event.target)
    const next = event.relatedTarget
    if (!chip || (next instanceof Node && chip.contains(next)) || inPeek(next)) return
    if (target()) scheduleHide()
    else clearTimeout(showTimer)
  }
  const onFocusIn = (event: FocusEvent) => {
    const chip = chipFrom(event.target)
    if (chip?.matches(":focus-visible")) show(chip)
  }
  const onFocusOut = (event: FocusEvent) => {
    if (!chipFrom(event.target) || inPeek(event.relatedTarget)) return
    hide()
  }
  const onClick = (event: MouseEvent) => {
    const chip = chipFrom(event.target)
    if (!chip || !actions()) return
    if (window.getSelection()?.isCollapsed === false) return
    event.preventDefault()
    open(chip)
  }
  const onKeyDown = (event: KeyboardEvent) => {
    const chip = chipFrom(event.target)
    if (!chip) return
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault()
      open(chip)
      return
    }
    if (event.key === "Escape" && target()) {
      event.stopPropagation()
      hide()
      return
    }
    if (event.key === "ArrowDown" && target()?.chip === chip) {
      event.preventDefault()
      host?.querySelector<HTMLElement>("button")?.focus()
    }
  }
  let viewportListening = false
  let viewportFrame: number | undefined
  const onViewportChange = (event: Event) => {
    const chip = target()?.chip
    if (!chip || inPeek(event.target)) return
    if (viewportFrame !== undefined) return
    viewportFrame = requestAnimationFrame(() => {
      viewportFrame = undefined
      const active = target()?.chip
      if (!active) return
      const rect = active.getBoundingClientRect()
      if (!active.isConnected || rect.bottom < 0 || rect.top > window.innerHeight) {
        hide()
        return
      }
      setPlacement((count) => count + 1)
    })
  }
  const attachViewportListeners = () => {
    if (viewportListening) return
    viewportListening = true
    window.addEventListener("scroll", onViewportChange, { capture: true, passive: true })
    window.addEventListener("resize", onViewportChange, { passive: true })
  }
  const detachViewportListeners = () => {
    if (viewportFrame !== undefined) {
      cancelAnimationFrame(viewportFrame)
      viewportFrame = undefined
    }
    if (!viewportListening) return
    viewportListening = false
    window.removeEventListener("scroll", onViewportChange, { capture: true })
    window.removeEventListener("resize", onViewportChange)
  }

  root.addEventListener("pointerover", onPointerOver)
  root.addEventListener("pointerout", onPointerOut)
  root.addEventListener("focusin", onFocusIn)
  root.addEventListener("focusout", onFocusOut)
  root.addEventListener("click", onClick)
  root.addEventListener("contextmenu", onContextMenu)
  root.addEventListener("keydown", onKeyDown)

  return () => {
    clearTimers()
    detachViewportListeners()
    root.removeEventListener("pointerover", onPointerOver)
    root.removeEventListener("pointerout", onPointerOut)
    root.removeEventListener("focusin", onFocusIn)
    root.removeEventListener("focusout", onFocusOut)
    root.removeEventListener("click", onClick)
    root.removeEventListener("contextmenu", onContextMenu)
    root.removeEventListener("keydown", onKeyDown)
    dispose?.()
    host?.remove()
  }
}

let peekHighlightSeq = 0

function FileReferenceContextMenu(props: {
  menu?: { x: number; y: number; reference: FileReference }
  actions: () => FileReferenceActions | undefined
  labels: () => FileReferenceLabels
  onClose: () => void
}) {
  let menuEl: HTMLDivElement | undefined

  createEffect(() => {
    const current = props.menu
    if (!current) return
    const frame = requestAnimationFrame(() => {
      if (!menuEl) return
      const box = menuEl.getBoundingClientRect()
      const left = Math.max(8, Math.min(current.x, window.innerWidth - box.width - 8))
      const top = Math.max(8, Math.min(current.y, window.innerHeight - box.height - 8))
      menuEl.style.left = `${left}px`
      menuEl.style.top = `${top}px`
    })
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && menuEl?.contains(event.target)) return
      props.onClose()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      event.stopPropagation()
      props.onClose()
    }
    const onScroll = () => props.onClose()
    window.addEventListener("pointerdown", onPointerDown, true)
    window.addEventListener("keydown", onKeyDown, true)
    window.addEventListener("scroll", onScroll, true)
    onCleanup(() => {
      cancelAnimationFrame(frame)
      window.removeEventListener("pointerdown", onPointerDown, true)
      window.removeEventListener("keydown", onKeyDown, true)
      window.removeEventListener("scroll", onScroll, true)
    })
  })

  return (
    <Show when={props.menu}>
      {(current) => (
        <div
          ref={menuEl}
          role="menu"
          data-component="file-reference-context-menu"
          style={{ left: `${current().x}px`, top: `${current().y}px` }}
        >
          <button
            type="button"
            role="menuitem"
            data-slot="file-reference-context-item"
            onClick={() => {
              const ref = current().reference
              props.onClose()
              props.actions()?.onFileReference(ref)
            }}
          >
            {current().reference.outside ? props.labels().openOutside : props.labels().open}
          </button>
          <Show when={props.actions()?.onRevealFileReference}>
            {(reveal) => (
              <button
                type="button"
                role="menuitem"
                data-slot="file-reference-context-item"
                onClick={() => {
                  const ref = current().reference
                  props.onClose()
                  reveal()(ref)
                }}
              >
                {props.actions()?.revealLabel ?? "Reveal in File Explorer"}
              </button>
            )}
          </Show>
          <button
            type="button"
            role="menuitem"
            data-slot="file-reference-context-item"
            onClick={() => {
              const path = current().reference.path
              props.onClose()
              void navigator?.clipboard?.writeText(path)
            }}
          >
            {props.labels().copy}
          </button>
        </div>
      )}
    </Show>
  )
}

function FileReferencePeek(props: {
  target?: { chip: HTMLElement; reference: FileReference }
  placement: number
  actions: () => FileReferenceActions | undefined
  labels: () => FileReferenceLabels
  onOpen: (reference: FileReference) => void
  onReveal: (reference: FileReference) => void
  onEnter: () => void
  onLeave: () => void
  onDismiss: () => void
}) {
  const shown = createMemo<typeof props.target>((last) => props.target ?? last)
  const [preview] = createResource(
    () => shown()?.reference,
    (reference) => {
      const actions = props.actions()
      if (!actions) return { status: "missing" as const, path: reference.path }
      return actions
        .readFileRange(reference, PREVIEW_LINES)
        .catch(() => ({ status: "missing" as const, path: reference.path }))
    },
  )
  const [copied, setCopied] = createSignal(false)
  let element: HTMLDivElement | undefined
  let body: HTMLDivElement | undefined
  let inner: HTMLDivElement | undefined
  let copiedTimer: ReturnType<typeof setTimeout> | undefined

  const reference = () => shown()?.reference
  const result = () => (preview.loading ? undefined : preview.latest)
  const found = () => {
    const value = result()
    if (value?.status === "found") return value
  }
  const [highlighted, setHighlighted] = createSignal<{ key: string; lines: MarkdownToken[][] }>()
  createEffect(() => {
    const value = found()
    if (!value || value.lines.length === 0) {
      setHighlighted(undefined)
      return
    }
    const language = languageFromPath(value.path)
    if (language === "text") {
      setHighlighted(undefined)
      return
    }
    const text = value.lines.map((line) => line.slice(0, LINE_CHARS)).join("\n")
    const cacheKey = `${value.path}:${value.start}:${text}`
    const workerKey = `peek:${++peekHighlightSeq}`
    let active = true
    void highlightStreamingCode(workerKey, text, language, true)
      .then((state) => {
        if (!active) return
        setHighlighted({ key: cacheKey, lines: splitHighlightedLines([...state.stable, ...state.unstable]) })
      })
      .catch(() => undefined)
    onCleanup(() => {
      active = false
      disposeStreamingCode(workerKey)
    })
  })
  const highlightedLines = () => {
    const value = found()
    const current = highlighted()
    if (!value || !current) return undefined
    const cacheKey = `${value.path}:${value.start}:${value.lines.map((line) => line.slice(0, LINE_CHARS)).join("\n")}`
    return current.key === cacheKey ? current.lines : undefined
  }
  const folderCount = () => {
    const value = result()
    if (value?.status === "folder") return value.count
  }
  const path = () => result()?.path ?? reference()?.path ?? ""
  const name = () => path().split("/").at(-1) ?? ""
  const folder = () => path().split("/").slice(0, -1).join("/")
  const hidden = () => {
    const value = found()
    const current = reference()
    if (!value || !current?.end) return 0
    return Math.max(0, current.end - value.start + 1 - value.lines.length)
  }

  createEffect(() => {
    const target = props.target
    void props.placement
    void preview.state
    if (!target || !element) return
    const frame = requestAnimationFrame(() => {
      if (!element) return
      const anchor = target.chip.getBoundingClientRect()
      const box = element.getBoundingClientRect()
      const height = box.height - (body?.offsetHeight ?? 0) + (inner?.offsetHeight ?? 0)
      const above = anchor.bottom + 6 + height > window.innerHeight - 8 && anchor.top - 6 - height >= 8
      const left = Math.max(8, Math.min(anchor.left, window.innerWidth - box.width - 8))
      element.style.top = above ? "auto" : `${anchor.bottom + 6}px`
      element.style.bottom = above ? `${window.innerHeight - anchor.top + 6}px` : "auto"
      element.style.left = `${left}px`
      if (element.dataset.placed !== undefined) return
      void element.offsetWidth
      element.dataset.placed = ""
    })
    onCleanup(() => cancelAnimationFrame(frame))
  })

  const observeBody = (el: HTMLDivElement) => {
    inner = el
    const observer = new ResizeObserver(() => {
      if (!body) return
      body.style.height = `${el.offsetHeight}px`
      if (body.dataset.sized !== undefined) return
      void body.offsetWidth
      body.dataset.sized = ""
    })
    observer.observe(el)
    onCleanup(() => observer.disconnect())
  }

  onCleanup(() => clearTimeout(copiedTimer))

  const copy = async () => {
    const clipboard = navigator?.clipboard
    if (!path() || !clipboard) return
    await clipboard.writeText(path())
    setCopied(true)
    clearTimeout(copiedTimer)
    copiedTimer = setTimeout(() => setCopied(false), 2000)
  }

  return (
    <Presence when={!!props.target} enterClass="" exitClass="animate-exit pointer-events-none">
      <Show when={reference()}>
        {(current) => (
          <div
            ref={element}
            data-component="file-reference-peek"
            role="dialog"
            aria-label={path()}
            onPointerEnter={props.onEnter}
            onPointerLeave={props.onLeave}
            onFocusOut={(event) => {
              const next = event.relatedTarget
              if (next instanceof Node && (element?.contains(next) || props.target?.chip.contains(next))) return
              props.onLeave()
            }}
            onKeyDown={(event) => {
              if (event.key !== "Escape") return
              event.stopPropagation()
              props.onDismiss()
            }}
          >
            <div data-slot="file-reference-peek-header">
              <span data-slot="file-reference-peek-name">{name()}</span>
              <Show when={folder()}>
                <span data-slot="file-reference-peek-folder">{folder()}</span>
              </Show>
              <Show when={fileReferenceRangeLabel(current())}>
                {(label) => <span data-slot="file-reference-peek-range">{label()}</span>}
              </Show>
            </div>
            <div ref={body} data-slot="file-reference-peek-body">
              <div ref={observeBody}>
                <Switch>
                  <Match when={found()}>
                    {(value) => (
                      <Show
                        when={value().lines.length > 0}
                        fallback={<div data-slot="file-reference-peek-status">{props.labels().empty}</div>}
                      >
                        <div data-slot="file-reference-peek-lines" class="shiki Tenon">
                          <For each={value().lines}>
                            {(line, index) => (
                              <div data-slot="file-reference-peek-line">
                                <span data-slot="file-reference-peek-number">{value().start + index()}</span>
                                <span data-slot="file-reference-peek-text">
                                  <Show when={highlightedLines()?.[index()]} fallback={line.slice(0, LINE_CHARS)}>
                                    {(tokens) => (
                                      <For each={tokens()}>{(token) => <span style={token[1]}>{token[0]}</span>}</For>
                                    )}
                                  </Show>
                                </span>
                              </div>
                            )}
                          </For>
                        </div>
                        <Show when={hidden() > 0}>
                          <div data-slot="file-reference-peek-more">{props.labels().more(hidden())}</div>
                        </Show>
                      </Show>
                    )}
                  </Match>
                  <Match when={folderCount() !== undefined}>
                    <div data-slot="file-reference-peek-status">{props.labels().items(folderCount()!)}</div>
                  </Match>
                  <Match when={preview.loading}>
                    <div data-slot="file-reference-peek-status" role="status">
                      {props.labels().loading}
                    </div>
                  </Match>
                  <Match when={result()?.status === "binary"}>
                    <div data-slot="file-reference-peek-status">{props.labels().binary}</div>
                  </Match>
                  <Match when={true}>
                    <div data-slot="file-reference-peek-status" data-missing="">
                      {current().outside
                        ? props.labels().missingOutside
                        : current().kind === "folder"
                          ? props.labels().folderMissing
                          : props.labels().missing}
                    </div>
                  </Match>
                </Switch>
              </div>
            </div>
            <div data-slot="file-reference-peek-actions">
              <Show when={result()?.status !== "missing"}>
                <ButtonV2
                  size="small"
                  variant="ghost"
                  icon={current().outside ? "outline-square-arrow" : "filetree"}
                  onClick={() => props.onOpen(current())}
                >
                  {current().outside ? props.labels().openOutside : props.labels().open}
                </ButtonV2>
                <Show when={props.actions()?.onRevealFileReference}>
                  <ButtonV2 size="small" variant="ghost" icon="folder-open" onClick={() => props.onReveal(current())}>
                    {props.actions()?.revealLabel ?? "Reveal in File Explorer"}
                  </ButtonV2>
                </Show>
              </Show>
              <ButtonV2 size="small" variant="ghost" icon={copied() ? "check" : "outline-copy"} onClick={copy}>
                {copied() ? props.labels().copied : props.labels().copy}
              </ButtonV2>
            </div>
          </div>
        )}
      </Show>
    </Presence>
  )
}
