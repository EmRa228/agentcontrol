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
    try {
      const rows = sql.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='tasks'").toArray();
      if (rows.length > 0) return;
    } catch { /* fresh database */ }
    for (const statement of INBOX_SCHEMA) {
      sql.exec(statement);
    }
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
