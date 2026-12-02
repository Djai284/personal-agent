import { describe, expect, it } from "vitest";
import { isValidLocalDate, isValidLocalTime, isValidTimezone, nextRun, nextScheduleRun } from "../src/schedule/time.js";

const NY = "America/New_York";
const EVERY = [0, 1, 2, 3, 4, 5, 6];

describe("nextRun", () => {
  it("is later today when the time hasn't passed", () => {
    // 2026-11-25 06:00 EST = 11:00Z
    expect(nextRun("07:00", EVERY, NY, new Date("2026-11-25T11:00:00Z"))?.toISOString()).toBe("2026-11-25T12:00:00.000Z");
  });
  it("rolls to tomorrow once the time has passed (strictly after)", () => {
    expect(nextRun("07:00", EVERY, NY, new Date("2026-11-25T12:00:00Z"))?.toISOString()).toBe("2026-11-26T12:00:00.000Z");
  });
  it("honours days of week", () => {
    // Wed 2026-11-25; weekdays-only 07:00 after Fri's run -> Mon
    expect(nextRun("07:00", [1, 2, 3, 4, 5], NY, new Date("2026-11-27T13:00:00Z"))?.toISOString()).toBe("2026-11-30T12:00:00.000Z");
  });
  it("keeps local time across DST (EDT -> EST)", () => {
    // 2026-10-31 is EDT (UTC-4); 2026-11-01 DST ends -> EST (UTC-5)
    expect(nextRun("07:00", EVERY, NY, new Date("2026-10-31T12:00:00Z"))?.toISOString()).toBe("2026-11-01T12:00:00.000Z");
    expect(nextRun("19:00", EVERY, NY, new Date("2026-10-31T12:00:00Z"))?.toISOString()).toBe("2026-10-31T23:00:00.000Z");
  });
  it("works for other zones", () => {
    expect(nextRun("07:00", EVERY, "Asia/Kolkata", new Date("2026-11-25T00:00:00Z"))?.toISOString()).toBe("2026-11-25T01:30:00.000Z");
  });
  it("returns undefined with no days", () => {
    expect(nextRun("07:00", [], NY, new Date())).toBeUndefined();
  });
});

describe("validation", () => {
  it("timezones", () => {
    expect(isValidTimezone("America/New_York")).toBe(true);
    expect(isValidTimezone("Mars/Olympus")).toBe(false);
  });
  it("local times", () => {
    expect(isValidLocalTime("07:00")).toBe(true);
    expect(isValidLocalTime("7:00")).toBe(false);
    expect(isValidLocalTime("24:00")).toBe(false);
  });
});

describe("one-off schedules", () => {
  const at = new Date("2026-12-02T16:00:00Z"); // 11:00 EST
  it("runs once at its local date and time, then never again", () => {
    const s = { localTime: "19:00", days: [], runOn: "2026-12-02" };
    expect(nextScheduleRun(s, NY, at)?.toISOString()).toBe("2026-12-03T00:00:00.000Z");
    expect(nextScheduleRun(s, NY, new Date("2026-12-03T00:00:00Z"))).toBeUndefined();
  });

  it("validates calendar dates", () => {
    expect(isValidLocalDate("2026-12-02")).toBe(true);
    expect(isValidLocalDate("2026-02-30")).toBe(false);
    expect(isValidLocalDate("2026-12-2")).toBe(false);
  });
});

describe("scheduled-run skip marker", async () => {
  const { isSkip } = await import("../src/agent/run.js");
  it("recognizes SKIP with stray punctuation, nothing else", () => {
    expect(isSkip("SKIP")).toBe(true);
    expect(isSkip(" skip.\n")).toBe(true);
    expect(isSkip("Skip breakfast? Not today: here's your brief")).toBe(false);
  });
});
