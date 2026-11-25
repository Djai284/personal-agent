import { createHmac } from "node:crypto";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { runTool } from "../src/agent/tools.js";
import { decryptJson, encryptJson } from "../src/crypto.js";
import { listConnections, queryEntries } from "../src/data.js";
import { db, initDb } from "../src/db/index.js";
import { connections } from "../src/db/schema.js";
import { consumeState, createState } from "../src/integrations/oauth.js";
import { completeWhoopConnect, mapSleep, syncWhoop, userForWhoopId, verifyWhoopSignature } from "../src/integrations/whoop.js";
import { createUser, getUser } from "../src/users.js";

beforeAll(async () => {
  await initDb("", { memory: true });
});
afterEach(() => vi.unstubAllGlobals());

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** A fake Whoop: token endpoint + v2 collections (one page each). */
function fakeWhoop(opts: { tokenCalls: string[] }) {
  return vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/oauth2/token")) {
      const body = new URLSearchParams(String(init?.body));
      opts.tokenCalls.push(body.get("grant_type")!);
      return json({ access_token: `at-${opts.tokenCalls.length}`, refresh_token: `rt-${opts.tokenCalls.length}`, expires_in: 3600 });
    }
    if (url.includes("/v2/user/profile/basic")) return json({ user_id: 4242, first_name: "J" });
    if (url.includes("/v2/recovery"))
      return json({ records: [{ cycle_id: 1, sleep_id: "s1", created_at: "2026-11-25T11:00:00Z", score_state: "SCORED", score: { recovery_score: 71, resting_heart_rate: 52, hrv_rmssd_milli: 61.234 } }], next_token: null });
    if (url.includes("/v2/activity/sleep"))
      return json({ records: [{ id: "s1", start: "2026-11-25T03:30:00Z", end: "2026-11-25T11:00:00Z", nap: false, score_state: "SCORED", score: { sleep_performance_percentage: 88, stage_summary: { total_in_bed_time_milli: 27_000_000, total_light_sleep_time_milli: 12_600_000, total_slow_wave_sleep_time_milli: 5_400_000, total_rem_sleep_time_milli: 5_400_000, total_awake_time_milli: 3_600_000 } } }] });
    if (url.includes("/v2/activity/workout")) return json({ records: [{ id: "w1", sport_name: "weightlifting", start: "2026-11-24T22:00:00Z", end: "2026-11-24T23:00:00Z", score: { strain: 9.5, kilojoule: 1255.2 } }] });
    if (url.includes("/v2/cycle")) return json({ records: [{ id: 99, start: "2026-11-25T03:30:00Z", score: { strain: 12.1, kilojoule: 10460 } }] });
    return json({ error: "unexpected " + url }, 404);
  });
}

describe("whoop", () => {
  it("encrypts tokens at rest", () => {
    const blob = encryptJson({ refresh_token: "SUPER-SECRET-TOKEN" });
    expect(blob).not.toContain("SUPER-SECRET");
    expect(decryptJson(blob)).toEqual({ refresh_token: "SUPER-SECRET-TOKEN" });
    expect(() => decryptJson(blob.slice(0, -2) + "xx")).toThrow();
  });

  it("verifies webhook signatures (timestamp + body, base64 HMAC)", () => {
    const ts = String(Date.now());
    const body = '{"user_id":4242,"type":"sleep.updated"}';
    const sig = createHmac("sha256", "whoop-secret").update(ts + body).digest("base64");
    expect(verifyWhoopSignature(body, sig, ts, "whoop-secret")).toBe(true);
    expect(verifyWhoopSignature(body + " ", sig, ts, "whoop-secret")).toBe(false);
    const old = String(Date.now() - 3_600_000);
    expect(verifyWhoopSignature(body, createHmac("sha256", "whoop-secret").update(old + body).digest("base64"), old, "whoop-secret")).toBe(false);
  });

  it("oauth state is 8 chars and single-use", async () => {
    const u = await createUser("+15552000001", false);
    const s = await createState(u.id, "whoop");
    expect(s).toMatch(/^[A-Za-z0-9]{8}$/);
    expect(await consumeState(s, "whoop")).toBe(u.id);
    expect(await consumeState(s, "whoop")).toBeUndefined();
  });

  it("maps sleep into readable hours", () => {
    const m = mapSleep({ score: { stage_summary: { total_light_sleep_time_milli: 3_600_000, total_rem_sleep_time_milli: 1_800_000 } } });
    expect(m).toMatchObject({ asleep_hours: 1.5, light_hours: 1, rem_hours: 0.5 });
  });

  it("connects, syncs idempotently into collections, and refreshes expired tokens", async () => {
    const tokenCalls: string[] = [];
    vi.stubGlobal("fetch", fakeWhoop({ tokenCalls }));
    const u = await createUser("+15552000002", false);
    await runTool("update_profile", { timezone: "America/New_York" }, { user: u });

    await completeWhoopConnect(u.id, "the-code");
    expect(tokenCalls).toEqual(["authorization_code"]);
    expect(await userForWhoopId(4242)).toBe(u.id);
    const [conn] = await db().select().from(connections);
    expect(conn!.secret).not.toContain("rt-1"); // encrypted

    const counts = await syncWhoop(u.id, new Date("2026-11-20T00:00:00Z"));
    expect(counts).toEqual({ recovery: 1, sleep: 1, workouts: 1, cycles: 1 });
    await syncWhoop(u.id, new Date("2026-11-20T00:00:00Z")); // again: no duplicates
    const sleep = await queryEntries(u.id, { collection: "whoop_sleep" });
    expect(sleep).toHaveLength(1);
    expect(sleep[0]!.data).toMatchObject({ asleep_hours: 6.5, in_bed_hours: 7.5, performance_pct: 88 });
    expect((await queryEntries(u.id, { collection: "whoop_workouts" }))[0]!.data).toMatchObject({ calories: 300, duration_min: 60 });
    expect(tokenCalls).toEqual(["authorization_code"]); // token still fresh

    // Expire the token: the next sync refreshes once and stores the rotated refresh token.
    const t = decryptJson<{ access_token: string; refresh_token: string; expires_at: number }>(conn!.secret);
    await db().update(connections).set({ secret: encryptJson({ ...t, expires_at: Date.now() - 1000 }) });
    await syncWhoop(u.id, new Date("2026-11-20T00:00:00Z"));
    expect(tokenCalls).toEqual(["authorization_code", "refresh_token"]);
    const [after] = await db().select().from(connections);
    expect(decryptJson<{ refresh_token: string }>(after!.secret).refresh_token).toBe("rt-2");

    expect((await listConnections(u.id)).map((c) => c.provider)).toEqual(["whoop"]);
    expect((await getUser(u.id))).toBeTruthy();
  });
});
