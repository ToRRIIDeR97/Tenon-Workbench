import { Effect } from "effect"
import type { DatabaseMigration } from "./migration"

type Tx = Parameters<DatabaseMigration.Migration["up"]>[0]

const subagentsExpr = (ref: "NEW" | "session_message") => `
  NULLIF((
    SELECT json_group_array(json_object(
      'name', coalesce(json_extract(value, '$.state.input.agent'), json_extract(value, '$.state.input.subagent_type')),
      'description', json_extract(value, '$.state.input.description'),
      'usage', coalesce(
        json_extract(value, '$.provider.resultMetadata.acp.usage'),
        json_extract(value, '$.state.structured.acp.usage')
      ),
      'output', CASE
        WHEN json_extract(value, '$.provider.resultMetadata.acp.usage') IS NULL
          AND json_extract(value, '$.state.structured.acp.usage') IS NULL
        THEN substr(coalesce(json_extract(value, '$.state.result.value'), json_extract(value, '$.state.content[0].text'), ''), 1, 600)
          || ' ' || substr(coalesce(json_extract(value, '$.state.result.value'), json_extract(value, '$.state.content[0].text'), ''), -600)
      END
    ))
    FROM json_each(${ref}.\`data\`, '$.content') AS item
    WHERE CASE WHEN item.type = 'object'
      THEN json_extract(item.value, '$.type') = 'tool' AND json_extract(item.value, '$.name') = 'acp_subagent'
      ELSE 0
    END
  ), '[]')
`

export function createSearchAndUsageDDL(tx: Tx) {
  return Effect.gen(function* () {
    yield* tx.run(
      `CREATE INDEX IF NOT EXISTS \`session_message_type_time_created_idx\` ON \`session_message\` (\`type\`,\`time_created\`);`,
    )
    yield* tx.run(`CREATE INDEX IF NOT EXISTS \`message_time_created_idx\` ON \`message\` (\`time_created\`);`)

    yield* tx.run(`
      CREATE TABLE IF NOT EXISTS \`token_usage_entry\` (
        \`id\` text PRIMARY KEY,
        \`source\` text NOT NULL,
        \`session_id\` text NOT NULL,
        \`time_created\` integer NOT NULL,
        \`harness\` text,
        \`model\` text,
        \`has_tokens\` integer NOT NULL DEFAULT 0,
        \`tokens_input\` integer NOT NULL DEFAULT 0,
        \`tokens_output\` integer NOT NULL DEFAULT 0,
        \`tokens_reasoning\` integer NOT NULL DEFAULT 0,
        \`tokens_cache_read\` integer NOT NULL DEFAULT 0,
        \`tokens_cache_write\` integer NOT NULL DEFAULT 0,
        \`cost\` real,
        \`subagents\` text
      );
    `)
    yield* tx.run(
      `CREATE INDEX IF NOT EXISTS \`token_usage_entry_time_created_idx\` ON \`token_usage_entry\` (\`time_created\`,\`session_id\`);`,
    )
    yield* tx.run(
      `CREATE INDEX IF NOT EXISTS \`token_usage_entry_session_idx\` ON \`token_usage_entry\` (\`session_id\`);`,
    )

    yield* tx.run(`
      CREATE TRIGGER IF NOT EXISTS \`session_message_usage_ai\` AFTER INSERT ON \`session_message\`
      WHEN NEW.\`type\` = 'assistant'
      BEGIN
        INSERT OR REPLACE INTO \`token_usage_entry\` (\`id\`, \`source\`, \`session_id\`, \`time_created\`, \`harness\`, \`model\`, \`has_tokens\`, \`tokens_input\`, \`tokens_output\`, \`tokens_reasoning\`, \`tokens_cache_read\`, \`tokens_cache_write\`, \`cost\`, \`subagents\`)
        VALUES (
          'v2:' || NEW.\`id\`,
          'v2',
          NEW.\`session_id\`,
          NEW.\`time_created\`,
          json_extract(NEW.\`data\`, '$.harnessInstanceID'),
          json_extract(NEW.\`data\`, '$.model.id'),
          CASE WHEN json_type(NEW.\`data\`, '$.tokens') = 'object' THEN 1 ELSE 0 END,
          COALESCE(json_extract(NEW.\`data\`, '$.tokens.input'), 0),
          COALESCE(json_extract(NEW.\`data\`, '$.tokens.output'), 0),
          COALESCE(json_extract(NEW.\`data\`, '$.tokens.reasoning'), 0),
          COALESCE(json_extract(NEW.\`data\`, '$.tokens.cache.read'), 0),
          COALESCE(json_extract(NEW.\`data\`, '$.tokens.cache.write'), 0),
          json_extract(NEW.\`data\`, '$.cost'),
          ${subagentsExpr("NEW")}
        );
      END;
    `)
    yield* tx.run(`
      CREATE TRIGGER IF NOT EXISTS \`session_message_usage_au\` AFTER UPDATE OF \`data\`, \`type\`, \`time_created\` ON \`session_message\`
      WHEN typeof(NEW.\`data\`) = 'text'
      BEGIN
        DELETE FROM \`token_usage_entry\` WHERE \`id\` = 'v2:' || OLD.\`id\`;
        INSERT OR REPLACE INTO \`token_usage_entry\` (\`id\`, \`source\`, \`session_id\`, \`time_created\`, \`harness\`, \`model\`, \`has_tokens\`, \`tokens_input\`, \`tokens_output\`, \`tokens_reasoning\`, \`tokens_cache_read\`, \`tokens_cache_write\`, \`cost\`, \`subagents\`)
        SELECT
          'v2:' || NEW.\`id\`,
          'v2',
          NEW.\`session_id\`,
          NEW.\`time_created\`,
          json_extract(NEW.\`data\`, '$.harnessInstanceID'),
          json_extract(NEW.\`data\`, '$.model.id'),
          CASE WHEN json_type(NEW.\`data\`, '$.tokens') = 'object' THEN 1 ELSE 0 END,
          COALESCE(json_extract(NEW.\`data\`, '$.tokens.input'), 0),
          COALESCE(json_extract(NEW.\`data\`, '$.tokens.output'), 0),
          COALESCE(json_extract(NEW.\`data\`, '$.tokens.reasoning'), 0),
          COALESCE(json_extract(NEW.\`data\`, '$.tokens.cache.read'), 0),
          COALESCE(json_extract(NEW.\`data\`, '$.tokens.cache.write'), 0),
          json_extract(NEW.\`data\`, '$.cost'),
          ${subagentsExpr("NEW")}
        WHERE NEW.\`type\` = 'assistant';
      END;
    `)
    yield* tx.run(`
      CREATE TRIGGER IF NOT EXISTS \`session_message_usage_ad\` AFTER DELETE ON \`session_message\`
      BEGIN
        DELETE FROM \`token_usage_entry\` WHERE \`id\` = 'v2:' || OLD.\`id\`;
      END;
    `)

    yield* tx.run(`
      CREATE TRIGGER IF NOT EXISTS \`message_usage_ai\` AFTER INSERT ON \`message\`
      WHEN json_extract(NEW.\`data\`, '$.role') = 'assistant'
      BEGIN
        INSERT OR REPLACE INTO \`token_usage_entry\` (\`id\`, \`source\`, \`session_id\`, \`time_created\`, \`harness\`, \`model\`, \`has_tokens\`, \`tokens_input\`, \`tokens_output\`, \`tokens_reasoning\`, \`tokens_cache_read\`, \`tokens_cache_write\`, \`cost\`, \`subagents\`)
        VALUES (
          'v1:' || NEW.\`id\`,
          'v1',
          NEW.\`session_id\`,
          NEW.\`time_created\`,
          NULL,
          json_extract(NEW.\`data\`, '$.modelID'),
          CASE WHEN json_type(NEW.\`data\`, '$.tokens') = 'object' THEN 1 ELSE 0 END,
          COALESCE(json_extract(NEW.\`data\`, '$.tokens.input'), 0),
          COALESCE(json_extract(NEW.\`data\`, '$.tokens.output'), 0),
          COALESCE(json_extract(NEW.\`data\`, '$.tokens.reasoning'), 0),
          COALESCE(json_extract(NEW.\`data\`, '$.tokens.cache.read'), 0),
          COALESCE(json_extract(NEW.\`data\`, '$.tokens.cache.write'), 0),
          json_extract(NEW.\`data\`, '$.cost'),
          NULL
        );
      END;
    `)
    yield* tx.run(`
      CREATE TRIGGER IF NOT EXISTS \`message_usage_au\` AFTER UPDATE OF \`data\`, \`time_created\` ON \`message\`
      WHEN typeof(NEW.\`data\`) = 'text'
      BEGIN
        DELETE FROM \`token_usage_entry\` WHERE \`id\` = 'v1:' || OLD.\`id\`;
        INSERT OR REPLACE INTO \`token_usage_entry\` (\`id\`, \`source\`, \`session_id\`, \`time_created\`, \`harness\`, \`model\`, \`has_tokens\`, \`tokens_input\`, \`tokens_output\`, \`tokens_reasoning\`, \`tokens_cache_read\`, \`tokens_cache_write\`, \`cost\`, \`subagents\`)
        SELECT
          'v1:' || NEW.\`id\`,
          'v1',
          NEW.\`session_id\`,
          NEW.\`time_created\`,
          NULL,
          json_extract(NEW.\`data\`, '$.modelID'),
          CASE WHEN json_type(NEW.\`data\`, '$.tokens') = 'object' THEN 1 ELSE 0 END,
          COALESCE(json_extract(NEW.\`data\`, '$.tokens.input'), 0),
          COALESCE(json_extract(NEW.\`data\`, '$.tokens.output'), 0),
          COALESCE(json_extract(NEW.\`data\`, '$.tokens.reasoning'), 0),
          COALESCE(json_extract(NEW.\`data\`, '$.tokens.cache.read'), 0),
          COALESCE(json_extract(NEW.\`data\`, '$.tokens.cache.write'), 0),
          json_extract(NEW.\`data\`, '$.cost'),
          NULL
        WHERE json_extract(NEW.\`data\`, '$.role') = 'assistant';
      END;
    `)
    yield* tx.run(`
      CREATE TRIGGER IF NOT EXISTS \`message_usage_ad\` AFTER DELETE ON \`message\`
      BEGIN
        DELETE FROM \`token_usage_entry\` WHERE \`id\` = 'v1:' || OLD.\`id\`;
      END;
    `)
    yield* tx.run(`
      CREATE TRIGGER IF NOT EXISTS \`session_usage_ad\` AFTER DELETE ON \`session\`
      BEGIN
        DELETE FROM \`token_usage_entry\` WHERE \`session_id\` = OLD.\`id\`;
      END;
    `)
  })
}

export function backfillSearchAndUsage(tx: Tx) {
  return Effect.gen(function* () {
    yield* tx.run(`DELETE FROM \`token_usage_entry\`;`)
    yield* tx.run(`
      INSERT OR REPLACE INTO \`token_usage_entry\` (\`id\`, \`source\`, \`session_id\`, \`time_created\`, \`harness\`, \`model\`, \`has_tokens\`, \`tokens_input\`, \`tokens_output\`, \`tokens_reasoning\`, \`tokens_cache_read\`, \`tokens_cache_write\`, \`cost\`, \`subagents\`)
      SELECT
        'v2:' || \`id\`,
        'v2',
        \`session_id\`,
        \`time_created\`,
        json_extract(\`data\`, '$.harnessInstanceID'),
        json_extract(\`data\`, '$.model.id'),
        CASE WHEN json_type(\`data\`, '$.tokens') = 'object' THEN 1 ELSE 0 END,
        COALESCE(json_extract(\`data\`, '$.tokens.input'), 0),
        COALESCE(json_extract(\`data\`, '$.tokens.output'), 0),
        COALESCE(json_extract(\`data\`, '$.tokens.reasoning'), 0),
        COALESCE(json_extract(\`data\`, '$.tokens.cache.read'), 0),
        COALESCE(json_extract(\`data\`, '$.tokens.cache.write'), 0),
        json_extract(\`data\`, '$.cost'),
        ${subagentsExpr("session_message")}
      FROM \`session_message\`
      WHERE \`type\` = 'assistant';
    `)
    yield* tx.run(`
      INSERT OR REPLACE INTO \`token_usage_entry\` (\`id\`, \`source\`, \`session_id\`, \`time_created\`, \`harness\`, \`model\`, \`has_tokens\`, \`tokens_input\`, \`tokens_output\`, \`tokens_reasoning\`, \`tokens_cache_read\`, \`tokens_cache_write\`, \`cost\`, \`subagents\`)
      SELECT
        'v1:' || \`id\`,
        'v1',
        \`session_id\`,
        \`time_created\`,
        NULL,
        json_extract(\`data\`, '$.modelID'),
        CASE WHEN json_type(\`data\`, '$.tokens') = 'object' THEN 1 ELSE 0 END,
        COALESCE(json_extract(\`data\`, '$.tokens.input'), 0),
        COALESCE(json_extract(\`data\`, '$.tokens.output'), 0),
        COALESCE(json_extract(\`data\`, '$.tokens.reasoning'), 0),
        COALESCE(json_extract(\`data\`, '$.tokens.cache.read'), 0),
        COALESCE(json_extract(\`data\`, '$.tokens.cache.write'), 0),
        json_extract(\`data\`, '$.cost'),
        NULL
      FROM \`message\`
      WHERE json_extract(\`data\`, '$.role') = 'assistant';
    `)
  })
}
