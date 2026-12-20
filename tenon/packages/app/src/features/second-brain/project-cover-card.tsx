import { islands, loadIslands, type Islands, type ProjectCard, type ProjectCardDetails } from "@tenon/ui-leptos"
import { createEffect, createMemo, on, onCleanup, onMount } from "solid-js"
import { useLanguage } from "@/context/language"
import type { ProjectRecord } from "./client"
import { coverMorphing, PROJECT_COVER_MORPH, useProjectCoverImage } from "./project-cover-cache"
import { ProjectCover } from "./project-home"

export function ProjectCoverCard(props: {
  project: ProjectRecord
  directory: string
  index: number
  onOpen: () => void
}) {
  const language = useLanguage()
  const cover = useProjectCoverImage(
    () => props.directory,
    () => props.project,
  )
  const card = createMemo<ProjectCard>(() => ({
    name: props.project.name,
    status: props.project.status,
    outcome: props.project.outcome,
    progressPercent: props.project.progressPercent,
    nextMilestone: props.project.nextMilestone,
  }))
  const translate = (key: string, params: Record<string, string>) =>
    language.t(key as Parameters<typeof language.t>[0], params)
  let button!: HTMLButtonElement
  onMount(() => {
    const island: { details?: ProjectCardDetails; disposed?: boolean } = {}
    const mount = (bindings: Islands) => {
      if (island.disposed) return
      island.details = new bindings.ProjectCardDetails(button, card(), translate)
    }
    const loaded = islands()
    if (loaded) mount(loaded)
    else void loadIslands().then(mount)
    createEffect(on([card, language.locale], () => island.details?.update(card(), translate), { defer: true }))
    onCleanup(() => {
      island.disposed = true
      island.details?.unmount()
      island.details?.free()
    })
  })
  return (
    <button
      ref={button}
      type="button"
      data-project-row={props.project.id}
      class="group -m-1.5 flex min-w-0 flex-col gap-2.5 rounded-[18px] p-1.5 text-left animate-enter transition-colors duration-short ease-standard hover:bg-v2-overlay-simple-overlay-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-v2-border-border-focus motion-reduce:transition-none"
      style={{ "animation-delay": `${Math.min(props.index, 8) * 40}ms` }}
      onClick={() => props.onOpen()}
    >
      <ProjectCover
        class="w-full transition-transform duration-short ease-standard group-hover:scale-[1.015] motion-reduce:transition-none"
        image={cover.image()}
        frame={props.project.coverFrame}
        morph={coverMorphing() === props.project.id ? PROJECT_COVER_MORPH : undefined}
      />
    </button>
  )
}
