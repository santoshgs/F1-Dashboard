import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { invalidateOpenf1Token, openf1Token } from "./openf1-auth";

export const OPENF1_BASE = "https://api.openf1.org/v1";
const CACHE_DIR = resolve(process.cwd(), "data/openf1");

const PER_SECOND = 3;
const PER_MINUTE = Number(process.env.OPENF1_PER_MINUTE ?? 28);
const sent: number[] = [];
let nextSlot = 0;
let queue = Promise.resolve();
function takeSlot() {
  const turn = queue.then(async () => {
    for (;;) {
      const now = Date.now();
      while (sent.length && now - sent[0] > 60000) sent.shift();
      const lastSecond = sent.filter((t) => now - t < 1000).length;
      let wait = Math.max(0, nextSlot - now);
      if (sent.length >= PER_MINUTE) wait = Math.max(wait, sent[0] + 60000 - now + 50);
      if (lastSecond >= PER_SECOND) wait = Math.max(wait, sent[sent.length - PER_SECOND] + 1000 - now + 50);
      if (!wait) break;
      await new Promise((r) => setTimeout(r, wait));
    }
    sent.push(Date.now());
  });
  queue = turn.catch(() => {});
  return turn;
}

export type Params = Record<string, string | number | undefined>;

export function openf1Url(endpoint: string, params: Params = {}) {
  const query = Object.entries(params)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => {
      const m = /^(.*?)(>=|<=|>|<)$/.exec(k);
      return m
        ? `${encodeURIComponent(m[1])}${m[2]}${encodeURIComponent(String(v))}`
        : `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`;
    })
    .join("&");
  return `${OPENF1_BASE}/${endpoint}${query ? `?${query}` : ""}`;
}

function cacheKey(url: string) {
  const endpoint = new URL(url).pathname.split("/").pop() ?? "misc";
  const hash = createHash("sha1").update(url).digest("hex").slice(0, 16);
  return { endpoint, hash };
}

function cachePath(url: string) {
  const { endpoint, hash } = cacheKey(url);
  return resolve(CACHE_DIR, endpoint, `${hash}.json`);
}

type CacheEntry = { url: string; fetchedAt: number; final: boolean; data: unknown[] };
type Fetcher = { fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> };

async function readCache(path: string, url: string): Promise<CacheEntry | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as CacheEntry;
  } catch {}
  try {
    const { getCloudflareContext } = await import("@opennextjs/cloudflare");
    const { env } = getCloudflareContext();
    const cfEnv = env as { ASSETS?: Fetcher; F1_CACHE_SERVICE?: Fetcher };
    if (cfEnv.ASSETS) {
      const { endpoint, hash } = cacheKey(url);
      const res = await cfEnv.ASSETS.fetch(new URL(`/data/openf1/${endpoint}/${hash}.json`, "https://assets.local"));
      if (res.ok) return (await res.json()) as CacheEntry;
    }
    if (cfEnv.F1_CACHE_SERVICE) {
      const res = await cfEnv.F1_CACHE_SERVICE.fetch(`https://cache.local/cache?url=${encodeURIComponent(url)}`);
      if (res.ok) return (await res.json()) as CacheEntry;
    }
    return null;
  } catch {
    return null;
  }
}

const inflight = new Map<string, Promise<unknown[]>>();
const memory = new Map<string, CacheEntry>();

export interface FetchOptions {
  final?: boolean;
  ttl?: number;
  signal?: AbortSignal;
  offline?: boolean;
}

export class OpenF1Error extends Error {}
export class OpenF1LiveSessionError extends OpenF1Error {}

export async function openf1<T = Record<string, unknown>>(
  endpoint: string,
  params: Params = {},
  options: FetchOptions = {},
): Promise<T[]> {
  const url = openf1Url(endpoint, params);
  const path = cachePath(url);
  const ttlMs = (options.ttl ?? 600) * 1000;
  const cached = memory.get(url) ?? (await readCache(path, url));
  if (cached) memory.set(url, cached);
  const fresh =
    cached && (cached.final || options.offline || Date.now() - cached.fetchedAt < ttlMs);
  if (fresh && cached) return cached.data as T[];
  if (options.offline) throw new OpenF1Error(`Not in the local snapshot: ${url}`);

  const refresh = (background = false) => {
    const pending = inflight.get(url);
    if (pending) return pending as Promise<T[]>;
    const request = (async () => {
      try {
        const data = await fetchWithRetry(url, background ? undefined : options.signal);
        const entry: CacheEntry = { url, fetchedAt: Date.now(), final: !!options.final, data };
        memory.set(url, entry);
        try {
          const { getCloudflareContext } = await import("@opennextjs/cloudflare");
          const { env, ctx } = getCloudflareContext();
          const cacheSvc = (env as { F1_CACHE_SERVICE?: Fetcher }).F1_CACHE_SERVICE;
          if (cacheSvc) {
            ctx.waitUntil(
              cacheSvc.fetch("https://cache.local/cache", {
                method: "PUT",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(entry),
              }).catch(() => {}),
            );
          }
        } catch {}
        try {
          await mkdir(dirname(path), { recursive: true });
          const tmp = `${path}.${process.pid}.tmp`;
          await writeFile(tmp, JSON.stringify(entry));
          await rename(tmp, path);
        } catch {}
        return data;
      } catch (error) {
        if (cached) return cached.data;
        throw error;
      } finally {
        inflight.delete(url);
      }
    })();
    inflight.set(url, request);
    return request as Promise<T[]>;
  };

  if (cached) {
    try {
      const { getCloudflareContext } = await import("@opennextjs/cloudflare");
      getCloudflareContext().ctx.waitUntil(refresh(true).catch(() => {}));
    } catch {
      void refresh(true).catch(() => {});
    }
    return cached.data as T[];
  }

  return refresh(false);
}

async function fetchWithRetry(url: string, signal?: AbortSignal): Promise<unknown[]> {
  let backoff = 4000;
  let renewedToken = false;
  for (let attempt = 0; ; attempt++) {
    let token: string | null;
    try {
      token = await openf1Token();
    } catch (error) {
      throw new OpenF1Error(String(error instanceof Error ? error.message : error));
    }
    await takeSlot();
    signal?.throwIfAborted();
    let response: Response;
    try {
      response = await fetch(url, {
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(45000)]) : AbortSignal.timeout(45000),
        headers: { accept: "application/json", ...(token && { authorization: `Bearer ${token}` }) },
      });
    } catch (error) {
      if (attempt >= 2 || signal?.aborted) throw new OpenF1Error(`OpenF1 unreachable: ${String(error)}`);
      await new Promise((r) => setTimeout(r, backoff));
      backoff *= 2;
      continue;
    }
    if (response.status === 404) return [];
    if (response.status === 401 && token && !renewedToken) {
      invalidateOpenf1Token(token);
      renewedToken = true;
      continue;
    }
    if (response.status === 401 && /live f1 session/i.test(await response.text()))
      throw new OpenF1LiveSessionError("OpenF1 is unavailable at the moment");
    if (response.status === 429 || response.status >= 500) {
      if (attempt >= 4) throw new OpenF1Error(`OpenF1 HTTP ${response.status}. Try again shortly.`);
      const retryAfter = Number(response.headers.get("retry-after"));
      const pause = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : backoff;
      nextSlot = Math.max(nextSlot, Date.now() + pause);
      backoff *= 2;
      continue;
    }
    if (!response.ok) throw new OpenF1Error(`OpenF1 HTTP ${response.status} for ${url}`);
    const body = (await response.json()) as unknown;
    if (!Array.isArray(body)) return [];
    return body;
  }
}
