import { DurableObject } from "cloudflare:workers";

interface Env {
  F1_CACHE: DurableObjectNamespace<F1CacheDO>;
}

export class F1CacheDO extends DurableObject {
  sql = this.ctx.storage.sql;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS cache (
        url TEXT PRIMARY KEY,
        fetched_at INTEGER NOT NULL,
        final INTEGER NOT NULL,
        data TEXT NOT NULL
      )
    `);
  }

  async fetch(request: Request): Promise<Response> {
    const reqUrl = new URL(request.url);
    if (request.method === "GET" && reqUrl.pathname === "/cache") {
      const target = reqUrl.searchParams.get("url");
      if (!target) return new Response("Missing url", { status: 400 });
      const row = this.sql
        .exec<{ url: string; fetched_at: number; final: number; data: string }>(
          "SELECT url, fetched_at, final, data FROM cache WHERE url = ?",
          target,
        )
        .toArray()[0];
      if (!row) return new Response("Not found", { status: 404 });
      return Response.json({
        url: row.url,
        fetchedAt: row.fetched_at,
        final: Boolean(row.final),
        data: JSON.parse(row.data),
      });
    }

    if (request.method === "PUT" && reqUrl.pathname === "/cache") {
      const entry = (await request.json()) as {
        url: string;
        fetchedAt: number;
        final: boolean;
        data: unknown[];
      };
      this.sql.exec(
        `INSERT INTO cache (url, fetched_at, final, data)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(url) DO UPDATE SET
           fetched_at = excluded.fetched_at,
           final = excluded.final,
           data = excluded.data`,
        entry.url,
        entry.fetchedAt,
        entry.final ? 1 : 0,
        JSON.stringify(entry.data),
      );
      return Response.json({ ok: true });
    }

    return new Response("Not found", { status: 404 });
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const stub = env.F1_CACHE.get(env.F1_CACHE.idFromName("global"));
    return stub.fetch(request);
  },
};
