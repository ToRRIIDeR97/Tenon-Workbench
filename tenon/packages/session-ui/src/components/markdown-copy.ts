import { tooltipOpenDelay } from "@tenon/ui/v2/tooltip-delay"
import "@tenon/ui/v2/tooltip-v2.css"

export type CopyLabels = {
  copy: string
  copied: string
}

export const COPY_BUTTON_SELECTOR = '[data-slot="markdown-copy-button"]'
const TOOLTIP_ID = "markdown-copy-tooltip"
const TOOLTIP_EXIT_MS = 150
const TOOLTIP_GAP = 4
const VIEWPORT_MARGIN = 8
const COPIED_MS = 2000

type Tooltip = {
  host: HTMLElement
  element: HTMLElement
  stop: () => void
}

let tooltip: Tooltip | undefined
let lastClosedAt: number | undefined

export function createCopyButton(labels: CopyLabels, template: () => Node) {
  const host = document.createElement("div")
  host.setAttribute("data-slot", "markdown-copy-button")
  const trigger = document.createElement("div")
  trigger.setAttribute("data-component", "tooltip-v2-trigger")
  trigger.appendChild(template().cloneNode(true))
  host.appendChild(trigger)
  setCopyState(host, labels, false)
  return host
}

export function setCopyState(host: HTMLElement, labels: CopyLabels, copied: boolean) {
  const label = copied ? labels.copied : labels.copy
  host.querySelector("button")?.setAttribute("aria-label", label)
  if (copied) host.setAttribute("data-copied", "true")
  else host.removeAttribute("data-copied")
  if (tooltip?.host === host) tooltip.element.textContent = label
}

export function dismissDetachedCopyTooltip() {
  if (tooltip && !tooltip.host.isConnected) hideTooltip()
}

function hideTooltip() {
  if (!tooltip) return
  const { host, element, stop } = tooltip
  tooltip = undefined
  lastClosedAt = Date.now()
  stop()
  host.firstElementChild?.removeAttribute("aria-describedby")
  element.removeAttribute("id")
  element.setAttribute("data-closed", "")
  setTimeout(() => element.remove(), TOOLTIP_EXIT_MS)
}

function showTooltip(host: HTMLElement) {
  if (!host.isConnected) return
  hideTooltip()
  const element = document.createElement("div")
  element.id = TOOLTIP_ID
  element.setAttribute("role", "tooltip")
  element.setAttribute("data-component", "tooltip-v2")
  element.setAttribute("data-placement", "top")
  const theme = host.closest("[data-theme]")?.getAttribute("data-theme")
  if (theme) element.setAttribute("data-theme", theme)
  element.textContent = host.querySelector("button")?.getAttribute("aria-label") ?? ""
  element.style.position = "fixed"
  document.body.appendChild(element)
  const anchor = host.getBoundingClientRect()
  const centered = anchor.left + (anchor.width - element.offsetWidth) / 2
  const above = anchor.top - element.offsetHeight - TOOLTIP_GAP
  element.style.left = `${Math.max(VIEWPORT_MARGIN, Math.min(centered, window.innerWidth - element.offsetWidth - VIEWPORT_MARGIN))}px`
  element.style.top = `${above < 0 ? anchor.bottom + TOOLTIP_GAP : above}px`
  host.firstElementChild?.setAttribute("aria-describedby", TOOLTIP_ID)
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") hideTooltip()
  }
  const onScroll = (event: Event) => {
    if (event.target instanceof Node && event.target.contains(host)) hideTooltip()
  }
  document.addEventListener("keydown", onKeyDown, true)
  window.addEventListener("scroll", onScroll, { capture: true })
  tooltip = {
    host,
    element,
    stop: () => {
      document.removeEventListener("keydown", onKeyDown, true)
      window.removeEventListener("scroll", onScroll, { capture: true })
    },
  }
}

export function setupCodeCopy(root: HTMLElement, getLabels: () => CopyLabels) {
  const timeouts = new Map<HTMLElement, ReturnType<typeof setTimeout>>()
  let hovered: HTMLElement | undefined
  let opening: ReturnType<typeof setTimeout> | undefined

  const hostOf = (target: EventTarget | null) => {
    if (!(target instanceof Element)) return
    const host = target.closest(COPY_BUTTON_SELECTOR)
    return host instanceof HTMLElement ? host : undefined
  }
  const cancelOpening = () => {
    clearTimeout(opening)
    opening = undefined
  }
  const dismiss = () => {
    cancelOpening()
    if (tooltip && root.contains(tooltip.host)) hideTooltip()
  }

  const handlePointerOver = (event: PointerEvent) => {
    if (event.pointerType === "touch") return
    const host = hostOf(event.target)
    if (!host || host === hovered) return
    hovered = host
    cancelOpening()
    const delay = tooltipOpenDelay(lastClosedAt, Date.now())
    if (delay === 0) return showTooltip(host)
    opening = setTimeout(() => showTooltip(host), delay)
  }
  const handlePointerOut = (event: PointerEvent) => {
    if (!hovered || hostOf(event.target) !== hovered) return
    if (event.relatedTarget instanceof Node && hovered.contains(event.relatedTarget)) return
    hovered = undefined
    dismiss()
  }
  const handlePointerDown = (event: PointerEvent) => {
    if (hostOf(event.target)) dismiss()
  }
  const handleKeyDown = (event: KeyboardEvent) => {
    if ((event.key === "Enter" || event.key === " ") && hostOf(event.target)) dismiss()
  }
  const handleClick = async (event: MouseEvent) => {
    const button = hostOf(event.target)
    if (!button) return
    const code = button.closest('[data-component="markdown-code"]')?.querySelector("code")
    const content = code?.textContent ?? ""
    if (!content) return
    const clipboard = navigator?.clipboard
    if (!clipboard) return
    await clipboard.writeText(content)
    const labels = getLabels()
    setCopyState(button, labels, true)
    clearTimeout(timeouts.get(button))
    timeouts.set(
      button,
      setTimeout(() => setCopyState(button, labels, false), COPIED_MS),
    )
  }

  root.querySelectorAll<HTMLElement>(COPY_BUTTON_SELECTOR).forEach((button) => {
    setCopyState(button, getLabels(), button.getAttribute("data-copied") === "true")
  })

  root.addEventListener("click", handleClick)
  root.addEventListener("pointerover", handlePointerOver)
  root.addEventListener("pointerout", handlePointerOut)
  root.addEventListener("pointerdown", handlePointerDown, true)
  root.addEventListener("keydown", handleKeyDown, true)

  return () => {
    root.removeEventListener("click", handleClick)
    root.removeEventListener("pointerover", handlePointerOver)
    root.removeEventListener("pointerout", handlePointerOut)
    root.removeEventListener("pointerdown", handlePointerDown, true)
    root.removeEventListener("keydown", handleKeyDown, true)
    timeouts.forEach(clearTimeout)
    dismiss()
  }
}
