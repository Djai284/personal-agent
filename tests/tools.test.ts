import { beforeAll, describe, expect, it } from "vitest";
import { runTool } from "../src/agent/tools.js";
import { initDb } from "../src/db/index.js";
import { createUser, getSettings, getUser, listInstructions, listSchedules } from "../src/users.js";

beforeAll(async () => {
  await initDb("", { memory: true });
});

describe("tools", () => {
  it("first timezone onboards the user with default 07:00/19:00 text briefs", async () => {
    const u = await createUser("+15550000001", true);
    const r = await runTool("update_profile", { name: "Ann", timezone: "America/New_York" }, { user: u });
    expect(r).toMatchObject({ ok: true, defaults_created: true });
    const s = await listSchedules(u.id);
    expect(s.map((x) => [x.kind, x.localTime, x.channel])).toEqual([
      ["morning_brief", "07:00", "text"],
      ["night_report", "19:00", "text"],
    ]);
    expect((await getUser(u.id))?.onboardedAt).toBeTruthy();
  });

  it("rejects bad input instead of saving it", async () => {
    const u = await createUser("+15550000002", false);
    expect((await runTool("update_profile", { timezone: "EST-ish" }, { user: u })).ok).toBe(false);
    expect((await runTool("create_schedule", { kind: "reminder", label: "x", local_time: "07:00" }, { user: u })).ok).toBe(false); // no timezone yet
  });

  it("one user can't touch another user's rows", async () => {
    const a = await createUser("+15550000003", false);
    const b = await createUser("+15550000004", false);
    await runTool("update_profile", { timezone: "America/New_York" }, { user: a });
    await runTool("update_profile", { timezone: "America/Chicago" }, { user: b });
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
    const before = (await listSchedules(u.id))[0]!.nextRunAt!;
    await runTool("update_profile", { timezone: "America/Los_Angeles" }, { user: (await getUser(u.id))! });
    const after = (await listSchedules(u.id))[0]!;
    expect(after.localTime).toBe("07:00");
    expect(after.nextRunAt!.getTime()).not.toBe(before.getTime());
  });
});
