import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261229021625_thread_search_indexes",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(
        `CREATE INDEX \`part_session_time_created_id_idx\` ON \`part\` (\`session_id\`,\`time_created\`,\`id\`);`,
      )
      yield* tx.run(
        `CREATE INDEX \`session_message_item_type_message_idx\` ON \`session_message_item\` (\`type\`,\`message_id\`);`,
      )
    })
  },
} satisfies DatabaseMigration.Migration
