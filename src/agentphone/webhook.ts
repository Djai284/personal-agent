import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

const REPLAY_WINDOW_SECONDS = 300;

/**
 * AgentPhone signs HMAC-SHA256 over "<X-Webhook-Timestamp>.<raw body>" and
 * sends it as X-Webhook-Signature: sha256=<hex>. The bare hex is accepted too.
 */
export function verifyAgentPhoneSignature(
  rawBody: string,
  signature: string | undefined | null,
  timestamp: string | undefined | null,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  if (!secret || !signature || !timestamp) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowSeconds - ts) > REPLAY_WINDOW_SECONDS) return false;
  const expected = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
  const received = signature.startsWith("sha256=") ? signature.slice(7) : signature;
  return (
    received.length === expected.length && timingSafeEqual(Buffer.from(received), Buffer.from(expected))
  );
}

const MessageData = z
  .object({
    messageId: z.string().nullish(),
    conversationId: z.string().nullish(),
    numberId: z.string().nullish(),
    from: z.string().nullish(),
    to: z.string().nullish(),
    message: z.string().nullish(),
    mediaUrl: z.string().nullish(),
    mediaUrls: z.array(z.string()).nullish(),
    direction: z.string().nullish(),
    receivedAt: z.string().nullish(),
    group: z.unknown().nullish(),
    // Set when they replied to a specific message (iMessage inline reply,
    // WhatsApp quote or button tap): which one, its text and its attachments.
    replyTo: z
      .object({
        messageId: z.string().nullish(),
        message: z.string().nullish(),
        mediaUrls: z.array(z.string()).nullish(),
      })
      .loose()
      .nullish(),
  })
  .loose();

const Envelope = z
  .object({
    event: z.string(),
    channel: z.string().nullish(),
    agentId: z.string().nullish(),
    data: z.unknown(),
    recentHistory: z.array(z.unknown()).nullish(),
  })
  .loose();

/** The message someone replied to, as the webhook describes it. */
export interface ReplyTo {
  messageId: string;
  /** Its text as AgentPhone has it (empty for a picture-only message). */
  text: string;
  mediaCount: number;
}

export type InboundEvent =
  | {
      kind: "message";
      messageId: string | undefined;
      conversationId: string | undefined;
      from: string;
      to: string | undefined;
      text: string;
      hasMedia: boolean;
      mediaUrls: string[];
      channel: string;
      receivedAt: string | undefined;
      replyTo?: ReplyTo | undefined;
    }
  | { kind: "contact"; from: string; displayName: string | undefined }
  /** A tapback (iMessage) or emoji reaction (WhatsApp) on one of the messages. */
  | {
      kind: "reaction";
      from: string;
      /** The message reacted to. */
      messageId: string;
      reaction: string;
      messageText: string;
      hasMedia: boolean;
      channel: string;
      conversationId: string | undefined;
      at: string | undefined;
    }
  /** A message in a group thread the number was added to. */
  | { kind: "group"; groupId: string; from: string | undefined; to: string | undefined; channel: string }
  /** Someone is on a phone call with the number and just said something. */
  | {
      kind: "voice";
      callId: string | undefined;
      from: string | undefined;
      to: string | undefined;
      agentId: string | undefined;
      direction: string | undefined;
      /** What the caller just said. */
      transcript: string;
      /** Earlier turns of this call, oldest first ("inbound" = the caller). */
      recentHistory: Array<{ content: string; direction: string }>;
    }
  /** A call ended (notification only; AgentPhone doesn't retry these). */
  | {
      kind: "call_ended";
      callId: string | undefined;
      from: string;
      to: string | undefined;
      agentId: string | undefined;
      direction: string | undefined;
      durationSeconds: number | undefined;
      summary: string | undefined;
      /** Full call transcript, oldest first. */
      turns: Array<{ role: string; content: string }>;
    }
  | { kind: "ignore"; reason: string };

const ContactData = z
  .object({
    from: z.string().nullish(),
    fromNumber: z.string().nullish(),
    address: z.string().nullish(),
    displayName: z.string().nullish(),
    firstName: z.string().nullish(),
    lastName: z.string().nullish(),
  })
  .loose();

const CallData = z
  .object({
    callId: z.string().nullish(),
    from: z.string().nullish(),
    to: z.string().nullish(),
    direction: z.string().nullish(),
    // agent.message (voice): what the caller just said. agent.call_ended: the
    // whole call as [{role, content}].
    transcript: z.union([z.string(), z.array(z.object({ role: z.string(), content: z.string() }).loose())]).nullish(),
    summary: z.string().nullish(),
    durationSeconds: z.number().nullish(),
  })
  .loose();

const HistoryItem = z.object({ content: z.string().nullish(), direction: z.string().nullish() }).loose();

// The line is one number on both iMessage (falling back to SMS/RCS for
// non-Apple phones) and WhatsApp. Whichever they use, it's the same person.
const ReactionData = z
  .object({
    conversationId: z.string().nullish(),
    reactionType: z.string().nullish(),
    fromNumber: z.string().nullish(),
    direction: z.string().nullish(),
    messageId: z.string().nullish(),
    messageBody: z.string().nullish(),
    messageMediaUrl: z.string().nullish(),
    createdAt: z.string().nullish(),
    group: z.unknown().nullish(),
  })
  .loose();

const GroupInfo = z.object({ groupId: z.string() }).loose();

const TEXT_CHANNELS = new Set(["imessage", "sms", "mms", "rcs", "whatsapp"]);

/** Reduce an AgentPhone webhook to the one thing this service acts on. */
export function parseAgentPhoneEvent(body: unknown): InboundEvent {
  const env = Envelope.safeParse(body);
  if (!env.success) return { kind: "ignore", reason: "malformed" };
  if (env.data.event === "agent.contact_shared") {
    // The texter shared their own iMessage name ("Share name and photo").
    const c = ContactData.safeParse(env.data.data);
    if (!c.success) return { kind: "ignore", reason: "malformed contact" };
    const from = c.data.from ?? c.data.fromNumber ?? c.data.address;
    if (!from) return { kind: "ignore", reason: "contact without sender" };
    const name = c.data.displayName || [c.data.firstName, c.data.lastName].filter(Boolean).join(" ") || undefined;
    return { kind: "contact", from, displayName: name?.trim() || undefined };
  }
  if (env.data.event === "agent.call_ended") {
    const c = CallData.safeParse(env.data.data);
    if (!c.success || !c.data.from) return { kind: "ignore", reason: "malformed call_ended" };
    return {
      kind: "call_ended",
      callId: c.data.callId ?? undefined,
      from: c.data.from,
      to: c.data.to ?? undefined,
      agentId: env.data.agentId ?? undefined,
      direction: c.data.direction ?? undefined,
      durationSeconds: c.data.durationSeconds ?? undefined,
      summary: c.data.summary?.trim() || undefined,
      turns: Array.isArray(c.data.transcript) ? c.data.transcript.map((t) => ({ role: t.role, content: t.content })) : [],
    };
  }
  if (env.data.event === "agent.reaction") {
    const r = ReactionData.safeParse(env.data.data);
    if (!r.success) return { kind: "ignore", reason: "malformed reaction" };
    const d = r.data;
    // Ours (we tapback their messages), group threads, and removed reactions
    // (no type) need nothing.
    if (d.direction !== "inbound") return { kind: "ignore", reason: "not inbound" };
    if (d.group) return { kind: "ignore", reason: "group reaction" };
    if (!d.fromNumber || !d.messageId || !d.reactionType?.trim()) return { kind: "ignore", reason: "reaction without sender, message or type" };
    return {
      kind: "reaction",
      from: d.fromNumber,
      messageId: d.messageId,
      reaction: d.reactionType.trim(),
      messageText: d.messageBody ?? "",
      hasMedia: !!d.messageMediaUrl,
      channel: env.data.channel ?? "imessage",
      conversationId: d.conversationId ?? undefined,
      at: d.createdAt ?? undefined,
    };
  }
  if (env.data.event !== "agent.message") return { kind: "ignore", reason: `event ${env.data.event}` };
  const channel = env.data.channel ?? "imessage";
  if (channel === "voice") {
    const c = CallData.safeParse(env.data.data);
    const d = c.success ? c.data : undefined;
    const recentHistory = (env.data.recentHistory ?? []).flatMap((h) => {
      const p = HistoryItem.safeParse(h);
      return p.success && p.data.content ? [{ content: p.data.content, direction: p.data.direction ?? "" }] : [];
    });
    return {
      kind: "voice",
      callId: d?.callId ?? undefined,
      from: d?.from ?? undefined,
      to: d?.to ?? undefined,
      agentId: env.data.agentId ?? undefined,
      direction: d?.direction ?? undefined,
      transcript: typeof d?.transcript === "string" ? d.transcript.trim() : "",
      recentHistory,
    };
  }
  if (!TEXT_CHANNELS.has(channel)) return { kind: "ignore", reason: `channel ${channel}` };
  const d = MessageData.safeParse(env.data.data);
  if (!d.success) return { kind: "ignore", reason: "malformed data" };
  const data = d.data;
  if (data.direction !== "inbound") return { kind: "ignore", reason: "not inbound" };
  // A card is for one person (their address, their one free card), so group
  // threads get a pointer to the one-to-one chat instead of the agent.
  if (data.group) {
    const g = GroupInfo.safeParse(data.group);
    if (!g.success) return { kind: "ignore", reason: "group without id" };
    return { kind: "group", groupId: g.data.groupId, from: data.from ?? undefined, to: data.to ?? undefined, channel };
  }
  if (!data.from) return { kind: "ignore", reason: "no sender" };
  const mediaUrls = [...new Set([...(data.mediaUrls ?? []), ...(data.mediaUrl ? [data.mediaUrl] : [])])];
  const hasMedia = mediaUrls.length > 0;
  return {
    kind: "message",
    messageId: data.messageId ?? undefined,
    conversationId: data.conversationId ?? undefined,
    from: data.from,
    to: data.to ?? undefined,
    text: (data.message ?? "").trim(),
    hasMedia,
    mediaUrls,
    channel,
    receivedAt: data.receivedAt ?? undefined,
    ...(data.replyTo?.messageId
      ? {
          replyTo: {
            messageId: data.replyTo.messageId,
            text: data.replyTo.message ?? "",
            mediaCount: data.replyTo.mediaUrls?.length ?? 0,
          },
        }
      : {}),
  };
}
