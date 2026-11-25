import { beforeAll, describe, expect, it } from "vitest";
import { runTool } from "../src/agent/tools.js";
import { listCollections, listConnections, queryEntries } from "../src/data.js";
import { initDb } from "../src/db/index.js";
import { connectAppleHealth, ingestAppleHealth, parseHaeDate } from "../src/integrations/apple-health.js";
import { createUser, getUser, listSchedules } from "../src/users.js";

beforeAll(async () => {
  await initDb("", { memory: true });
});

async function onboarded(phone: string, tz = "America/New_York") {
  const u = await createUser(phone, false);
  await runTool("update_profile", { timezone: tz }, { user: u });
  return (await getUser(u.id))!;
}

describe("collections & entries", () => {
  it("logs free-form entries and totals them per local day", async () => {
    const u = await onboarded("+15551000001");
    // Two meals on Nov 24 local (one late at night: 23:30 EST = 04:30Z next day) and one on Nov 25.
    for (const [when, cal, p] of [
      ["2026-11-24 12:00", 600, 40],
      ["2026-11-24 23:30", 400, 30],
      ["2026-11-25 08:00", 300, 25],
    ] as const) {
      const r = await runTool("log_entry", { collection: "meals", data: { items: ["x"], calories: cal, protein_g: p }, occurred_at: when }, { user: u });
      expect(r.ok).toBe(true);
    }
    // A non-numeric value is ignored by totals rather than breaking them.
    await runTool("log_entry", { collection: "meals", data: { calories: "lots" }, occurred_at: "2026-11-25 09:00" }, { user: u });

    const byDay = await runTool("summarize_entries", { collection: "meals", fields: ["calories", "protein_g"], group_by: "day" }, { user: u });
    expect(byDay).toMatchObject({
      ok: true,
      rows: [
        { period: "2026-11-24", count: 2, totals: { calories: 1000, protein_g: 70 } },
        { period: "2026-11-25", count: 2, totals: { calories: 300, protein_g: 25 } },
      ],
    });
    const today = await runTool(
      "summarize_entries",
      { collection: "meals", fields: ["protein_g"], since: "2026-11-25", until: "2026-11-26" },
      { user: u },
    );
    expect(today).toMatchObject({ rows: [{ count: 2, totals: { protein_g: 25 } }] });
  });

  it("finds by text search and merges updates", async () => {
    const u = await onboarded("+15551000002");
    const r = (await runTool("log_entry", { collection: "inventory", data: { item: "HDMI cable", location: "desk drawer" } }, { user: u })) as unknown as { id: number };
    const found = await runTool("find_entries", { search: "hdmi" }, { user: u });
    expect(found).toMatchObject({ ok: true, count: 1 });
    await runTool("update_entry", { id: r.id, data: { location: "TV cabinet", length_ft: 6 } }, { user: u });
    const [e] = await queryEntries(u.id, { collection: "inventory" });
    expect(e!.data).toEqual({ item: "HDMI cable", location: "TV cabinet", length_ft: 6 });
  });

  it("attaches this turn's photos only when asked", async () => {
    const u = await onboarded("+15551000003");
    await runTool("log_entry", { collection: "meals", data: { a: 1 }, attach_photos: true }, { user: u, photos: ["https://x/media/abc"] });
    await runTool("log_entry", { collection: "meals", data: { a: 2 } }, { user: u, photos: ["https://x/media/def"] });
    const rows = await queryEntries(u.id, { collection: "meals", oldestFirst: true });
    expect(rows.map((r) => r.media)).toEqual([["https://x/media/abc"], []]);
  });

  it("one user can't read, change or total another user's entries", async () => {
    const a = await onboarded("+15551000004");
    const b = await onboarded("+15551000005");
    const r = (await runTool("log_entry", { collection: "finances", data: { amount_usd: 50 } }, { user: a })) as unknown as { id: number };
    expect(await runTool("find_entries", {}, { user: b })).toMatchObject({ count: 0 });
    expect(await runTool("summarize_entries", { collection: "finances", fields: ["amount_usd"] }, { user: b })).toMatchObject({ rows: [] });
    expect((await runTool("update_entry", { id: r.id, data: { amount_usd: 1 } }, { user: b })).ok).toBe(false);
    expect((await runTool("delete_entry", { id: r.id }, { user: b })).ok).toBe(false);
    expect((await queryEntries(a.id, {}))[0]!.data).toEqual({ amount_usd: 50 });
  });

  it("scheduled runs can only use read-only tools", async () => {
    const u = await onboarded("+15551000006");
    expect((await runTool("log_entry", { collection: "x", data: {} }, { user: u }, true)).ok).toBe(false);
    expect((await runTool("find_entries", {}, { user: u }, true)).ok).toBe(true);
  });
});

describe("delete all my data", () => {
  it("requires confirmation, then removes the user and everything they own", async () => {
    const u = await onboarded("+15551000008");
    await runTool("log_entry", { collection: "meals", data: { calories: 1 } }, { user: u, photos: [] });
    await runTool("add_instruction", { text: "be brief" }, { user: u });
    await connectAppleHealth(u.id);
    const other = await onboarded("+15551000009");
    await runTool("log_entry", { collection: "meals", data: { calories: 2 } }, { user: other });

    expect((await runTool("delete_all_my_data", { confirmed: false }, { user: u })).ok).toBe(false);
    expect(await getUser(u.id)).toBeTruthy();

    expect((await runTool("delete_all_my_data", { confirmed: true }, { user: u })).ok).toBe(true);
    expect(await getUser(u.id)).toBeUndefined();
    expect(await queryEntries(u.id, {})).toEqual([]);
    expect(await listCollections(u.id)).toEqual([]);
    expect(await listSchedules(u.id)).toEqual([]);
    expect(await listConnections(u.id)).toEqual([]);
    // Other users are untouched.
    expect(await queryEntries(other.id, {})).toHaveLength(1);
  });
});

describe("apple health", () => {
  it("parses the app's date format", () => {
    expect(parseHaeDate("2026-11-24 00:00:00 -0500")?.toISOString()).toBe("2026-11-24T05:00:00.000Z");
  });

  it("ingests metrics and workouts idempotently, only with a valid token", async () => {
    const u = await onboarded("+15551000007");
    const { upload_url } = await connectAppleHealth(u.id);
    const token = upload_url.split("/").pop()!;
    const payload = {
      data: {
        metrics: [
          { name: "step_count", units: "count", data: [{ date: "2026-11-24 00:00:00 -0500", qty: 9000 }] },
          { name: "resting_heart_rate", units: "count/min", data: [{ date: "2026-11-24 00:00:00 -0500", qty: 52 }] },
        ],
        workouts: [{ id: "w1", name: "Traditional Strength Training", start: "2026-11-24 18:00:00 -0500", duration: 3600 }],
      },
    };
    expect(await ingestAppleHealth(token, payload)).toEqual({ ok: true, metrics: 2, workouts: 1 });
    // Re-sent with a corrected value: updates in place, no duplicates.
    payload.data.metrics[0]!.data[0]!.qty = 9500;
    await ingestAppleHealth(token, payload);
    const steps = await queryEntries(u.id, { collection: "health_metrics", search: "step_count" });
    expect(steps).toHaveLength(1);
    expect(steps[0]!.data).toMatchObject({ metric: "step_count", qty: 9500 });
    expect(await queryEntries(u.id, { collection: "workouts" })).toHaveLength(1);
    expect((await ingestAppleHealth("not-a-real-token-xxxxxxxxxxxx", payload)).ok).toBe(false);
  });
});
