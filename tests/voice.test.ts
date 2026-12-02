import { beforeAll, describe, expect, it, vi } from "vitest";

// The live agent is mocked: these tests cover the call plumbing, not Claude.
const reply = vi.fn();
vi.mock("../src/agent/run.js", async (orig) => ({
  ...(await orig<typeof import("../src/agent/run.js")>()),
  voiceReply: (...args: unknown[]) => reply(...args),
}));

const { initDb } = await import("../src/db/index.js");
const { webhooks } = await import("../src/routes/webhooks.js");
const { createUser, getUser } = await import("../src/users.js");
const { parseVoiceReply } = await import("../src/agent/run.js");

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
});
