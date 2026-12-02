import { beforeAll, describe, expect, it } from "vitest";
import { runTool } from "../src/agent/tools.js";
import { initDb } from "../src/db/index.js";
import { claimDue } from "../src/schedule/scheduler.js";
import { createUser, getSettings, getUser, listInstructions, listSchedules } from "../src/users.js";

beforeAll(async () => {
  await initDb("", { memory: true });
});

describe("tools", () => {
  it("first timezone onboards the user without creating any schedules", async () => {
    const u = await createUser("+15550000001", true);
    const r = await runTool("update_profile", { name: "Ann", timezone: "America/New_York" }, { user: u });
    expect(r).toMatchObject({ ok: true });
    expect(await listSchedules(u.id)).toEqual([]);
    expect((await getUser(u.id))?.onboardedAt).toBeTruthy();
  });

  it("rejects bad input instead of saving it", async () => {
    const u = await createUser("+15550000002", false);
    expect((await runTool("update_profile", { timezone: "EST-ish" }, { user: u })).ok).toBe(false);
    expect((await runTool("create_schedule", { kind: "reminder", label: "x", local_time: "07:00" }, { user: u })).ok).toBe(false); // no timezone yet
    await runTool("update_profile", { timezone: "America/New_York" }, { user: u });
    expect((await runTool("create_schedule", { kind: "Not A Tag!", label: "x", local_time: "07:00" }, { user: u })).ok).toBe(false);
  });

  it("one user can't touch another user's rows", async () => {
    const a = await createUser("+15550000003", false);
    const b = await createUser("+15550000004", false);
    await runTool("update_profile", { timezone: "America/New_York" }, { user: a });
    await runTool("update_profile", { timezone: "America/Chicago" }, { user: b });
    await runTool("create_schedule", { kind: "brief", label: "Morning", local_time: "07:00" }, { user: a });
    const [aSched] = await listSchedules(a.id);
    const ins = await runTool("add_instruction", { text: "keep it short" }, { user: a });
    await runTool("set_setting", { key: "protein_target_g", value: 160 }, { user: a });

    // b tries a's ids
    expect((await runTool("update_schedule", { id: aSched!.id, local_time: "05:00" }, { user: b })).ok).toBe(false);
    expect((await runTool("delete_schedule", { id: aSched!.id }, { user: b })).ok).toBe(false);
    expect((await runTool("remove_instruction", { id: (ins as unknown as { id: number }).id }, { user: b })).ok).toBe(false);

    expect((await listSchedules(a.id))[0]!.localTime).toBe("07:00");
    expect(await listInstructions(a.id)).toHaveLength(1);
    expect(await getSettings(b.id)).toEqual({});
  });

  it("changing timezone keeps local times", async () => {
    const u = await createUser("+15550000005", false);
    await runTool("update_profile", { timezone: "America/New_York" }, { user: u });
    await runTool("create_schedule", { kind: "brief", label: "Morning", local_time: "07:00" }, { user: u });
    const before = (await listSchedules(u.id))[0]!.nextRunAt!;
    await runTool("update_profile", { timezone: "America/Los_Angeles" }, { user: (await getUser(u.id))! });
    const after = (await listSchedules(u.id))[0]!;
    expect(after.localTime).toBe("07:00");
    expect(after.nextRunAt!.getTime()).not.toBe(before.getTime());
  });

  it("one-off schedules run once and remove themselves", async () => {
    const u = await createUser("+15550000006", false);
    await runTool("update_profile", { timezone: "America/New_York" }, { user: u });
    const user = (await getUser(u.id))!;

    // needs exactly one of local_time / once_at
    expect((await runTool("create_schedule", { kind: "reminder", label: "x" }, { user })).ok).toBe(false);
    expect(
      (await runTool("create_schedule", { kind: "reminder", label: "x", local_time: "07:00", once_at: "now" }, { user })).ok,
    ).toBe(false);
    // past times are rejected
    expect((await runTool("create_schedule", { kind: "reminder", label: "x", once_at: "2020-01-01 09:00" }, { user })).ok).toBe(false);

    const later = await runTool(
      "create_schedule",
      { kind: "reminder", label: "Permit docs", once_at: "2099-01-01 19:00" },
      { user },
    );
    expect(later).toMatchObject({ ok: true, one_off: true });
    const call = await runTool("create_schedule", { kind: "test_call", label: "Test call", once_at: "now", channel: "call" }, { user });
    expect(call).toMatchObject({ ok: true, one_off: true });

    const claimed = await claimDue(new Date(Date.now() + 1000));
    expect(claimed.map((c) => c.schedule.label)).toContain("Test call");
    const left = await listSchedules(u.id);
    expect(left.map((s) => [s.label, s.runOn])).toEqual([["Permit docs", "2099-01-01"]]);
  });

  it("recurring schedules advance instead of being removed when claimed", async () => {
    const u = await createUser("+15550000007", false);
    await runTool("update_profile", { timezone: "America/New_York" }, { user: u });
    await runTool("create_schedule", { kind: "brief", label: "Daily", local_time: "07:00" }, { user: (await getUser(u.id))! });
    const [s] = await listSchedules(u.id);
    await claimDue(new Date(s!.nextRunAt!.getTime() + 1000));
    const [after] = await listSchedules(u.id);
    expect(after!.nextRunAt!.getTime()).toBeGreaterThan(s!.nextRunAt!.getTime());
  });
});

describe("beta access", () => {
  it("normalizes phone numbers", async () => {
    const { normalizePhone } = await import("../src/users.js");
    expect(normalizePhone("(860) 977-1234")).toBe("+18609771234");
    expect(normalizePhone("+44 20 7946 0958")).toBe("+442079460958");
    expect(normalizePhone("hello")).toBeUndefined();
  });

  it("only admins can invite, and invites/waitlist are tracked", async () => {
    const { isInvited, joinWaitlist } = await import("../src/users.js");
    const admin = await createUser("+15550000100", true);
    const nobody = await createUser("+15550000101", false);
    expect((await runTool("invite_user", { phone: "555-000-0199" }, { user: nobody })).ok).toBe(false);

    expect(await joinWaitlist("+15550000199", "hi")).toBe(true);
    expect(await joinWaitlist("+15550000199", "hello again")).toBe(false); // answered once only

    expect(await runTool("invite_user", { phone: "555-000-0199" }, { user: admin })).toMatchObject({ ok: true, phone: "+15550000199" });
    expect(await isInvited("+15550000199")).toBe(true);
    const list = await runTool("list_invites", {}, { user: admin });
    expect(list).toMatchObject({ ok: true, waitlist: [] }); // inviting clears the waitlist entry
    expect((await runTool("revoke_invite", { phone: "+15550000199" }, { user: admin })).ok).toBe(true);
    expect(await isInvited("+15550000199")).toBe(false);
  });
});
