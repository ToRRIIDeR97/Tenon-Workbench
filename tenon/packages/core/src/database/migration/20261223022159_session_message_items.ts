import { Effect } from "effect"
import type { DatabaseMigration } from "../migration"

export default {
  id: "20261223022159_session_message_items",
  up(tx) {
    return Effect.gen(function* () {
      yield* tx.run(`
        CREATE TABLE \`session_message_item\` (
          \`message_id\` text NOT NULL,
          \`ordinal\` integer NOT NULL,
          \`type\` text NOT NULL,
          \`item_id\` text NOT NULL,
          \`data\` text NOT NULL,
          CONSTRAINT \`session_message_item_pk\` PRIMARY KEY(\`message_id\`, \`ordinal\`),
          CONSTRAINT \`fk_session_message_item_message_id_session_message_id_fk\` FOREIGN KEY (\`message_id\`) REFERENCES \`session_message\`(\`id\`) ON DELETE CASCADE
        );
      `)
      yield* tx.run(`ALTER TABLE \`session_message\` ADD \`live\` integer DEFAULT 0 NOT NULL;`)
      yield* tx.run(
        `CREATE INDEX \`session_message_item_message_item_idx\` ON \`session_message_item\` (\`message_id\`,\`item_id\`,\`ordinal\`);`,
      )
    })
  },
} satisfies DatabaseMigration.Migration
