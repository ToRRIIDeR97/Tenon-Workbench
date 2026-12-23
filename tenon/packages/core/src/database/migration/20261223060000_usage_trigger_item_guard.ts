import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"
import { createSearchAndUsageDDL } from "../search-usage-ddl"

export default {
  id: "20261223060000_usage_trigger_item_guard",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`DROP TRIGGER IF EXISTS \`session_message_usage_ai\`;`)
      yield* tx.run(`DROP TRIGGER IF EXISTS \`session_message_usage_au\`;`)
      yield* createSearchAndUsageDDL(tx)
    })
  },
} satisfies DatabaseMigration.Migration
