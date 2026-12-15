import { afterEach, describe, expect, it, vi } from "vitest";
import { placeCall, RING_TIMEOUT_SECONDS } from "../src/agentphone/client.js";

afterEach(() => vi.unstubAllGlobals());

describe("placeCall", () => {
  it("rings longer than AgentPhone's 30s default", async () => {
    let body: Record<string, unknown> | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string | URL, init?: RequestInit) => {
        body = JSON.parse(String(init!.body));
        return Response.json({ id: "call_1" });
      }),
    );
    expect(await placeCall("+12123333868", "Hi")).toEqual({ id: "call_1" });
    expect(RING_TIMEOUT_SECONDS).toBeGreaterThan(30);
    expect(body).toMatchObject({ toNumber: "+12123333868", initialGreeting: "Hi", ringTimeoutSeconds: RING_TIMEOUT_SECONDS });
  });
});
