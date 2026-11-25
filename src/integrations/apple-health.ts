import { randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { publicBaseUrl } from "../config.js";
import { upsertEntries } from "../data.js";
import { db } from "../db/index.js";
import { connections } from "../db/schema.js";
import { log } from "../log.js";

/**
 * Apple Health has no server API, so the user's iPhone pushes data: the
 * "Health Auto Export" app's REST automation POSTs JSON to a private URL.
 * Each metric datapoint and workout becomes an entry (deduped, so the app
 * re-sending overlapping ranges is fine).
 */

const PROVIDER = "apple_health";
const MAX_POINTS = 20_000;

export async function connectAppleHealth(userId: string) {
  const token = randomBytes(24).toString("base64url");
  await db()
    .insert(connections)
    .values({ userId, provider: PROVIDER, secret: token })
    .onConflictDoUpdate({ target: [connections.userId, connections.provider], set: { secret: token } });
  return {
    upload_url: `${publicBaseUrl()}/ingest/apple-health/${token}`,
    steps: [
      "Install the 'Health Auto Export - JSON+CSV' app on your iPhone (automations may need its premium tier).",
      "Automations → new automation → type 'REST API'.",
      "Paste the URL, format JSON, aggregate by Day (minute-level data isn't needed).",
      "Pick the metrics you care about (e.g. steps, active energy, resting heart rate, HRV, sleep, weight) and turn on Workouts.",
      "Set it to sync every few hours, then tap 'Manual export' once to send recent history.",
    ],
    note: "This URL is private to the user; anyone with it can upload data to their account.",
  };
}

async function userForToken(token: string): Promise<string | undefined> {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) return undefined;
  const [c] = await db()
    .select({ userId: connections.userId })
    .from(connections)
    .where(and(eq(connections.provider, PROVIDER), eq(connections.secret, token)))
    .limit(1);
  return c?.userId;
}

/** "2026-11-24 00:00:00 -0500" (the app's format) or ISO → Date. */
export function parseHaeDate(s: unknown): Date | undefined {
  if (typeof s !== "string") return undefined;
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([+-])(\d{2})(\d{2})$/.exec(s.trim());
  const iso = m ? `${m[1]}T${m[2]}${m[3]}${m[4]}:${m[5]}` : s;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? undefined : new Date(ms);
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Pull metric points and workouts out of a Health Auto Export payload (tolerant of shape). */
export function parseHealthExport(body: unknown) {
  const data = isObj(body) && isObj(body.data) ? body.data : isObj(body) ? body : {};
  const metrics: Array<{ data: Obj; occurredAt: Date; externalId: string }> = [];
  const workouts: Array<{ data: Obj; occurredAt: Date; externalId: string }> = [];
  for (const metric of Array.isArray(data.metrics) ? data.metrics : []) {
    if (!isObj(metric) || typeof metric.name !== "string") continue;
    for (const point of Array.isArray(metric.data) ? metric.data : []) {
      if (!isObj(point)) continue;
      const when = parseHaeDate(point.date ?? point.startDate);
      if (!when) continue;
      const { date: _d, ...rest } = point;
      metrics.push({
        data: { metric: metric.name, units: metric.units ?? null, ...rest },
        occurredAt: when,
        externalId: `${metric.name}:${when.toISOString()}`,
      });
      if (metrics.length >= MAX_POINTS) break;
    }
  }
  for (const w of Array.isArray(data.workouts) ? data.workouts : []) {
    if (!isObj(w)) continue;
    const start = parseHaeDate(w.start);
    if (!start) continue;
    // Drop bulky per-second series; keep the summary.
    const summary = Object.fromEntries(
      Object.entries(w).filter(([, v]) => !(Array.isArray(v) && v.length > 20)),
    );
    workouts.push({
      data: summary,
      occurredAt: start,
      externalId: typeof w.id === "string" ? w.id : `${String(w.name)}:${start.toISOString()}`,
    });
  }
  return { metrics, workouts };
}

export async function ingestAppleHealth(token: string, body: unknown): Promise<{ ok: boolean; metrics?: number; workouts?: number }> {
  const userId = await userForToken(token);
  if (!userId) return { ok: false };
  const { metrics, workouts } = parseHealthExport(body);
  const m = await upsertEntries(
    userId,
    "health_metrics",
    "Apple Health metrics synced from the iPhone (one entry per metric per period).",
    metrics.map((r) => ({ ...r, source: PROVIDER })),
  );
  const w = await upsertEntries(
    userId,
    "workouts",
    "Workouts (Apple Health / Fitness and anything logged by hand).",
    workouts.map((r) => ({ ...r, source: PROVIDER })),
  );
  await db()
    .update(connections)
    .set({ lastSyncAt: new Date() })
    .where(and(eq(connections.userId, userId), eq(connections.provider, PROVIDER)));
  log.info("apple health ingest", { metrics: m, workouts: w });
  return { ok: true, metrics: m, workouts: w };
}
