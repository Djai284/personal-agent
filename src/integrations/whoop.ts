import { createHmac, timingSafeEqual } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { getConfig, publicBaseUrl } from "../config.js";
import { decryptJson, encryptJson } from "../crypto.js";
import { upsertEntries } from "../data.js";
import { db } from "../db/index.js";
import { connections } from "../db/schema.js";
import { log } from "../log.js";
import { createState } from "./oauth.js";

/**
 * Whoop (API v2): OAuth with refresh-token rotation, a pull sync into
 * collections, signed webhooks that trigger a re-sync, and an hourly poll as
 * a backstop. Tokens are encrypted in connections.secret.
 */

const PROVIDER = "whoop";
const AUTH_URL = "https://api.prod.whoop.com/oauth/oauth2/auth";
const TOKEN_URL = "https://api.prod.whoop.com/oauth/oauth2/token";
const API = "https://api.prod.whoop.com/developer";
export const WHOOP_SCOPES = "offline read:profile read:body_measurement read:cycles read:recovery read:sleep read:workout";

interface Tokens {
  access_token: string;
  refresh_token: string;
  /** epoch ms */
  expires_at: number;
}

export function whoopConfigured(): boolean {
  const cfg = getConfig();
  return !!(cfg.WHOOP_CLIENT_ID && cfg.WHOOP_CLIENT_SECRET && cfg.TOKEN_ENCRYPTION_KEY);
}

export const redirectUri = () => `${publicBaseUrl()}/oauth/whoop/callback`;

/** The link we text the user: our /start route, which redirects to Whoop. */
export async function whoopConnectLink(userId: string): Promise<string> {
  const state = await createState(userId, PROVIDER);
  return `${publicBaseUrl()}/oauth/whoop/start?state=${state}`;
}

export function whoopAuthorizeUrl(state: string): string {
  const cfg = getConfig();
  const q = new URLSearchParams({
    response_type: "code",
    client_id: cfg.WHOOP_CLIENT_ID,
    redirect_uri: redirectUri(),
    scope: WHOOP_SCOPES,
    state,
  });
  return `${AUTH_URL}?${q}`;
}

async function tokenRequest(params: Record<string, string>): Promise<Tokens> {
  const cfg = getConfig();
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...params, client_id: cfg.WHOOP_CLIENT_ID, client_secret: cfg.WHOOP_CLIENT_SECRET }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`whoop token ${res.status}: ${text.slice(0, 300)}`);
  const j = JSON.parse(text) as { access_token: string; refresh_token?: string; expires_in: number };
  if (!j.refresh_token) throw new Error("whoop returned no refresh token (is the offline scope granted?)");
  return { access_token: j.access_token, refresh_token: j.refresh_token, expires_at: Date.now() + j.expires_in * 1000 };
}

async function api<T>(token: string, path: string): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 429) throw new Error("whoop rate limited");
  if (!res.ok) throw new Error(`whoop GET ${path} -> ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return (await res.json()) as T;
}

/** Callback: exchange the code, store encrypted tokens, remember the Whoop user id. */
export async function completeWhoopConnect(userId: string, code: string): Promise<void> {
  const tokens = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: redirectUri() });
  const profile = await api<{ user_id: number; first_name?: string }>(tokens.access_token, "/v2/user/profile/basic");
  await db()
    .insert(connections)
    .values({ userId, provider: PROVIDER, secret: encryptJson(tokens), data: { whoop_user_id: profile.user_id } })
    .onConflictDoUpdate({
      target: [connections.userId, connections.provider],
      set: { secret: encryptJson(tokens), data: { whoop_user_id: profile.user_id }, lastSyncAt: null },
    });
}

/**
 * A valid access token, refreshing if it expires within 5 minutes. The row is
 * locked during refresh: Whoop rotates refresh tokens, so two concurrent
 * refreshes would leave one of them holding a dead token.
 */
async function accessToken(userId: string): Promise<string> {
  return db().transaction(async (tx) => {
    const [c] = await tx
      .select()
      .from(connections)
      .where(and(eq(connections.userId, userId), eq(connections.provider, PROVIDER)))
      .for("update");
    if (!c) throw new Error("whoop not connected");
    const t = decryptJson<Tokens>(c.secret);
    if (t.expires_at - Date.now() > 5 * 60_000) return t.access_token;
    const fresh = await tokenRequest({ grant_type: "refresh_token", refresh_token: t.refresh_token, scope: "offline" });
    await tx.update(connections).set({ secret: encryptJson(fresh) }).where(eq(connections.id, c.id));
    return fresh.access_token;
  });
}

async function collect<T>(token: string, path: string, start: Date, maxPages = 40): Promise<T[]> {
  const out: T[] = [];
  let next: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const q = new URLSearchParams({ limit: "25", start: start.toISOString(), ...(next ? { nextToken: next } : {}) });
    const r = await api<{ records: T[]; next_token?: string | null }>(token, `${path}?${q}`);
    out.push(...r.records);
    if (!r.next_token) break;
    next = r.next_token;
  }
  return out;
}

type Rec = Record<string, unknown>;
const ms2h = (v: unknown) => (typeof v === "number" ? Math.round((v / 3_600_000) * 100) / 100 : undefined);
const num = (v: unknown) => (typeof v === "number" ? Math.round(v * 100) / 100 : undefined);
const obj = (v: unknown): Rec => (typeof v === "object" && v !== null ? (v as Rec) : {});
const clean = (r: Rec) => Object.fromEntries(Object.entries(r).filter(([, v]) => v !== undefined && v !== null));
const date = (v: unknown) => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? new Date(v) : undefined);

/** Flatten Whoop records into readable entry data (hours, %, bpm), keeping ids for reference. */
export function mapRecovery(r: Rec) {
  const s = obj(r.score);
  return clean({
    recovery_score: num(s.recovery_score),
    resting_heart_rate: num(s.resting_heart_rate),
    hrv_ms: num(s.hrv_rmssd_milli),
    spo2_pct: num(s.spo2_percentage),
    skin_temp_c: num(s.skin_temp_celsius),
    calibrating: s.user_calibrating,
    score_state: r.score_state,
    cycle_id: r.cycle_id,
    sleep_id: r.sleep_id,
  });
}

export function mapSleep(r: Rec) {
  const s = obj(r.score);
  const st = obj(s.stage_summary);
  const need = obj(s.sleep_needed);
  const asleep = ["total_light_sleep_time_milli", "total_slow_wave_sleep_time_milli", "total_rem_sleep_time_milli"]
    .map((k) => st[k])
    .reduce<number>((a, v) => a + (typeof v === "number" ? v : 0), 0);
  const needed = ["baseline_milli", "need_from_sleep_debt_milli", "need_from_recent_strain_milli", "need_from_recent_nap_milli"]
    .map((k) => need[k])
    .reduce<number>((a, v) => a + (typeof v === "number" ? v : 0), 0);
  return clean({
    nap: r.nap,
    start: r.start,
    end: r.end,
    asleep_hours: asleep ? ms2h(asleep) : undefined,
    in_bed_hours: ms2h(st.total_in_bed_time_milli),
    awake_hours: ms2h(st.total_awake_time_milli),
    light_hours: ms2h(st.total_light_sleep_time_milli),
    deep_hours: ms2h(st.total_slow_wave_sleep_time_milli),
    rem_hours: ms2h(st.total_rem_sleep_time_milli),
    sleep_needed_hours: needed ? ms2h(needed) : undefined,
    performance_pct: num(s.sleep_performance_percentage),
    efficiency_pct: num(s.sleep_efficiency_percentage),
    consistency_pct: num(s.sleep_consistency_percentage),
    respiratory_rate: num(s.respiratory_rate),
    disturbances: st.disturbance_count,
    sleep_cycles: st.sleep_cycle_count,
    score_state: r.score_state,
    id: r.id,
  });
}

export function mapWorkout(r: Rec) {
  const s = obj(r.score);
  const z = obj(s.zone_durations);
  return clean({
    sport: r.sport_name ?? r.sport_id,
    start: r.start,
    end: r.end,
    duration_min:
      typeof r.start === "string" && typeof r.end === "string"
        ? Math.round((Date.parse(r.end) - Date.parse(r.start)) / 60_000)
        : undefined,
    strain: num(s.strain),
    avg_heart_rate: s.average_heart_rate,
    max_heart_rate: s.max_heart_rate,
    calories: typeof s.kilojoule === "number" ? Math.round(s.kilojoule / 4.184) : undefined,
    distance_m: num(s.distance_meter),
    zone_minutes: Object.keys(z).length
      ? Object.fromEntries(Object.entries(z).map(([k, v]) => [k.replace(/_milli$/, ""), typeof v === "number" ? Math.round(v / 60_000) : v]))
      : undefined,
    score_state: r.score_state,
    id: r.id,
  });
}

export function mapCycle(r: Rec) {
  const s = obj(r.score);
  return clean({
    start: r.start,
    end: r.end,
    strain: num(s.strain),
    calories: typeof s.kilojoule === "number" ? Math.round(s.kilojoule / 4.184) : undefined,
    avg_heart_rate: s.average_heart_rate,
    max_heart_rate: s.max_heart_rate,
    steps: r.step_count,
    score_state: r.score_state,
    id: r.id,
  });
}

/** Pull everything since `since` into the user's whoop_* collections. */
export async function syncWhoop(userId: string, since: Date): Promise<Record<string, number>> {
  const token = await accessToken(userId);
  const [recoveries, sleeps, workouts, cycles] = await Promise.all([
    collect<Rec>(token, "/v2/recovery", since),
    collect<Rec>(token, "/v2/activity/sleep", since),
    collect<Rec>(token, "/v2/activity/workout", since),
    collect<Rec>(token, "/v2/cycle", since),
  ]);
  const src = PROVIDER;
  const counts = {
    recovery: await upsertEntries(
      userId,
      "whoop_recovery",
      "Daily Whoop recovery: recovery score %, resting heart rate, HRV (ms), SpO2, skin temp. Dated when it was scored (morning).",
      recoveries.flatMap((r) => {
        const when = date(r.created_at) ?? date(r.updated_at);
        return when ? [{ data: mapRecovery(r), occurredAt: when, source: src, externalId: `recovery:${String(r.cycle_id ?? r.sleep_id)}` }] : [];
      }),
    ),
    sleep: await upsertEntries(
      userId,
      "whoop_sleep",
      "Whoop sleeps and naps: hours asleep/in bed by stage, sleep needed, performance/efficiency/consistency %. Dated at wake-up time.",
      sleeps.flatMap((r) => {
        const when = date(r.end) ?? date(r.start);
        return when ? [{ data: mapSleep(r), occurredAt: when, source: src, externalId: `sleep:${String(r.id)}` }] : [];
      }),
    ),
    workouts: await upsertEntries(
      userId,
      "whoop_workouts",
      "Workouts recorded by Whoop: sport, duration, strain, heart rate, calories, HR zone minutes.",
      workouts.flatMap((r) => {
        const when = date(r.start);
        return when ? [{ data: mapWorkout(r), occurredAt: when, source: src, externalId: `workout:${String(r.id)}` }] : [];
      }),
    ),
    cycles: await upsertEntries(
      userId,
      "whoop_cycles",
      "Whoop physiological days: day strain, calories burned, heart rate, steps. Dated at the cycle start.",
      cycles.flatMap((r) => {
        const when = date(r.start);
        return when ? [{ data: mapCycle(r), occurredAt: when, source: src, externalId: `cycle:${String(r.id)}` }] : [];
      }),
    ),
  };
  await db()
    .update(connections)
    .set({ lastSyncAt: new Date() })
    .where(and(eq(connections.userId, userId), eq(connections.provider, PROVIDER)));
  return counts;
}

/** Revoke at Whoop (best effort) and forget the tokens. */
export async function disconnectWhoop(userId: string): Promise<boolean> {
  try {
    const token = await accessToken(userId);
    await fetch(`${API}/v2/user/access`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    log.warn("whoop revoke failed (removing locally anyway)", { err: String(err).slice(0, 200) });
  }
  const r = await db()
    .delete(connections)
    .where(and(eq(connections.userId, userId), eq(connections.provider, PROVIDER)))
    .returning({ id: connections.id });
  return r.length > 0;
}

/** base64(HMAC-SHA256(timestamp + rawBody, client secret)), per Whoop's docs. */
export function verifyWhoopSignature(rawBody: string, signature: string | undefined, timestamp: string | undefined, secret: string): boolean {
  if (!signature || !timestamp || !secret) return false;
  const ts = Number(timestamp);
  // Timestamp is ms since epoch; reject stale deliveries (replays).
  if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > 10 * 60_000) return false;
  const expected = createHmac("sha256", secret).update(timestamp + rawBody).digest("base64");
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Our user for a Whoop user id (from a webhook). */
export async function userForWhoopId(whoopUserId: number | string): Promise<string | undefined> {
  const [c] = await db()
    .select({ userId: connections.userId })
    .from(connections)
    .where(and(eq(connections.provider, PROVIDER), sql`${connections.data}->>'whoop_user_id' = ${String(whoopUserId)}`))
    .limit(1);
  return c?.userId;
}

export async function whoopUserIds(): Promise<string[]> {
  const rows = await db().select({ userId: connections.userId }).from(connections).where(eq(connections.provider, PROVIDER));
  return rows.map((r) => r.userId);
}
