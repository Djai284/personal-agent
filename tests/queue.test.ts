import { afterEach, describe, expect, it, vi } from "vitest";
import { batch, drain, enqueue, pending } from "../src/queue.js";
import { looksUnfinished } from "../src/routes/webhooks.js";

afterEach(() => vi.useRealTimers());

describe("batch", () => {
  it("answers a burst of texts once, after they go quiet", async () => {
    vi.useFakeTimers();
    const runs: string[][] = [];
    const run = async (items: string[]) => void runs.push(items);
    batch("+1555", "book this for 7:30. Book under Jai:", 4000, run);
    await vi.advanceTimersByTimeAsync(3000);
    batch("+1555", "https://maps.app.goo.gl/x", 4000, run);
    await vi.advanceTimersByTimeAsync(3999);
    expect(runs).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(runs).toEqual([["book this for 7:30. Book under Jai:", "https://maps.app.goo.gl/x"]]);
    expect(pending()).toBe(0);
  });

  it("keeps people separate", async () => {
    vi.useFakeTimers();
    const runs: string[][] = [];
    const run = async (items: string[]) => void runs.push(items);
    batch("+1", "a", 1000, run);
    batch("+2", "b", 1000, run);
    await vi.advanceTimersByTimeAsync(1000);
    expect(runs).toEqual([["a"], ["b"]]);
  });

  it("collects texts sent while a reply is in progress into one next turn", async () => {
    vi.useFakeTimers();
    const runs: string[][] = [];
    let release!: () => void;
    const busy = new Promise<void>((r) => (release = r));
    void enqueue("+1555", () => busy); // a turn already running
    const run = async (items: string[]) => void runs.push(items);
    batch("+1555", "one", 100, run);
    await vi.advanceTimersByTimeAsync(100);
    batch("+1555", "two", 100, run);
    await vi.advanceTimersByTimeAsync(100);
    expect(runs).toEqual([]);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(runs).toEqual([["one", "two"]]);
  });

  it("doesn't wait out the quiet period on shutdown", async () => {
    const runs: string[][] = [];
    batch("+1555", "hi", 60_000, async (items) => void runs.push(items));
    expect(await drain(1000)).toBe(true);
    expect(runs).toEqual([["hi"]]);
  });
});

describe("looksUnfinished", () => {
  it("spots texts that lead into a link", () => {
    // Real texts that were followed by a Maps link.
    expect(looksUnfinished("okay actually book this place for two people for 7:30 today. Book under Jai:")).toBe(true);
    expect(looksUnfinished("okay try to book it now for this restaurant:")).toBe(true);
    expect(looksUnfinished("put a reservation for 5 people at 6 PM today under")).toBe(true);
    expect(looksUnfinished("the address is...")).toBe(true);
  });

  it("leaves complete texts alone", () => {
    expect(looksUnfinished("make a rservation for 2 tn at 7 PM")).toBe(false);
    expect(looksUnfinished("i got some ban mi for lunch")).toBe(false);
    expect(looksUnfinished("no we need it for today. we can sit at the bar if need be")).toBe(false);
    expect(looksUnfinished("https://maps.app.goo.gl/x")).toBe(false);
    expect(looksUnfinished("")).toBe(false);
  });

  it("waits longer when the latest text looks unfinished", async () => {
    vi.useFakeTimers();
    const runs: string[][] = [];
    const wait = (t: string) => (looksUnfinished(t) ? 5000 : 1500);
    const run = async (items: string[]) => void runs.push(items);
    batch("+1555", "Book under Jai:", wait, run);
    await vi.advanceTimersByTimeAsync(3100);
    expect(runs).toEqual([]);
    batch("+1555", "https://maps.app.goo.gl/x", wait, run);
    await vi.advanceTimersByTimeAsync(1500);
    expect(runs).toEqual([["Book under Jai:", "https://maps.app.goo.gl/x"]]);

    batch("+1555", "i got some ban mi for lunch", wait, run);
    await vi.advanceTimersByTimeAsync(1500);
    expect(runs).toHaveLength(2);
  });
});
