import { createClient, type Client as LibsqlClient } from "@libsql/client";
import { Pool, type PoolClient } from "pg";

export interface DatabaseResult {
  rows: Array<Record<string, unknown>>;
  rowsAffected: number;
}

export interface DatabaseClient {
  execute(input: string | { sql: string; args?: unknown[] }): Promise<DatabaseResult>;
  batch(statements: string[], mode?: string): Promise<void>;
  close(): Promise<void>;
}

function toPostgresSql(sql: string): string {
  let parameter = 0;
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let out = "";

  for (const char of sql) {
    if (quote) {
      out += char;
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === quote) {
        if (quote === "'" && out.endsWith("''")) {
          continue;
        }
        quote = null;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      out += char;
    } else if (char === "?") {
      parameter += 1;
      out += `$${parameter}`;
    } else {
      out += char;
    }
  }
  return out;
}

class PostgresDatabase implements DatabaseClient {
  private pool: Pool;

  constructor(url: string) {
    this.pool = new Pool({ connectionString: url });
  }

  async execute(input: string | { sql: string; args?: unknown[] }): Promise<DatabaseResult> {
    const sql = typeof input === "string" ? input : input.sql;
    const args = typeof input === "string" ? [] : (input.args ?? []);
    const result = await this.pool.query(toPostgresSql(sql), args);
    return {
      rows: result.rows as Array<Record<string, unknown>>,
      rowsAffected: result.rowCount ?? 0,
    };
  }

  async batch(statements: string[]): Promise<void> {
    const client: PoolClient = await this.pool.connect();
    try {
      await client.query("BEGIN");
      for (const sql of statements) await client.query(sql);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

class LibsqlDatabase implements DatabaseClient {
  constructor(private client: LibsqlClient) {}

  async execute(input: string | { sql: string; args?: unknown[] }): Promise<DatabaseResult> {
    const result = typeof input === "string"
      ? await this.client.execute(input)
      : await this.client.execute(
          input.sql,
          input.args as Parameters<typeof this.client.execute>[1],
        );
    return {
      rows: result.rows as unknown as Array<Record<string, unknown>>,
      rowsAffected: result.rowsAffected,
    };
  }

  async batch(statements: string[], mode = "write"): Promise<void> {
    await this.client.batch(statements, mode as "write");
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}

export async function createDatabase(url: string): Promise<DatabaseClient> {
  if (/^postgres(?:ql)?:\/\//i.test(url)) {
    const database = new PostgresDatabase(url);
    await database.execute("SELECT 1");
    return database;
  }
  return new LibsqlDatabase(createClient({ url }));
}
