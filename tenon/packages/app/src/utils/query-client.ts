import type { QueryClientConfig } from "@tanstack/solid-query"

export const queryClientOptions = {
  defaultOptions: {
    queries: {
      gcTime: Number.POSITIVE_INFINITY,
      refetchOnReconnect: false,
      refetchOnMount: false,
      refetchOnWindowFocus: false,
    },
  },
} satisfies QueryClientConfig
