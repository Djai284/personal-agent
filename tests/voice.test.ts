import { beforeAll, describe, expect, it, vi } from "vitest";

// The live agent is mocked: these tests cover the call plumbing, not Claude.
const reply = vi.fn();
const otherReply = vi.fn();
const report = vi.fn();
vi.mock("../src/agent/run.js", async (orig) => ({
  ...(await orig<typeof import("../src/agent/run.js")>()),
  voiceReply: (...args: unknown[]) => reply(...args),
  voiceReplyForOther: (...args: unknown[]) => otherReply(...args),
  reportCall: (...args: unknown[]) => report(...args),
}));

const { initDb } = await import("../src/db/index.js");
const { webhooks } = await import("../src/routes/webhooks.js");
const { createUser, getUser } = await import("../src/users.js");
const { parseVoiceReply } = await import("../src/agent/run.js");
const { runTool } = await import("../src/agent/tools.js");
const { overrideCaller } = await import("../src/agentphone/client.js");
const { getCall, MAX_OTHER_CALLS_PER_DAY } = await import("../src/calls.js");

// Every placed call gets a fresh id; tests read what was dialed from here.
const dialed: Array<{ to: string; greeting: string; id: string }> = [];
overrideCaller(async (to, greeting) => {
  const id = `call_out_${dialed.length + 1}`;
  dialed.push({ to, greeting, id });
  return { id };
});

beforeAll(async () => {
  await initDb("", { memory: true });
});

const voice = (from: string, transcript: string) => ({
  event: "agent.message",
  channel: "voice",
  agentId: "agt_test",
  data: { callId: "call_1", from, to: "+19850000000", direction: "inbound", transcript, status: "in-progress" },
  recentHistory: [{ content: "Hey, what's up?", direction: "outbound", channel: "voice" }],
});
const post = (body: unknown) =>
  webhooks.request("/webhooks/agentphone", { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });
const lines = async (res: Response) => (await res.text()).trim().split("\n").map((l) => JSON.parse(l));

describe("phone calls", () => {
  it("tells an uninvited caller it's a private beta and hangs up", async () => {
    const res = await post(voice("+15558880001", "hello?"));
    const [only] = await lines(res);
    expect(only).toMatchObject({ hangup: true });
    expect(only.text).toMatch(/private beta/);
    expect(reply).not.toHaveBeenCalled();
  });

  it("streams a filler while the agent works, then the answer", async () => {
    const u = await createUser("+15558880002", false);
    reply.mockImplementationOnce(async (_user, turn) => {
      expect(turn).toMatchObject({ transcript: "log two eggs", recentHistory: [{ direction: "outbound" }] });
      await new Promise((r) => setTimeout(r, 3_000));
      return { say: "Logged two eggs.", hangup: false };
    });
    const res = await post(voice(u.phone, "log two eggs"));
    expect(res.headers.get("content-type")).toContain("application/x-ndjson");
    expect(await lines(res)).toEqual([{ text: "One sec.", interim: true }, { text: "Logged two eggs." }]);
  }, 10_000);

  it("passes hang-up through and saves the transcript when the call ends", async () => {
    const u = await createUser("+15558880003", false);
    reply.mockResolvedValueOnce({ say: "Bye!", hangup: true });
    expect(await lines(await post(voice(u.phone, "that's all, bye")))).toEqual([{ text: "Bye!", hangup: true }]);

    const ended = {
      event: "agent.call_ended",
      channel: "voice",
      data: {
        callId: "call_9", from: u.phone, to: "+19850000000", direction: "inbound", durationSeconds: 95,
        summary: "Logged breakfast.",
        transcript: [{ role: "user", content: "log two eggs" }, { role: "agent", content: "Logged two eggs." }],
      },
    };
    await post(ended);
    await post(ended); // AgentPhone retries: recorded once
    await new Promise((r) => setTimeout(r, 200));
    const h = (await getUser(u.id))!.history!;
    expect(h).toHaveLength(2);
    expect(h[0]!.content).toMatch(/phone call \(inbound, 2 min\)[\s\S]*Summary: Logged breakfast\.[\s\S]*them: log two eggs\nyou: Logged two eggs\./);
  });

  it("turns model output into speech, texts and hang-up", () => {
    expect(parseVoiceReply("Sure! I texted you the **address**. <text_them>123 Main St https://maps.example/x</text_them> Bye <hangup/>")).toEqual({
      say: "Sure! I texted you the address. Bye",
      texts: ["123 Main St https://maps.example/x"],
      hangup: true,
    });
  });

  it("call_tool calls someone else for the user: separate assistant, then a report", async () => {
    const u = await createUser("+15558880010", false);
    const r = await runTool(
      "call_tool",
      { to_number: "(212) 555-0199", to_name: "Luigi's", purpose: "Book a table for 2 tomorrow at 7pm under Sam." },
      { user: { ...u, name: "Sam" } },
    );
    expect(r).toMatchObject({ ok: true });
    const placed = dialed.at(-1)!;
    expect(placed.to).toBe("+12125550199");
    expect(placed.greeting).toMatch(/AI assistant calling on behalf of Sam/);
    expect(await getCall(placed.id)).toMatchObject({ userId: u.id, target: "other", toName: "Luigi's" });

    // The restaurant talks: the tool-less assistant answers, not the user's agent.
    otherReply.mockResolvedValueOnce({ say: "Hi, I'd like a table for two tomorrow at 7.", hangup: false });
    const turn = { ...voice("+12125550199", "Luigi's, how can I help?"), data: { callId: placed.id, from: "+19850000000", to: "+12125550199", direction: "outbound", transcript: "Luigi's, how can I help?" } };
    expect(await lines(await post(turn))).toEqual([{ text: "Hi, I'd like a table for two tomorrow at 7." }]);
    expect(reply).not.toHaveBeenCalled();
    expect(otherReply.mock.calls[0]![0]).toMatchObject({ id: u.id });

    // Call ends: the user gets a report, once.
    const ended = {
      event: "agent.call_ended",
      data: { callId: placed.id, from: "+19850000000", to: "+12125550199", direction: "outbound", transcript: [{ role: "user", content: "You're booked." }] },
    };
    await post(ended);
    await post(ended);
    await new Promise((r) => setTimeout(r, 200));
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0]![0]).toBe(u.id);
    expect((await getCall(placed.id))!.endedAt).toBeTruthy();
  });

  it("call_tool to the user's own number: their agent takes the call, knowing why", async () => {
    const u = await createUser("+15558880011", false);
    expect(await runTool("call_tool", { to_number: u.phone, purpose: "Wake-up call" }, { user: u })).toMatchObject({ ok: true, calling: "the user" });
    const placed = dialed.at(-1)!;
    expect(placed.to).toBe(u.phone);
    reply.mockResolvedValueOnce({ say: "Morning! Time to get up.", hangup: false });
    const turn = { ...voice(u.phone, "hello?"), data: { callId: placed.id, from: "+19850000000", to: u.phone, direction: "outbound", transcript: "hello?" } };
    expect(await lines(await post(turn))).toEqual([{ text: "Morning! Time to get up." }]);
    expect(reply.mock.calls.at(-1)![2]).toMatchObject({ target: "self", purpose: "Wake-up call" });
  });

  it("call_tool rejects bad numbers, needs a name for others, and caps calls per day", async () => {
    const u = await createUser("+15558880012", false);
    expect(await runTool("call_tool", { to_number: "911", to_name: "x", purpose: "x" }, { user: u })).toMatchObject({ ok: false });
    expect(await runTool("call_tool", { to_number: "+12125550100", purpose: "x" }, { user: u })).toMatchObject({ ok: false });
    for (let i = 0; i < MAX_OTHER_CALLS_PER_DAY; i++) {
      expect(await runTool("call_tool", { to_number: "+12125550100", to_name: "Shop", purpose: "ask hours" }, { user: u })).toMatchObject({ ok: true });
    }
    expect(await runTool("call_tool", { to_number: "+12125550100", to_name: "Shop", purpose: "ask hours" }, { user: u })).toMatchObject({ ok: false });
    // Calling the user themself isn't capped.
    expect(await runTool("call_tool", { to_number: u.phone, purpose: "check in" }, { user: u })).toMatchObject({ ok: true });
  });
});
