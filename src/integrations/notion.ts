import { and, asc, eq, gt, gte, or, sql } from "drizzle-orm";
import { getConfig, publicBaseUrl } from "../config.js";
import { db } from "../db/index.js";
import { type Collection, collections, connections, type Entry, entries } from "../db/schema.js";
import { log } from "../log.js";
import { accessTokenFor, createState, saveConnection, type StoredTokens } from "./oauth.js";

/**
 * One-way mirror of a user's collections into their Notion: a "Personal
 * Agent" page with one database per collection and one row per entry.
 * Postgres stays the source of truth. A per-user cursor on entries.updated_at
 * drives incremental pushes; Notion ids live in the hidden `refs` columns.
 */

const PROVIDER = "notion";
const API = "https://api.notion.com/v1";
const VERSION = "2025-09-03";
// Notion allows ~3 requests/second per integration (overridable for tests).
const MIN_GAP_MS = Number(process.env.NOTION_MIN_GAP_MS ?? 380);
const BACKFILL_DAYS = 90;
const BATCH = 60;

export function notionConfigured(): boolean {
  const c = getConfig();
  return !!(c.NOTION_CLIENT_ID && c.NOTION_CLIENT_SECRET && c.TOKEN_ENCRYPTION_KEY);
}

const redirectUri = () => `${publicBaseUrl()}/oauth/notion/callback`;

export async function notionConnectLink(userId: string): Promise<string> {
  return `${publicBaseUrl()}/oauth/notion/start?state=${await createState(userId, PROVIDER)}`;
}

export function notionAuthorizeUrl(state: string): string {
  const q = new URLSearchParams({
    client_id: getConfig().NOTION_CLIENT_ID,
    response_type: "code",
    owner: "user",
    redirect_uri: redirectUri(),
    state,
  });
  return `${API}/oauth/authorize?${q}`;
}

async function tokenRequest(body: Record<string, string>): Promise<StoredTokens & { workspace_name?: string }> {
  const c = getConfig();
  const res = await fetch(`${API}/oauth/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${c.NOTION_CLIENT_ID}:${c.NOTION_CLIENT_SECRET}`).toString("base64")}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`notion token ${res.status}: ${text.slice(0, 300)}`);
  const j = JSON.parse(text) as { access_token: string; refresh_token?: string; expires_in?: number; workspace_name?: string };
  return {
    access_token: j.access_token,
    refresh_token: j.refresh_token,
    expires_at: j.expires_in ? Date.now() + j.expires_in * 1000 : undefined,
    workspace_name: j.workspace_name,
  };
}

const refresh = (t: StoredTokens) => tokenRequest({ grant_type: "refresh_token", refresh_token: t.refresh_token! });

// ---- rate-limited client ----

let last = 0;
let chain: Promise<unknown> = Promise.resolve();
function paced<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(async () => {
    const wait = last + MIN_GAP_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    last = Date.now();
    return fn();
  });
  chain = run.catch(() => undefined);
  return run;
}

export class NotionError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function notion<T>(userId: string, method: string, path: string, body?: unknown): Promise<T> {
  const call = async (token: string) =>
    paced(() =>
      fetch(`${API}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, "Notion-Version": VERSION, "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(60_000),
      }),
    );
  let res = await call(await accessTokenFor(userId, PROVIDER, refresh));
  if (res.status === 401) res = await call(await accessTokenFor(userId, PROVIDER, refresh, true));
  if (res.status === 429) {
    const after = Number(res.headers.get("retry-after") ?? "2");
    await new Promise((r) => setTimeout(r, Math.min(after, 30) * 1000));
    res = await call(await accessTokenFor(userId, PROVIDER, refresh));
  }
  const text = await res.text();
  if (!res.ok) throw new NotionError(res.status, `notion ${method} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : {}) as T;
}

// ---- connect ----

/** Callback: store tokens, then create (or find) the root page. */
export async function completeNotionConnect(userId: string, code: string): Promise<{ workspace?: string | undefined; url?: string | undefined }> {
  const t = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: redirectUri() });
  await saveConnection(userId, PROVIDER, t, { workspace_name: t.workspace_name ?? null });
  const root = await createRootPage(userId);
  await setConnData(userId, {
    root_page_id: root.id,
    root_url: root.url ?? null,
    workspace_name: t.workspace_name ?? null,
    cursor: null,
    cursor_id: 0,
  });
  return { workspace: t.workspace_name, url: root.url };
}

async function connData(userId: string): Promise<Record<string, unknown> | undefined> {
  const [c] = await db()
    .select({ data: connections.data })
    .from(connections)
    .where(and(eq(connections.userId, userId), eq(connections.provider, PROVIDER)))
    .limit(1);
  return c?.data;
}

async function setConnData(userId: string, patch: Record<string, unknown>) {
  const cur = (await connData(userId)) ?? {};
  await db()
    .update(connections)
    .set({ data: { ...cur, ...patch } })
    .where(and(eq(connections.userId, userId), eq(connections.provider, PROVIDER)));
}

const ROOT_TITLE = "Personal Agent";

/**
 * A top-level "Personal Agent" page in the workspace. If the workspace parent
 * isn't allowed, fall back to the first page the user shared during consent.
 */
async function createRootPage(userId: string): Promise<{ id: string; url?: string | undefined }> {
  const props = { title: { title: [{ text: { content: ROOT_TITLE } }] } };
  const intro = [
    {
      object: "block",
      type: "paragraph",
      paragraph: {
        rich_text: [
          {
            type: "text",
            text: { content: "Everything your agent tracks for you, one database per collection. Updated automatically; edits here aren't synced back yet." },
          },
        ],
      },
    },
  ];
  try {
    const p = await notion<{ id: string; url?: string }>(userId, "POST", "/pages", {
      parent: { type: "workspace", workspace: true },
      icon: { type: "emoji", emoji: "🤖" },
      properties: props,
      children: intro,
    });
    return { id: p.id, url: p.url };
  } catch (err) {
    log.info("notion workspace-level page not allowed; using a shared page", { err: String(err).slice(0, 200) });
  }
  const found = await notion<{ results: Array<{ id: string; object: string }> }>(userId, "POST", "/search", {
    filter: { property: "object", value: "page" },
    page_size: 10,
  });
  const parent = found.results[0]?.id;
  if (!parent) throw new Error("no Notion page was shared with the agent");
  const p = await notion<{ id: string; url?: string }>(userId, "POST", "/pages", {
    parent: { type: "page_id", page_id: parent },
    icon: { type: "emoji", emoji: "🤖" },
    properties: props,
    children: intro,
  });
  return { id: p.id, url: p.url };
}

// ---- mapping ----

type PropType = "number" | "checkbox" | "rich_text";
interface CollRefs {
  notion_database_id?: string;
  notion_url?: string;
  notion_data_source_id?: string;
  /** data key → Notion property type */
  notion_props?: Record<string, PropType>;
}

const FIXED = ["Name", "When", "Note", "Source", "Photos"];
const TITLE_KEYS = ["name", "title", "item", "meal", "exercise", "description", "metric", "sport", "food", "what"];

export function titleFor(collection: string, data: Record<string, unknown>): string {
  for (const k of TITLE_KEYS) {
    const v = data[k];
    if (typeof v === "string" && v.trim()) return v.trim().slice(0, 200);
  }
  const first = Object.entries(data).find(([, v]) => typeof v === "string" || typeof v === "number");
  return first ? `${first[0]}: ${String(first[1])}`.slice(0, 200) : collection;
}

/** Property name for a data key (avoids clashing with the fixed columns). */
export const propName = (key: string) => (FIXED.includes(key) || FIXED.map((f) => f.toLowerCase()).includes(key) ? `${key} (data)` : key);

export function typeOf(v: unknown): PropType {
  if (typeof v === "number") return "number";
  if (typeof v === "boolean") return "checkbox";
  return "rich_text";
}

function text(v: string) {
  return [{ type: "text", text: { content: v.slice(0, 2000) } }];
}

/** Notion property value for a data key, coerced to the column's existing type. */
export function propValue(type: PropType, v: unknown): Record<string, unknown> | undefined {
  if (type === "number") {
    const n = typeof v === "number" ? v : typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : undefined;
    return n === undefined ? undefined : { number: n };
  }
  if (type === "checkbox") return typeof v === "boolean" ? { checkbox: v } : undefined;
  if (v === null || v === undefined) return { rich_text: [] };
  return { rich_text: text(typeof v === "string" ? v : JSON.stringify(v)) };
}

function schemaFor(t: PropType) {
  return t === "number" ? { number: {} } : t === "checkbox" ? { checkbox: {} } : { rich_text: {} };
}

/** Make sure the collection has a Notion database with columns for every key in `sample`. */
async function ensureDatabase(userId: string, rootPageId: string, coll: Collection, sample: Entry[]): Promise<CollRefs> {
  const refs = (coll.refs ?? {}) as CollRefs;
  const props = { ...(refs.notion_props ?? {}) };
  const missing: Record<string, PropType> = {};
  for (const e of sample) {
    for (const [k, v] of Object.entries(e.data)) {
      if (!(k in props) && !(k in missing) && v !== null && v !== undefined) missing[k] = typeOf(v);
    }
  }
  let { notion_database_id: dbId, notion_data_source_id: dsId, notion_url: url } = refs;
  if (!dbId || !dsId) {
    const properties: Record<string, unknown> = {
      Name: { title: {} },
      When: { date: {} },
      Note: { rich_text: {} },
      Source: { select: {} },
      Photos: { files: {} },
    };
    for (const [k, t] of Object.entries(missing)) properties[propName(k)] = schemaFor(t);
    const title = coll.name.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
    const created = await notion<{ id: string; url?: string; data_sources?: Array<{ id: string }> }>(userId, "POST", "/databases", {
      parent: { type: "page_id", page_id: rootPageId },
      title: text(title),
      ...(coll.description ? { description: text(coll.description) } : {}),
      initial_data_source: { properties },
    });
    dbId = created.id;
    url = created.url;
    dsId =
      created.data_sources?.[0]?.id ??
      (await notion<{ data_sources: Array<{ id: string }> }>(userId, "GET", `/databases/${dbId}`)).data_sources[0]?.id;
    if (!dsId) throw new Error("notion database has no data source");
    Object.assign(props, missing);
  } else if (!url) {
    url = (await notion<{ url?: string }>(userId, "GET", `/databases/${dbId}`)).url;
  }
  if (refs.notion_data_source_id && Object.keys(missing).length) {
    await notion(userId, "PATCH", `/data_sources/${dsId}`, {
      properties: Object.fromEntries(Object.entries(missing).map(([k, t]) => [propName(k), schemaFor(t)])),
    });
    Object.assign(props, missing);
  }
  const next: CollRefs = { notion_database_id: dbId, notion_data_source_id: dsId, notion_url: url, notion_props: props };
  if (JSON.stringify(next) !== JSON.stringify(refs)) {
    await db()
      .update(collections)
      .set({ refs: { ...coll.refs, ...next } })
      .where(and(eq(collections.userId, userId), eq(collections.id, coll.id)));
    coll.refs = { ...coll.refs, ...next };
  }
  return next;
}

export function pageProperties(coll: Collection, e: Entry, props: Record<string, PropType>): Record<string, unknown> {
  const out: Record<string, unknown> = {
    Name: { title: text(titleFor(coll.name, e.data)) },
    When: { date: { start: e.occurredAt.toISOString() } },
    Note: { rich_text: e.note ? text(e.note) : [] },
    Source: { select: { name: e.source } },
    Photos: { files: e.media.slice(0, 10).map((url, i) => ({ name: `photo ${i + 1}`, type: "external", external: { url } })) },
  };
  for (const [k, t] of Object.entries(props)) {
    const v = propValue(t, e.data[k]);
    if (v) out[propName(k)] = v;
  }
  return out;
}

async function pushEntry(userId: string, coll: Collection, refs: CollRefs, e: Entry): Promise<void> {
  const properties = pageProperties(coll, e, refs.notion_props ?? {});
  const pageId = (e.refs as { notion_page_id?: string }).notion_page_id;
  if (pageId) {
    try {
      await notion(userId, "PATCH", `/pages/${pageId}`, { properties });
      return;
    } catch (err) {
      // Deleted in Notion: recreate it.
      if (!(err instanceof NotionError && (err.status === 404 || err.status === 400))) throw err;
    }
  }
  const page = await notion<{ id: string }>(userId, "POST", "/pages", {
    parent: { type: "data_source_id", data_source_id: refs.notion_data_source_id },
    properties,
  });
  await db()
    .update(entries)
    .set({ refs: { ...e.refs, notion_page_id: page.id } })
    .where(and(eq(entries.userId, userId), eq(entries.id, e.id)));
}

// ---- sync ----

const running = new Set<string>();
// JS Dates have millisecond precision; Postgres keeps microseconds. Compare at
// millisecond precision or the cursor never quite catches up (endless re-push).
const updatedMs = sql<Date>`date_trunc('milliseconds', ${entries.updatedAt})`;

/**
 * Push entries changed since the cursor (first run: the last 90 days).
 * Returns how many were pushed. Safe to call often; one run per user at a time.
 */
export async function syncNotion(userId: string): Promise<number> {
  if (running.has(userId)) return 0;
  running.add(userId);
  try {
    const data = await connData(userId);
    if (!data?.root_page_id) return 0;
    const root = String(data.root_page_id);
    if (!data.root_url) {
      const page = await notion<{ url?: string }>(userId, "GET", `/pages/${root}`);
      if (page.url) await setConnData(userId, { root_url: page.url });
    }
    // Cursor is (updated_at, id): batch upserts give many rows the same updated_at.
    let cursor = data.cursor ? new Date(String(data.cursor)) : undefined;
    let cursorId = Number(data.cursor_id ?? 0);
    let pushed = 0;
    for (;;) {
      const batch = await db()
        .select()
        .from(entries)
        .where(
          and(
            eq(entries.userId, userId),
            cursor
              ? or(gt(updatedMs, sql`${cursor.toISOString()}::timestamptz`), and(eq(updatedMs, sql`${cursor.toISOString()}::timestamptz`), gt(entries.id, cursorId)))
              : gte(entries.occurredAt, new Date(Date.now() - BACKFILL_DAYS * 86_400_000)),
          ),
        )
        .orderBy(asc(updatedMs), asc(entries.id))
        .limit(BATCH);
      if (!batch.length) break;
      const colls = await db().select().from(collections).where(eq(collections.userId, userId));
      const byId = new Map(colls.map((c) => [c.id, c]));
      for (const e of batch) {
        const coll = byId.get(e.collectionId);
        if (coll && !coll.archived) {
          const refs = await ensureDatabase(userId, root, coll, [e]);
          await pushEntry(userId, coll, refs, e);
          pushed++;
        }
        cursor = e.updatedAt;
        cursorId = e.id;
        await setConnData(userId, { cursor: cursor.toISOString(), cursor_id: cursorId });
      }
      if (batch.length < BATCH) break;
    }
    await db()
      .update(connections)
      .set({ lastSyncAt: new Date() })
      .where(and(eq(connections.userId, userId), eq(connections.provider, PROVIDER)));
    return pushed;
  } finally {
    running.delete(userId);
  }
}

/** Move a deleted entry's Notion row to the trash (best effort). */
export async function trashNotionPage(userId: string, pageId: string | undefined): Promise<void> {
  if (!pageId) return;
  try {
    await notion(userId, "PATCH", `/pages/${pageId}`, { in_trash: true });
  } catch (err) {
    log.info("notion trash failed", { err: String(err).slice(0, 200) });
  }
}

export async function notionUserIds(): Promise<string[]> {
  const rows = await db().select({ userId: connections.userId }).from(connections).where(eq(connections.provider, PROVIDER));
  return rows.map((r) => r.userId);
}

export async function disconnectNotion(userId: string): Promise<boolean> {
  const r = await db()
    .delete(connections)
    .where(and(eq(connections.userId, userId), eq(connections.provider, PROVIDER)))
    .returning({ id: connections.id });
  // Forget the Notion ids so a reconnect builds fresh databases.
  await db().update(collections).set({ refs: {} }).where(eq(collections.userId, userId));
  await db().update(entries).set({ refs: {} }).where(eq(entries.userId, userId));
  return r.length > 0;
}
