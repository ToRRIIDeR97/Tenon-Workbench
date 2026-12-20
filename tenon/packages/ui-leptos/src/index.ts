export type ProjectCard = {
  readonly name: string
  readonly status: string
  readonly outcome: string
  readonly progressPercent: number
  readonly nextMilestone?: string | null
}

export type Translate = (key: string, params: Record<string, string>) => string

export interface ProjectCardDetails {
  update(card: ProjectCard, translate: Translate): void
  unmount(): void
  free(): void
}

export interface Islands {
  readonly ProjectCardDetails: new (parent: HTMLElement, card: ProjectCard, translate: Translate) => ProjectCardDetails
}

const state: { loaded?: Islands; loading?: Promise<Islands> } = {}

export function loadIslands(source?: BufferSource | URL | string) {
  state.loading ??= import("@tenon/ui-leptos/pkg").then(async (bindings) => {
    await bindings.default(source === undefined ? undefined : { module_or_path: source })
    state.loaded = bindings
    return bindings
  })
  return state.loading
}

export function islands() {
  return state.loaded
}
