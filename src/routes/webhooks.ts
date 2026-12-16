import { Hono } from "hono";
import type { Context } from "hono";
import { stream } from "hono/streaming";
import { redact, sendText, showTyping } from "../agentphone/client.js";
import { type InboundEvent as AgentPhoneEvent, parseAgentPhoneEvent, verifyAgentPhoneSignature } from "../agentphone/webhook.js";
import { handleInbound, type Inbound, recordCall, reportCall, voiceReply, voiceReplyForOther } from "../agent/run.js";
import { getCall, markCallEnded } from "../calls.js";
import { getConfig } from "../config.js";
import { dbReady } from "../db/index.js";
import type { User } from "../db/schema.js";
import { log } from "../log.js";
import { ingestInbound } from "../media.js";
import { batch, enqueue } from "../queue.js";
import { claimEvent, createUser, findUserByPhone, getUser, isInvited, joinWaitlist } from "../users.js";

export const webhooks = new Hono();

const BETA_REPLY =
  "Hi! This is a personal agent in private beta, so it only works for invited numbers right now. " +
  "I've noted your interest. If someone shared this number with you, ask them to invite you.";

/**
 * Who may talk to the agent: anyone when OPEN_SIGNUPS is on; otherwise
 * admins, ALLOWED_PHONES, and numbers an admin invited (the default). Admin
 * status comes only from ADMIN_PHONES (synced on boot), never from who texted first.
 */
async function resolveUser(phone: string): Promise<User | undefined> {
  const cfg = getConfig();
  const existing = await findUserByPhone(phone);
  if (existing) return existing;
  const isAdmin = cfg.ADMIN_PHONES.has(phone);
  if (isAdmin || cfg.OPEN_SIGNUPS || cfg.ALLOWED_PHONES.has(phone) || (await isInvited(phone))) return createUser(phone, isAdmin);
  return undefined;
}

/**
 * Answers 200 straight away and works in the background: AgentPhone retries
 * slow webhooks, and messages are deduped on messageId regardless.
 */
webhooks.post("/webhooks/agentphone", async (c) => {
  const cfg = getConfig();
  const raw = await c.req.text();
  if (cfg.AGENTPHONE_WEBHOOK_SECRET) {
    const ok = verifyAgentPhoneSignature(
      raw,
      c.req.header("x-webhook-signature"),
      c.req.header("x-webhook-timestamp"),
      cfg.AGENTPHONE_WEBHOOK_SECRET,
    );
    if (!ok) return c.json({ error: "bad signature" }, 403);
  } else if (cfg.NODE_ENV === "production") {
    // Never accept unsigned webhooks in production: an unsigned request
    // could otherwise impersonate any user (or become the first admin).
    log.error("AGENTPHONE_WEBHOOK_SECRET unset in production: refusing webhook");
    return c.json({ error: "webhook secret not configured" }, 503);
  } else {
    log.warn("AGENTPHONE_WEBHOOK_SECRET unset: accepting unverified webhook (dev only)");
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return c.json({ error: "invalid json" }, 400);
  }
  const ev = parseAgentPhoneEvent(body);
  if (ev.kind === "voice") return voiceTurn(c, ev);
  if (ev.kind === "call_ended") return callEnded(c, ev);
  if (ev.kind !== "message") return c.json({ ignored: ev.kind === "ignore" ? ev.reason : ev.kind });
  if (!dbReady()) return c.json({ error: "database unavailable" }, 503);
  if (ev.messageId && !(await claimEvent(`msg:${ev.messageId}`))) return c.json({ ok: true, duplicate: true });

  const user = await resolveUser(ev.from);
  if (!user) {
    // One polite reply per number, then silence (no cost, no loops).
    if (await joinWaitlist(ev.from, ev.text)) {
      log.info("uninvited number added to waitlist", { who: redact(ev.from) });
      void sendText(ev.from, BETA_REPLY);
    }
    return c.json({ ok: true, ignored: "not invited" });
  }
  // Typing bubble straight away, so the quiet wait doesn't look like silence.
  void showTyping(ev.conversationId ?? user.conversationId);
  const wait = (latest: TextEvent) => (looksUnfinished(latest.text) ? cfg.TEXT_BATCH_UNFINISHED_MS : cfg.TEXT_BATCH_MS);
  batch(ev.from, ev, wait, async (burst) => {
    // Re-read inside the queue: an earlier queued turn may have changed history.
    const fresh = (await findUserByPhone(ev.from)) ?? user;
    await handleInbound(fresh, await mergeBurst(fresh.id, burst));
  });
  return c.json({ ok: true });
});

type TextEvent = Extract<AgentPhoneEvent, { kind: "message" }>;

// Words a sentence doesn't end on when more is coming ("book it under", "for this").
const TRAILING = new Set(["under", "for", "at", "this", "here", "to", "the", "a", "an", "and", "with", "from", "called", "named", "is"]);

/**
 * A text that leads into another one, usually a link iMessage sends separately:
 * it ends in ":", ",", "-" or "...", or on a word like "under" or "this".
 */
export function looksUnfinished(text: string): boolean {
  const t = text.trim().toLowerCase();
  if (!t) return false;
  if (/(:|,|-|\.\.\.|…)$/.test(t)) return true;
  return TRAILING.has(t.split(/\s+/).pop()!);
}

/** Several texts sent back to back, as one inbound message (in the order sent). */
export async function mergeBurst(userId: string, burst: TextEvent[]): Promise<Inbound> {
  const photos: string[] = [];
  const documents: string[] = [];
  let unreadable = 0;
  for (const ev of burst) {
    if (!ev.mediaUrls.length) continue;
    const got = await ingestInbound(userId, ev.mediaUrls);
    photos.push(...got.photos);
    documents.push(...got.documents);
    unreadable += ev.mediaUrls.length - got.photos.length - got.documents.length;
  }
  const last = burst[burst.length - 1]!;
  return {
    text: burst.map((ev) => ev.text).filter(Boolean).join("\n"),
    photos,
    documents,
    unreadableAttachments: unreadable,
    channel: last.channel,
    conversationId: burst.findLast((ev) => ev.conversationId)?.conversationId,
  };
}

// ---------------- phone calls ----------------

const VOICE_BETA_LINE =
  "Hi! This is a personal agent in private beta, and it only works for invited numbers right now. If someone shared it with you, ask them for an invite. Bye for now!";
// AgentPhone drops a voice turn if no chunk arrives within its timeout
// (30 s by default), so say something short while slow work runs.
const FIRST_FILLER_MS = 2_500;
const FILLER_EVERY_MS = 12_000;
const GIVE_UP_MS = 50_000;

/** Who the call is with: the caller on inbound calls, the callee on ours. */
function callParty(ev: { direction: string | undefined; from: string | undefined; to: string | undefined }): string | undefined {
  return ev.direction === "outbound" ? ev.to : ev.from;
}

/**
 * One live turn of a call (AgentPhone voice webhook mode). Streams NDJSON:
 * short interim fillers while the agent works, then the final line.
 */
async function voiceTurn(c: Context, ev: Extract<AgentPhoneEvent, { kind: "voice" }>) {
  const say = (text: string, hangup = false) => c.json(hangup ? { text, hangup: true } : { text });
  if (!dbReady()) return say("Sorry, I'm having trouble on my end right now. Try texting me instead.", true);
  // A call we placed: we know whose it is and why, whoever picked up.
  const placed = await getCall(ev.callId);
  const owner = placed ? await getUser(placed.userId) : undefined;
  if (placed && !owner) return say("Sorry, I have to go. Goodbye.", true);
  const phone = callParty(ev);
  const user = owner ?? (phone ? await resolveUser(phone) : undefined);
  if (!user) {
    if (phone && (await joinWaitlist(phone, "(phone call)"))) log.info("uninvited caller added to waitlist", { who: redact(phone) });
    return say(VOICE_BETA_LINE, true);
  }

  c.header("Content-Type", "application/x-ndjson");
  return stream(c, async (s) => {
    const line = (o: Record<string, unknown>) => s.write(`${JSON.stringify(o)}\n`);
    const started = Date.now();
    const work = (placed?.target === "other" ? voiceReplyForOther(user, placed, ev) : voiceReply(user, ev, placed)).catch((err) => {
      log.error("voice turn failed", { who: redact(user.phone), err: String(err).slice(0, 300) });
      return { say: "Sorry, something went wrong on my end. Could you say that again?", hangup: false };
    });
    let fillers = 0;
    for (;;) {
      const wait = fillers === 0 ? FIRST_FILLER_MS : FILLER_EVERY_MS;
      const done = await Promise.race([work.then(() => true), new Promise<false>((r) => setTimeout(() => r(false), wait))]);
      if (done) break;
      if (Date.now() - started > GIVE_UP_MS) {
        if (placed?.target === "other") {
          await line({ text: "Sorry, I'm having trouble on my end. We'll call back another time. Goodbye.", hangup: true });
          return;
        }
        await line({ text: "This is taking longer than I'd like. I'll text you the answer as soon as I have it." });
        // Finish in the background and text the result instead.
        void work.then(async (r) => {
          if (r.say) await sendText(user.phone, r.say);
        });
        return;
      }
      await line({ text: fillers === 0 ? "One sec." : "Still on it.", interim: true });
      fillers++;
    }
    const r = await work;
    await line(r.hangup ? { text: r.say, hangup: true } : { text: r.say });
    log.info("voice turn", { who: redact(user.phone), ms: Date.now() - started, hangup: r.hangup });
  });
}

/** Save what was said on a call (ours or theirs) into the user's history. */
async function callEnded(c: Context, ev: Extract<AgentPhoneEvent, { kind: "call_ended" }>) {
  if (!dbReady()) return c.json({ error: "database unavailable" }, 503);
  if (ev.callId && !(await claimEvent(`call_ended:${ev.callId}`))) return c.json({ ok: true, duplicate: true });
  const placed = await getCall(ev.callId);
  if (placed) {
    await markCallEnded(placed.id);
    const owner = await getUser(placed.userId);
    if (!owner) return c.json({ ok: true, ignored: "owner gone" });
    if (placed.target === "other") {
      void enqueue(owner.phone, () => reportCall(owner.id, placed, ev));
      return c.json({ ok: true });
    }
    void enqueue(owner.phone, () => recordCall(owner.id, ev));
    return c.json({ ok: true });
  }
  const phone = callParty(ev);
  const user = phone ? await findUserByPhone(phone) : undefined;
  if (!user) return c.json({ ok: true, ignored: "not a user" });
  void enqueue(user.phone, () => recordCall(user.id, ev));
  return c.json({ ok: true });
}
