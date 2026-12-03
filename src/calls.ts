import { and, eq, gte, isNull } from "drizzle-orm";
import { placeCall, redact } from "./agentphone/client.js";
import { db } from "./db/index.js";
import { type Call, calls, type User } from "./db/schema.js";
import { log } from "./log.js";

/** Calls to other people per user per rolling day: a guard against runaway loops. */
export const MAX_OTHER_CALLS_PER_DAY = 10;

export interface CallRequest {
  to: string;
  /** What the call is for and, for someone else, everything the agent may share. */
  purpose: string;
  /** Who's being called, e.g. "Luigi's". Ignored when calling the user. */
  toName?: string;
  /** First line spoken when they pick up. */
  greeting?: string;
}

/**
 * Place a call for this user and remember it, so the voice webhook knows whose
 * call it is and why. `to` must already be E.164.
 */
export async function startCall(user: User, req: CallRequest): Promise<{ ok: true; call: Call } | { ok: false; error: string }> {
  const self = req.to === user.phone;
  if (!self) {
    const since = new Date(Date.now() - 24 * 60 * 60_000);
    const recent = await db()
      .select({ id: calls.id })
      .from(calls)
      .where(and(eq(calls.userId, user.id), eq(calls.target, "other"), gte(calls.createdAt, since)));
    if (recent.length >= MAX_OTHER_CALLS_PER_DAY) {
      return { ok: false, error: `daily limit of ${MAX_OTHER_CALLS_PER_DAY} calls to other numbers reached; try again tomorrow` };
    }
  }
  const first = user.name?.split(" ")[0];
  const greeting =
    req.greeting?.trim() ||
    (self
      ? `Hey${first ? ` ${first}` : ""}, it's your agent.`
      : `Hi, I'm an AI assistant calling on behalf of ${user.name ?? "a customer"}.`);
  const placed = await placeCall(req.to, greeting);
  if ("error" in placed) return { ok: false, error: placed.error };
  const [call] = await db()
    .insert(calls)
    .values({
      id: placed.id,
      userId: user.id,
      toNumber: req.to,
      target: self ? "self" : "other",
      toName: self ? "" : (req.toName?.trim() ?? ""),
      purpose: req.purpose,
    })
    .returning();
  log.info("call placed", { who: redact(user.phone), to: redact(req.to), target: call!.target, call: call!.id });
  return { ok: true, call: call! };
}

export async function getCall(id: string | undefined): Promise<Call | undefined> {
  if (!id) return undefined;
  const [c] = await db().select().from(calls).where(eq(calls.id, id)).limit(1);
  return c;
}

/** Mark a call ended. False if it already was (call_ended arrives at most once that matters). */
export async function markCallEnded(id: string): Promise<boolean> {
  const r = await db()
    .update(calls)
    .set({ endedAt: new Date() })
    .where(and(eq(calls.id, id), isNull(calls.endedAt)))
    .returning({ id: calls.id });
  return r.length > 0;
}
