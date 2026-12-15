import { getConfig } from "../config.js";
import { log } from "../log.js";

/** Thin REST client for the AgentPhone endpoints this service uses. */
async function api<T>(path: string, body?: unknown, method = body === undefined ? "GET" : "POST"): Promise<T> {
  const cfg = getConfig();
  const res = await fetch(`${cfg.AGENTPHONE_BASE_URL}${path}`, {
    method,
    headers: { Authorization: `Bearer ${cfg.AGENTPHONE_API_KEY}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`AgentPhone ${method} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : {}) as T;
}

let override: ((to: string, text: string) => Promise<boolean>) | undefined;

/** Tests: capture instead of texting. */
export function overrideSender(fn: typeof override): void {
  override = fn;
}

export async function sendText(to: string, text: string): Promise<boolean> {
  if (override) return override(to, text);
  const cfg = getConfig();
  try {
    await api("/v1/messages", {
      agent_id: cfg.AGENTPHONE_AGENT_ID,
      // With several lines on the agent, always text from the main one.
      ...(cfg.AGENTPHONE_NUMBER_ID ? { number_id: cfg.AGENTPHONE_NUMBER_ID } : {}),
      to_number: to,
      body: text,
    });
    return true;
  } catch (err) {
    log.warn("send failed", { to: redact(to), err: String(err).slice(0, 300) });
    return false;
  }
}

/** iMessage typing bubble. Cosmetic, best effort. */
export async function showTyping(conversationId: string | null | undefined): Promise<void> {
  if (!conversationId || override) return;
  try {
    await api(`/v1/conversations/${encodeURIComponent(conversationId)}/typing`, {});
  } catch {
    // cosmetic only
  }
}

let callOverride: ((to: string, initialGreeting: string) => Promise<{ id: string } | { error: string }>) | undefined;

/** Tests: capture instead of calling. */
export function overrideCaller(fn: typeof callOverride): void {
  callOverride = fn;
}

/**
 * How long a call rings before AgentPhone gives up. Its default (30s) is too
 * short for busy businesses: restaurants at dinner often take longer to pick up.
 */
export const RING_TIMEOUT_SECONDS = 60;

/**
 * Place an outbound call. No systemPrompt on purpose: with one, AgentPhone's
 * built-in LLM runs the call and our agent (and its tools) never hears it.
 * Without it, every turn comes back to our webhook like an inbound call.
 */
export async function placeCall(to: string, initialGreeting: string): Promise<{ id: string } | { error: string }> {
  if (callOverride) return callOverride(to, initialGreeting);
  const cfg = getConfig();
  try {
    const call = await api<{ id: string }>("/v1/calls", {
      agentId: cfg.AGENTPHONE_AGENT_ID,
      toNumber: to,
      initialGreeting,
      ringTimeoutSeconds: RING_TIMEOUT_SECONDS,
      ...(cfg.AGENTPHONE_NUMBER_ID ? { fromNumberId: cfg.AGENTPHONE_NUMBER_ID } : {}),
    });
    return { id: call.id };
  } catch (err) {
    log.warn("call failed", { to: redact(to), err: String(err).slice(0, 300) });
    return { error: String(err).replace(/^Error: /, "").slice(0, 300) };
  }
}

export function redact(phone: string): string {
  return phone.length > 4 ? `…${phone.slice(-4)}` : phone;
}
