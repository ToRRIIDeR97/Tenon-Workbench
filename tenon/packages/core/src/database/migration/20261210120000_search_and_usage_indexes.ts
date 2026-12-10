import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"
import { backfillSearchAndUsage, createSearchAndUsageDDL } from "../search-usage-ddl"

export default {
  id: "20261210120000_search_and_usage_indexes",
  up(tx) {
    return Effect.gen(function* () {
      yield* createSearchAndUsageDDL(tx)
      yield* backfillSearchAndUsage(tx)
    })
  },
} satisfies DatabaseMigration.Migration
