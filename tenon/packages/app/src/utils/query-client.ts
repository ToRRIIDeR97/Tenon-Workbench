import type { QueryClientConfig } from "@tanstack/solid-query"

export const queryClientOptions = {
  defaultOptions: {
    queries: {
      gcTime: 10 * 60_000,
      refetchOnReconnect: false,
      refetchOnMount: false,
      refetchOnWindowFocus: false,
    },
  },
} satisfies QueryClientConfig
