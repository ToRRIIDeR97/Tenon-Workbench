import {
  QueryObserver,
  useQueryClient,
  type QueryKey,
  type QueryObserverOptions,
  type QueryObserverResult,
} from "@tanstack/solid-query"
import { createComputed, createSignal, onCleanup, untrack } from "solid-js"

export function useQueryValue<TData, TKey extends QueryKey = QueryKey>(
  options: () => QueryObserverOptions<TData, Error, TData, TData, TKey>,
) {
  const client = useQueryClient()
  const observer = new QueryObserver(client, untrack(options))
  const current = () => observer.getOptimisticResult(client.defaultQueryOptions(observer.options))
  const [result, setResult] = createSignal<QueryObserverResult<TData, Error>>(current(), { equals: false })
  createComputed(() => {
    const next = options()
    untrack(() => {
      observer.setOptions(next)
      setResult(current)
    })
  })
  onCleanup(observer.subscribe((next) => setResult(() => next)))
  return result
}
