import { createClient } from "@libsql/client";
import pg from "pg";
import { resolve } from "node:path";

const { Pool } = pg;

const sqliteUrl = `file:${resolve(process.env.OPENCREWBOT_DATA_DIR || "./data", "opencrewbot.db")}`;
const postgresUrl = process.env.OPENCREWBOT_DATABASE_URL || process.env.DATABASE_URL;

if (!postgresUrl) throw new Error("Set OPENCREWBOT_DATABASE_URL or DATABASE_URL.");
if (!/^postgres(?:ql)?:\/\//i.test(postgresUrl)) throw new Error("The destination must be a PostgreSQL URL.");

const sqlite = createClient({ url: sqliteUrl });
const pool = new Pool({ connectionString: postgresUrl });
const tableNames = [
  "bots",
  "rooms",
  "messages",
  "settings",
  "conversations",
  "execution_runs",
  "execution_tasks",
  "approval_requests",
  "memory_records",
  "audit_events",
  "workflow_templates",
  "scheduled_workflows",
  "workflow_schedule_leases",
  "workflow_runs",
  "skills",
  "collaboration_records",
];

function quoteIdentifier(value) {
  return `"${value.replaceAll('"', '""')}"`;
}

const schema = [
  "CREATE TABLE IF NOT EXISTS bots (id TEXT PRIMARY KEY, data TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS rooms (id TEXT PRIMARY KEY, data TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, created_at TEXT NOT NULL, data TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS messages_by_conversation ON messages (conversation_id, created_at)",
  "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, data TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, generation INTEGER NOT NULL DEFAULT 0, last_read_at TEXT)",
  "CREATE TABLE IF NOT EXISTS execution_runs (id TEXT PRIMARY KEY, status TEXT NOT NULL, created_at TEXT NOT NULL, data TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS execution_runs_by_created ON execution_runs (created_at)",
  "CREATE TABLE IF NOT EXISTS execution_tasks (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, data TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS execution_tasks_by_run ON execution_tasks (run_id, created_at)",
  "CREATE TABLE IF NOT EXISTS approval_requests (id TEXT PRIMARY KEY, status TEXT NOT NULL, created_at TEXT NOT NULL, data TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS memory_records (id TEXT PRIMARY KEY, scope TEXT NOT NULL, owner_id TEXT NOT NULL, created_at TEXT NOT NULL, data TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS memory_records_by_owner ON memory_records (scope, owner_id, created_at)",
  "CREATE TABLE IF NOT EXISTS audit_events (id TEXT PRIMARY KEY, event_type TEXT NOT NULL, created_at TEXT NOT NULL, data TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS audit_events_by_created ON audit_events (created_at)",
  "CREATE TABLE IF NOT EXISTS workflow_templates (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, data TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS scheduled_workflows (id TEXT PRIMARY KEY, status TEXT NOT NULL, created_at TEXT NOT NULL, data TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS scheduled_workflows_by_status ON scheduled_workflows (status, created_at)",
  "CREATE TABLE IF NOT EXISTS workflow_schedule_leases (schedule_id TEXT PRIMARY KEY, claimed_until TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS workflow_runs (id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, data TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS workflow_runs_by_workflow ON workflow_runs (workflow_id, created_at)",
  "CREATE TABLE IF NOT EXISTS skills (id TEXT PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL, created_at TEXT NOT NULL, data TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS collaboration_records (id TEXT PRIMARY KEY, room_id TEXT NOT NULL, created_at TEXT NOT NULL, data TEXT NOT NULL)",
];

const primaryKeys = {
  bots: ["id"],
  rooms: ["id"],
  messages: ["id"],
  settings: ["key"],
  conversations: ["id"],
  execution_runs: ["id"],
  execution_tasks: ["id"],
  approval_requests: ["id"],
  memory_records: ["id"],
  audit_events: ["id"],
  workflow_templates: ["id"],
  scheduled_workflows: ["id"],
  workflow_schedule_leases: ["schedule_id"],
  workflow_runs: ["id"],
  skills: ["id"],
  collaboration_records: ["id"],
};

try {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const statement of schema) await client.query(statement);
    for (const table of tableNames) {
      const source = await sqlite.execute(`SELECT * FROM ${quoteIdentifier(table)}`);
      if (!source.rows.length) continue;

      const columns = Object.keys(source.rows[0]);
      const quotedColumns = columns.map(quoteIdentifier);
      const keys = primaryKeys[table] ?? [];
      const conflict = keys.length
        ? ` ON CONFLICT (${keys.map(quoteIdentifier).join(", ")}) DO UPDATE SET ${columns
            .filter((column) => !keys.includes(column))
            .map((column) => `${quoteIdentifier(column)} = EXCLUDED.${quoteIdentifier(column)}`)
            .join(", ")}`
        : "";

      for (const row of source.rows) {
        const values = columns.map((column) => row[column]);
        const placeholders = values.map((_, index) => `$${index + 1}`).join(", ");
        await client.query(
          `INSERT INTO ${quoteIdentifier(table)} (${quotedColumns.join(", ")}) VALUES (${placeholders})${conflict}`,
          values,
        );
      }
      console.log(`Migrated ${source.rows.length} row(s) into ${table}`);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  console.log("PostgreSQL migration complete.");
} finally {
  sqlite.close();
  await pool.end();
}
