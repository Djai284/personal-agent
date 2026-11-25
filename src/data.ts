import { and, asc, desc, eq, gte, ilike, lt, or, sql } from "drizzle-orm";
import { db } from "./db/index.js";
import { type Collection, collections, connections, type Entry, entries } from "./db/schema.js";

/**
 * Collections & entries: the loose, user-shaped data layer. Every function
 * takes userId and filters on it.
 */

export const NAME_RE = /^[a-z][a-z0-9_]{0,47}$/;

export async function listCollections(userId: string, includeArchived = false): Promise<Collection[]> {
  return db()
    .select()
    .from(collections)
    .where(includeArchived ? eq(collections.userId, userId) : and(eq(collections.userId, userId), eq(collections.archived, false)))
    .orderBy(asc(collections.name));
}

export async function findCollection(userId: string, name: string): Promise<Collection | undefined> {
  const [c] = await db()
    .select()
    .from(collections)
    .where(and(eq(collections.userId, userId), eq(collections.name, name)))
    .limit(1);
  return c;
}

export interface CollectionPatch {
  description?: string | undefined;
  /** Merged into the existing hints; a null value removes a field hint. */
  fields?: Record<string, string | null> | undefined;
  /** Merged into the existing settings; a null value removes a key. */
  settings?: Record<string, unknown> | undefined;
  archived?: boolean | undefined;
}

function merge<T>(base: Record<string, T>, patch: Record<string, T | null> | undefined): Record<string, T> {
  const out = { ...base };
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (v === null) delete out[k];
    else out[k] = v as T;
  }
  return out;
}

/** Create the collection, or merge changes into it. */
export async function upsertCollection(userId: string, name: string, patch: CollectionPatch): Promise<Collection> {
  const cur = await findCollection(userId, name);
  if (!cur) {
    const [c] = await db()
      .insert(collections)
      .values({
        userId,
        name,
        description: patch.description ?? "",
        fields: merge<string>({}, patch.fields),
        settings: merge<unknown>({}, patch.settings),
        archived: patch.archived ?? false,
      })
      .onConflictDoNothing()
      .returning();
    // Lost a race with a concurrent create: fall through to update.
    if (c) return c;
    return upsertCollection(userId, name, patch);
  }
  const [c] = await db()
    .update(collections)
    .set({
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      fields: merge<string>(cur.fields, patch.fields),
      settings: merge<unknown>(cur.settings, patch.settings),
      ...(patch.archived !== undefined ? { archived: patch.archived } : {}),
    })
    .where(and(eq(collections.userId, userId), eq(collections.id, cur.id)))
    .returning();
  return c!;
}

export interface NewEntry {
  data: Record<string, unknown>;
  note?: string | undefined;
  occurredAt?: Date | undefined;
  media?: string[] | undefined;
  source?: string | undefined;
  externalId?: string | undefined;
}

/**
 * Add an entry; the collection is created if it doesn't exist yet. With an
 * externalId (integrations), a repeat sync updates the same row.
 */
export async function addEntry(userId: string, collectionName: string, e: NewEntry, description?: string): Promise<Entry> {
  const coll = (await findCollection(userId, collectionName)) ?? (await upsertCollection(userId, collectionName, { description }));
  const values = {
    userId,
    collectionId: coll.id,
    data: e.data,
    note: e.note ?? "",
    occurredAt: e.occurredAt ?? new Date(),
    media: e.media ?? [],
    source: e.source ?? "chat",
    externalId: e.externalId ?? null,
  };
  if (e.externalId) {
    const [r] = await db()
      .insert(entries)
      .values(values)
      .onConflictDoUpdate({
        target: [entries.userId, entries.source, entries.externalId],
        set: { data: values.data, note: values.note, occurredAt: values.occurredAt, updatedAt: new Date() },
      })
      .returning();
    return r!;
  }
  const [r] = await db().insert(entries).values(values).returning();
  return r!;
}

export interface EntryPatch {
  /** Shallow-merged into data; a null value removes the key. */
  data?: Record<string, unknown> | undefined;
  note?: string | undefined;
  occurredAt?: Date | undefined;
  addMedia?: string[] | undefined;
}

export async function updateEntry(userId: string, id: number, patch: EntryPatch): Promise<Entry | undefined> {
  const [cur] = await db().select().from(entries).where(and(eq(entries.userId, userId), eq(entries.id, id))).limit(1);
  if (!cur) return undefined;
  const [r] = await db()
    .update(entries)
    .set({
      data: merge<unknown>(cur.data, patch.data),
      ...(patch.note !== undefined ? { note: patch.note } : {}),
      ...(patch.occurredAt ? { occurredAt: patch.occurredAt } : {}),
      ...(patch.addMedia?.length ? { media: [...cur.media, ...patch.addMedia] } : {}),
      updatedAt: new Date(),
    })
    .where(and(eq(entries.userId, userId), eq(entries.id, id)))
    .returning();
  return r;
}

/** Deletes the entry; returns its integration refs (so mirrors can be cleaned up), or undefined if not found. */
export async function deleteEntry(userId: string, id: number): Promise<Record<string, unknown> | undefined> {
  const r = await db()
    .delete(entries)
    .where(and(eq(entries.userId, userId), eq(entries.id, id)))
    .returning({ refs: entries.refs });
  return r[0]?.refs;
}

export interface EntryQuery {
  collection?: string | undefined;
  since?: Date | undefined;
  until?: Date | undefined;
  /** Case-insensitive text match over the note and the JSON data. */
  search?: string | undefined;
  limit?: number | undefined;
  oldestFirst?: boolean | undefined;
}

export async function queryEntries(userId: string, q: EntryQuery): Promise<Array<Entry & { collection: string }>> {
  const conds = [eq(entries.userId, userId), eq(collections.userId, userId)];
  if (q.collection) conds.push(eq(collections.name, q.collection));
  if (q.since) conds.push(gte(entries.occurredAt, q.since));
  if (q.until) conds.push(lt(entries.occurredAt, q.until));
  if (q.search) {
    const pat = `%${q.search.replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
    conds.push(or(ilike(entries.note, pat), ilike(sql`${entries.data}::text`, pat))!);
  }
  const rows = await db()
    .select({ e: entries, collection: collections.name })
    .from(entries)
    .innerJoin(collections, eq(collections.id, entries.collectionId))
    .where(and(...conds))
    .orderBy(q.oldestFirst ? asc(entries.occurredAt) : desc(entries.occurredAt))
    .limit(Math.min(Math.max(q.limit ?? 50, 1), 200));
  return rows.map((r) => ({ ...r.e, collection: r.collection }));
}

export interface SummaryQuery {
  collection: string;
  since?: Date | undefined;
  until?: Date | undefined;
  /** Numeric keys in data to total, e.g. ["calories", "protein_g"]. */
  fields: string[];
  groupBy: "day" | "week" | "month" | "none";
  timezone: string;
}

/** Totals of numeric data fields, optionally per local day/week/month. */
export async function summarize(userId: string, q: SummaryQuery) {
  const fields = q.fields.filter((f) => NAME_RE.test(f)).slice(0, 10);
  const sums = fields.map(
    (f) =>
      sql`coalesce(sum(case when (${entries.data}->>${f}) ~ '^-?[0-9]+(\\.[0-9]+)?$' then (${entries.data}->>${f})::numeric end), 0)::float8`,
  );
  const local = sql`(${entries.occurredAt} at time zone ${q.timezone})`;
  const bucket =
    q.groupBy === "none" ? sql`'all'` : sql`to_char(date_trunc(${q.groupBy}, ${local}), 'YYYY-MM-DD')`;
  const conds = [eq(entries.userId, userId), eq(collections.userId, userId), eq(collections.name, q.collection)];
  if (q.since) conds.push(gte(entries.occurredAt, q.since));
  if (q.until) conds.push(lt(entries.occurredAt, q.until));
  const selectSums = sums.length ? sql.join(sums.map((s, i) => sql`${s} as ${sql.identifier(`f${i}`)}`), sql`, `) : sql`0 as f`;
  const result = await db().execute(sql`
    select ${bucket} as bucket, count(*)::int as count, ${selectSums}
    from ${entries} join ${collections} on ${collections.id} = ${entries.collectionId}
    where ${and(...conds)}
    group by 1 order by 1`);
  const rows = (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    period: r.bucket as string,
    count: Number(r.count),
    totals: Object.fromEntries(fields.map((f, i) => [f, Math.round(Number(r[`f${i}`]) * 100) / 100])),
  }));
}

/** Bulk upsert for integrations (deduped on source + externalId). */
export async function upsertEntries(
  userId: string,
  collectionName: string,
  description: string,
  rows: Array<{ data: Record<string, unknown>; occurredAt: Date; source: string; externalId: string }>,
): Promise<number> {
  if (!rows.length) return 0;
  const coll = (await findCollection(userId, collectionName)) ?? (await upsertCollection(userId, collectionName, { description }));
  let n = 0;
  for (let i = 0; i < rows.length; i += 500) {
    const chunk = rows.slice(i, i + 500).map((r) => ({ ...r, userId, collectionId: coll.id }));
    const res = await db()
      .insert(entries)
      .values(chunk)
      .onConflictDoUpdate({
        target: [entries.userId, entries.source, entries.externalId],
        set: { data: sql`excluded.data`, occurredAt: sql`excluded.occurred_at`, updatedAt: new Date() },
      })
      .returning({ id: entries.id });
    n += res.length;
  }
  return n;
}

export async function listConnections(userId: string) {
  return db()
    .select({ provider: connections.provider, lastSyncAt: connections.lastSyncAt, data: connections.data })
    .from(connections)
    .where(eq(connections.userId, userId));
}
