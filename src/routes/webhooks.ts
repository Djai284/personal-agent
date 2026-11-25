import { Hono } from "hono";
import { redact } from "../agentphone/client.js";
import { parseAgentPhoneEvent, verifyAgentPhoneSignature } from "../agentphone/webhook.js";
import { handleInbound } from "../agent/run.js";
import { getConfig } from "../config.js";
import { dbReady } from "../db/index.js";
import type { User } from "../db/schema.js";
import { log } from "../log.js";
import { ingestInbound } from "../media.js";
import { enqueue } from "../queue.js";
import { claimEvent, createUser, findUserByPhone } from "../users.js";

export const webhooks = new Hono();

/**
 * Who may talk to the agent: anyone when OPEN_SIGNUPS is on (the default),
 * otherwise admins and ALLOWED_PHONES. Admin status comes only from
 * ADMIN_PHONES (synced on boot), never from who texted first.
 */
async function resolveUser(phone: string): Promise<User | undefined> {
  const cfg = getConfig();
  const existing = await findUserByPhone(phone);
  if (existing) return existing;
  const isAdmin = cfg.ADMIN_PHONES.has(phone);
  if (isAdmin || cfg.OPEN_SIGNUPS || cfg.ALLOWED_PHONES.has(phone)) return createUser(phone, isAdmin);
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
  if (ev.kind !== "message") return c.json({ ignored: ev.kind === "ignore" ? ev.reason : ev.kind });
  if (!dbReady()) return c.json({ error: "database unavailable" }, 503);
  if (ev.messageId && !(await claimEvent(`msg:${ev.messageId}`))) return c.json({ ok: true, duplicate: true });

  const user = await resolveUser(ev.from);
  if (!user) {
    log.info("message from unknown number ignored", { who: redact(ev.from) });
    return c.json({ ok: true, ignored: "not a user" });
  }
  void enqueue(ev.from, async () => {
    // Re-read inside the queue: an earlier queued turn may have changed history.
    const fresh = (await findUserByPhone(ev.from)) ?? user;
    const photos = ev.mediaUrls.length ? await ingestInbound(fresh.id, ev.mediaUrls) : [];
    await handleInbound(fresh, {
      text: ev.text,
      photos,
      unreadableAttachments: ev.mediaUrls.length - photos.length,
      channel: ev.channel,
      conversationId: ev.conversationId,
    });
  });
  return c.json({ ok: true });
});
