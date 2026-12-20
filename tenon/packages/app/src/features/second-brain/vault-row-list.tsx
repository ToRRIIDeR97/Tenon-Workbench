import type { VaultRow } from "@tenon/ui-leptos"
import { createMemo } from "solid-js"
import { sameFields, useIsland } from "@/utils/island"

const sameRows = (a: ReadonlyArray<VaultRow>, b: ReadonlyArray<VaultRow>) =>
  a.length === b.length && a.every((row, index) => sameFields(row, b[index]!))

export function VaultRowList(props: {
  class: string
  label?: string
  rows: ReadonlyArray<VaultRow>
  onOpen: (kind: VaultRow["kind"], id: string) => void
}) {
  const rows = createMemo(() => props.rows, [], { equals: sameRows })
  let list!: HTMLUListElement
  useIsland(
    (bindings, translate) => new bindings.VaultRows(list, rows(), translate, (kind, id) => props.onOpen(kind, id)),
    rows,
    (island, translate) => island.update(rows(), translate),
  )
  return <ul ref={list} class={props.class} aria-label={props.label} />
}
