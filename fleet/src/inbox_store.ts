// Durable Object SQLite store behind a small D1-compatible remote facade.
// This keeps the Inbox deployable without a separate D1 database while still
// allowing an explicit D1 binding (INBOX_DB) when the account provides one.
import type { Env } from "./index";
import { INBOX_SCHEMA } from "./inbox_schema";

export interface InboxStatement {
  sql: string;
  params: unknown[];
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

export class InboxStore {
  private ctx: DurableObjectState;
  private env: Env;

  constructor(ctx: DurableObjectState, env: Env) {
    this.ctx = ctx;
    this.env = env;
    this.initialize();
  }

  private initialize(): void {
    const sql = this.ctx.storage.sql;
    let exists = false;
    try {
      const rows = sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='tasks'").toArray();
      exists = rows.length > 0;
    } catch { /* fresh database */ }
    if (!exists) {
      for (const statement of INBOX_SCHEMA) {
        sql.exec(statement);
      }
    }
    this.ensureLocalColumns(sql);
  }

  private ensureLocalColumns(sql: any): void {
    const columns = (table: string) => {
      try { return new Set((sql.exec(`PRAGMA table_info(${table})`).toArray() as any[]).map((r) => String(r.name))); }
      catch { return new Set<string>(); }
    };
    const ensure = (table: string, column: string, ddl: string) => {
      const cols = columns(table);
      if (cols.size && !cols.has(column)) sql.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
    };
    for (const table of ['tasks','task_runs','task_changes','deliveries','devices','device_sessions','refresh_tokens','presence','subscriptions','action_tokens']) {
      ensure(table, 'owner_user_id', "owner_user_id TEXT NOT NULL DEFAULT ''");
    }
    ensure('events', 'owner_user_id', "owner_user_id TEXT NOT NULL DEFAULT ''");
    const prefCols = columns('preferences');
    if (prefCols.size && !prefCols.has('owner_user_id')) {
      sql.exec('ALTER TABLE preferences RENAME TO preferences_old');
      sql.exec("CREATE TABLE preferences (owner_user_id TEXT NOT NULL DEFAULT '', scope TEXT NOT NULL, scope_id TEXT NOT NULL DEFAULT '', channel TEXT NOT NULL DEFAULT 'global', settings_json TEXT NOT NULL DEFAULT '{}', revision INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL, PRIMARY KEY(owner_user_id, scope, scope_id, channel))");
      sql.exec("INSERT OR IGNORE INTO preferences(owner_user_id,scope,scope_id,channel,settings_json,revision,updated_at) SELECT '',scope,scope_id,channel,settings_json,revision,updated_at FROM preferences_old");
      sql.exec('DROP TABLE preferences_old');
    }
    try {
      sql.exec("CREATE TABLE IF NOT EXISTS unassigned_events (id INTEGER PRIMARY KEY AUTOINCREMENT,source_id TEXT NOT NULL,generation INTEGER NOT NULL,seq INTEGER NOT NULL,event_id TEXT NOT NULL,session_id TEXT NOT NULL DEFAULT '',kind TEXT NOT NULL DEFAULT '',reason TEXT NOT NULL DEFAULT '',safe_json TEXT NOT NULL DEFAULT '{}',received_at INTEGER NOT NULL,resolved_at INTEGER,UNIQUE(source_id,generation,seq))");
      sql.exec("INSERT OR IGNORE INTO meta(key,value) VALUES('schema_version','2')");
    } catch { /* older DO stores may have no meta yet */ }
  }

  private execOne(statement: InboxStatement): { rows: Record<string, any>[]; changes: number } {
    const sql = this.ctx.storage.sql;
    const cursor = sql.exec(String(statement.sql), ...(statement.params || []));
    const rows = (cursor.toArray() as Record<string, any>[]) || [];
    let changes = 0;
    try {
      const changed = sql.exec("SELECT changes() AS c").toArray() as Record<string, any>[];
      changes = Number(changed[0]?.c || 0);
    } catch { /* SELECT statements have no changes */ }
    return { rows, changes };
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/rpc" || request.method !== "POST") return jsonResponse({ error: "not found" }, 404);
    let body: any;
    try { body = await request.json(); } catch { return jsonResponse({ error: "invalid request" }, 400); }
    try {
      if (body.kind === "one") {
        const result = this.execOne(body.statement);
        return jsonResponse({ result });
      }
      if (body.kind === "batch") {
        const statements = Array.isArray(body.statements) ? body.statements : [];
        const execute = () => statements.map((stmt: InboxStatement) => {
          const { rows, changes } = this.execOne(stmt);
          return { results: rows, meta: { changes } };
        });
        const storage = this.ctx.storage as any;
        const results = typeof storage.transactionSync === "function"
          ? storage.transactionSync(execute)
          : execute();
        return jsonResponse({ result: results });
      }
      return jsonResponse({ error: "unknown rpc" }, 400);
    } catch (error) {
      return jsonResponse({ error: String(error instanceof Error ? error.message : error) }, 500);
    }
  }
}

class RemoteStatement {
  constructor(public db: RemoteD1, public sql: string, public params: unknown[] = []) {}
  bind(...params: unknown[]): RemoteStatement {
    return new RemoteStatement(this.db, this.sql, params);
  }
  async first<T = unknown>(): Promise<T | null> {
    const rows = await this.db.callOne({ sql: this.sql, params: this.params });
    return (rows[0] as T) ?? null;
  }
  async all<T = unknown>(): Promise<{ results: T[] }> {
    const rows = await this.db.callOne({ sql: this.sql, params: this.params });
    return { results: rows as T[] };
  }
  async run(): Promise<{ results: unknown[]; meta: { changes: number } }> {
    const result = await this.db.callOneResult({ sql: this.sql, params: this.params });
    return { results: result.rows, meta: { changes: result.changes } };
  }
}

export class RemoteD1 {
  private stub: DurableObjectStub;
  constructor(private namespace: DurableObjectNamespace) {
    this.stub = namespace.get(namespace.idFromName("inbox-db-v1"));
  }
  private async rpc(body: unknown): Promise<any> {
    const res = await this.stub.fetch("https://inbox-db.internal/rpc", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({})) as any;
    if (!res.ok) throw new Error(data.error || `Inbox storage HTTP ${res.status}`);
    return data.result;
  }
  async callOne(statement: InboxStatement): Promise<Record<string, any>[]> {
    const result = await this.rpc({ kind: "one", statement });
    return result.rows || [];
  }
  async callOneResult(statement: InboxStatement): Promise<{ rows: Record<string, any>[]; changes: number }> {
    return this.rpc({ kind: "one", statement });
  }
  prepare(sql: string): RemoteStatement {
    return new RemoteStatement(this, sql);
  }
  async batch(statements: RemoteStatement[]): Promise<any[]> {
    return this.rpc({
      kind: "batch",
      statements: statements.map((stmt) => ({ sql: stmt.sql, params: stmt.params || [] })),
    });
  }
}

export function databaseFor(env: Env): D1Database | null {
  if (env.INBOX_DB) return env.INBOX_DB;
  if (env.INBOX_STORE) return new RemoteD1(env.INBOX_STORE) as unknown as D1Database;
  return null;
}


/** Idempotent upgrade for existing D1 or RemoteD1 Inbox stores. */
export async function ensureInboxSchema(db: D1Database): Promise<void> {
  const columns = async (table: string): Promise<Set<string>> => {
    try {
      const { results } = await db.prepare(`PRAGMA table_info(${table})`).all<any>();
      return new Set((results || []).map((r: any) => String(r.name)));
    } catch { return new Set(); }
  };
  for (const table of ['tasks','task_runs','task_changes','deliveries','devices','device_sessions','refresh_tokens','presence','subscriptions','action_tokens','events']) {
    const cols = await columns(table);
    if (!cols.size || cols.has('owner_user_id')) continue;
    try { await db.prepare(`ALTER TABLE ${table} ADD COLUMN owner_user_id TEXT NOT NULL DEFAULT ''`).run(); } catch { /* raced or unsupported */ }
  }
  const prefCols = await columns('preferences');
  if (prefCols.size && !prefCols.has('owner_user_id')) {
    try {
      await db.batch([
        db.prepare('ALTER TABLE preferences RENAME TO preferences_old'),
        db.prepare("CREATE TABLE preferences (owner_user_id TEXT NOT NULL DEFAULT '', scope TEXT NOT NULL, scope_id TEXT NOT NULL DEFAULT '', channel TEXT NOT NULL DEFAULT 'global', settings_json TEXT NOT NULL DEFAULT '{}', revision INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL, PRIMARY KEY(owner_user_id, scope, scope_id, channel))"),
        db.prepare("INSERT OR IGNORE INTO preferences(owner_user_id,scope,scope_id,channel,settings_json,revision,updated_at) SELECT '',scope,scope_id,channel,settings_json,revision,updated_at FROM preferences_old"),
        db.prepare('DROP TABLE preferences_old'),
      ]);
    } catch { /* leave readable old table if a concurrent upgrade owns it */ }
  }
  try {
    await db.prepare("CREATE TABLE IF NOT EXISTS unassigned_events (id INTEGER PRIMARY KEY AUTOINCREMENT,source_id TEXT NOT NULL,generation INTEGER NOT NULL,seq INTEGER NOT NULL,event_id TEXT NOT NULL,session_id TEXT NOT NULL DEFAULT '',kind TEXT NOT NULL DEFAULT '',reason TEXT NOT NULL DEFAULT '',safe_json TEXT NOT NULL DEFAULT '{}',received_at INTEGER NOT NULL,resolved_at INTEGER,UNIQUE(source_id,generation,seq))").run();
    await db.prepare("INSERT OR IGNORE INTO meta(key,value) VALUES('schema_version','2')").run();
  } catch { /* legacy tests may provide a minimal schema */ }
}
