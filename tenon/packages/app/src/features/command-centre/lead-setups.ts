import { useQuery, useQueryClient } from "@tanstack/solid-query"
import type { Harness } from "@tenon/schema/harness"
import { createStore } from "solid-js/store"
import { useLayout } from "@/context/layout"
import { usePlatform } from "@/context/platform"
import { useServer } from "@/context/server"
import { useServerSDK } from "@/context/server-sdk"
import {
  readLeadSetups,
  writeLeadSetups,
  type LeadSetup,
  type LeadSetups,
  type SetupMember,
} from "@/features/second-brain/client"

export const MAX_SETUPS = 20
export const MAX_WORKERS = 6
export const MAX_NAME = 60

export function setupName(setup: Pick<LeadSetup, "name" | "lead" | "workers">, label: (member: SetupMember) => string) {
  if (setup.name.trim()) return setup.name.trim()
  return [...new Set([setup.lead, ...setup.workers].map(label))].join(" + ")
}

export function memberLabel(instances: ReadonlyArray<Harness.Instance> | undefined, member: SetupMember) {
  const instance = instances?.find((item) => item.id === member.agent)
  if (!member.model) return instance?.name ?? member.agent
  return instance?.models.find((model) => model.id === member.model)?.name ?? member.model
}

export function saveSetup(store: LeadSetups, setup: LeadSetup): LeadSetups {
  const known = store.setups.some((item) => item.id === setup.id)
  return {
    active: setup.id,
    setups: known ? store.setups.map((item) => (item.id === setup.id ? setup : item)) : [...store.setups, setup],
  }
}

export function removeSetup(store: LeadSetups, id: string): LeadSetups {
  return {
    ...(store.active && store.active !== id ? { active: store.active } : {}),
    setups: store.setups.filter((item) => item.id !== id),
  }
}

export function createLeadSetups() {
  const layout = useLayout()
  const platform = usePlatform()
  const server = useServer()
  const serverSDK = useServerSDK()
  const queries = useQueryClient()
  const [state, setState] = createStore({ saving: false, failed: false })
  const key = () => ["command", "lead-setups", server.key]
  const client = () => ({
    server: serverSDK().server,
    fetch: platform.fetch,
    target: { directory: layout.home.workspace() ?? "", header: true as const },
  })
  const query = useQuery(() => ({
    queryKey: key(),
    enabled: !!layout.home.workspace(),
    queryFn: () => readLeadSetups(client()),
    staleTime: 10_000,
    refetchOnMount: true,
  }))
  const store = (): LeadSetups => query.data ?? { setups: [] }
  return {
    ready: () => query.isSuccess,
    store,
    active: () => store().setups.find((setup) => setup.id === store().active),
    saving: () => state.saving,
    failed: () => state.failed,
    async save(change: (current: LeadSetups) => LeadSetups) {
      setState({ saving: true, failed: false })
      try {
        const saved = await writeLeadSetups(client(), change(await readLeadSetups(client())))
        queries.setQueryData(key(), saved)
        return true
      } catch {
        setState("failed", true)
        return false
      } finally {
        setState("saving", false)
      }
    },
  }
}
