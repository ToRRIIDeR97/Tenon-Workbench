import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"
import { createSearchAndUsageDDL } from "../search-usage-ddl"

export default {
  id: "20261224174137_thread_pack",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`thread_pack\` (
          \`id\` integer PRIMARY KEY AUTOINCREMENT,
          \`aggregate_id\` text NOT NULL,
          \`first_seq\` integer,
          \`last_seq\` integer,
          \`first_event_id\` text,
          \`last_event_id\` text,
          \`data\` blob NOT NULL,
          \`events\` blob NOT NULL,
          CONSTRAINT \`fk_thread_pack_aggregate_id_event_sequence_aggregate_id_fk\` FOREIGN KEY (\`aggregate_id\`) REFERENCES \`event_sequence\`(\`aggregate_id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(
        `CREATE INDEX \`thread_pack_aggregate_seq_idx\` ON \`thread_pack\` (\`aggregate_id\`,\`last_seq\`);`,
      )
      yield* tx.run(
        `CREATE INDEX \`thread_pack_event_id_idx\` ON \`thread_pack\` (\`last_event_id\`,\`first_event_id\`);`,
      )
      yield* tx.run(`DROP TRIGGER IF EXISTS \`session_message_usage_au\`;`)
      yield* tx.run(`DROP TRIGGER IF EXISTS \`message_usage_au\`;`)
      yield* createSearchAndUsageDDL(tx)
    })
  },
} satisfies DatabaseMigration.Migration
