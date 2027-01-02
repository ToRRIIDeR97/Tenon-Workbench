export const popoverSurfaceClass =
  "rounded-[var(--v2-radius-lg)] bg-v2-background-bg-base p-2 text-v2-text-text-base shadow-[var(--v2-elevation-floating)]"

export const menuItemsClass =
  "[&_[data-component=menu-v2-item]]:!h-9 [&_[data-component=menu-v2-item]]:!rounded-[12px] [&_[data-component=menu-v2-item][data-checked]]:!bg-v2-background-bg-accent-container [&_[data-component=menu-v2-item][data-checked]]:![--menu-v2-accent:var(--v2-text-text-on-accent-container)] [&_[data-slot=menu-v2-separator]]:!mx-2 [&_[data-slot=menu-v2-separator]]:!my-1 [&_[data-slot=menu-v2-separator]]:!w-auto"

export const menuSurfaceClass = `!rounded-[16px] !p-1.5 ${menuItemsClass}`

export const activeOverlayClass =
  "![background-image:linear-gradient(var(--v2-overlay-simple-overlay-hover),var(--v2-overlay-simple-overlay-hover))]"

export const searchFieldClass =
  "h-9 w-full min-w-0 rounded-full border-0 bg-v2-background-bg-layer-01 pl-9 pr-3 type-body-compact text-v2-text-text-base shadow-[inset_0_0_0_1px_var(--v2-border-border-base)] outline-none transition-shadow duration-short ease-standard placeholder:text-v2-text-text-faint hover:shadow-[inset_0_0_0_1px_var(--v2-border-border-strong)] focus-visible:shadow-[inset_0_0_0_2px_var(--v2-border-border-focus)] motion-reduce:transition-none"

export const filledFieldClass = "!h-10 !w-full"

export const listRowClass =
  "flex min-h-9 w-full min-w-0 items-center gap-3 rounded-[var(--v2-radius-sm)] px-3 py-2 text-left type-body-compact text-v2-text-text-base transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover active:bg-v2-overlay-simple-overlay-pressed focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-v2-border-border-focus aria-selected:bg-v2-overlay-simple-overlay-pressed aria-selected:[font-weight:600] motion-reduce:transition-none"

export const listV2Class =
  "[&_[data-slot=list-search-wrapper]]:!pb-1 [&_[data-slot=list-search]]:!h-9 [&_[data-slot=list-search]]:!rounded-full [&_[data-slot=list-search]]:!bg-v2-background-bg-layer-01 [&_[data-slot=list-search]]:!px-3 [&_[data-slot=list-search]]:!shadow-[inset_0_0_0_1px_var(--v2-border-border-base)] [&_[data-slot=list-search]:focus-within]:!shadow-[inset_0_0_0_2px_var(--v2-border-border-focus)] [&_[data-slot=list-search]]:!text-[13px] [&_[data-slot=list-search]]:!text-v2-text-text-base [&_[data-slot=list-header]]:!bg-v2-background-bg-base [&_[data-slot=list-header]]:!text-[11px] [&_[data-slot=list-header]]:!leading-[14px] [&_[data-slot=list-header]]:!text-v2-text-text-muted [&_[data-slot=list-header]]:![font-weight:500] [&_[data-slot=list-header]::after]:!hidden [&_[data-slot=list-message]]:!text-[13px] [&_[data-slot=list-message]]:!text-v2-text-text-muted [&_[data-slot=list-items]]:!gap-0.5 [&_[data-slot=list-item]]:!min-h-9 [&_[data-slot=list-item]]:!rounded-[12px] [&_[data-slot=list-item]]:!px-3 [&_[data-slot=list-item]]:!text-[13px] [&_[data-slot=list-item]]:![font-weight:450] [&_[data-slot=list-item]]:!text-v2-text-text-base [&_[data-slot=list-item]]:transition-colors [&_[data-slot=list-item]]:duration-short [&_[data-slot=list-item]]:ease-standard [&_[data-slot=list-item]:active]:!bg-v2-overlay-simple-overlay-pressed [&_[data-slot=list-item][data-active=true]]:!bg-v2-overlay-simple-overlay-hover [&_[data-slot=list-item-divider]]:!hidden motion-reduce:[&_[data-slot=list-item]]:transition-none"

export const switchRowClass =
  "transition-[background-color,border-radius] duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover active:rounded-[12px] motion-reduce:transition-none [&_[data-slot=switch-label]]:flex [&_[data-slot=switch-label]]:min-w-0 [&_[data-slot=switch-label]]:flex-1 [&_[data-slot=switch-label]]:items-center [&_[data-slot=switch-label]]:gap-2.5"

export function statusDotClass(status: string | undefined) {
  if (status === "connected") return "bg-v2-state-fg-success"
  if (status === "failed" || status === "error") return "bg-v2-state-fg-danger"
  if (status === "needs_auth" || status === "needs_client_registration") return "bg-v2-state-fill-warning"
  return "bg-v2-border-border-strong"
}
