import { and, eq, like } from "drizzle-orm";
import { getConfig, publicBaseUrl } from "../config.js";
import { db } from "../db/index.js";
import { connections } from "../db/schema.js";
import { log } from "../log.js";
import { accessTokenFor, createState, saveConnection, type StoredTokens } from "./oauth.js";

/**
 * Personal Gmail, read-only. Nothing is copied into our database: the agent
 * searches and reads on demand (attachments it opens are stored like photos). One connection row per inbox, with provider
 * "gmail:<address>", so a user can link several.
 */

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const API = "https://gmail.googleapis.com/gmail/v1/users/me";
const SCOPE = "https://www.googleapis.com/auth/gmail.readonly";

export function gmailConfigured(): boolean {
  const c = getConfig();
  return !!(c.GOOGLE_CLIENT_ID && c.GOOGLE_CLIENT_SECRET && c.TOKEN_ENCRYPTION_KEY);
}

const redirectUri = () => `${publicBaseUrl()}/oauth/google/callback`;

export async function gmailConnectLink(userId: string): Promise<string> {
  return `${publicBaseUrl()}/oauth/google/start?state=${await createState(userId, "gmail")}`;
}

export function gmailAuthorizeUrl(state: string): string {
  const q = new URLSearchParams({
    client_id: getConfig().GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri(),
    response_type: "code",
    scope: SCOPE,
    // offline + consent so Google always returns a refresh token.
    access_type: "offline",
    prompt: "consent select_account",
    include_granted_scopes: "true",
    state,
  });
  return `${AUTH_URL}?${q}`;
}

async function tokenRequest(params: Record<string, string>): Promise<StoredTokens> {
  const c = getConfig();
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...params, client_id: c.GOOGLE_CLIENT_ID, client_secret: c.GOOGLE_CLIENT_SECRET }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`google token ${res.status}: ${text.slice(0, 300)}`);
  const j = JSON.parse(text) as { access_token: string; refresh_token?: string; expires_in: number };
  return { access_token: j.access_token, refresh_token: j.refresh_token, expires_at: Date.now() + j.expires_in * 1000 };
}

const refresh = (t: StoredTokens) => tokenRequest({ grant_type: "refresh_token", refresh_token: t.refresh_token! });

/** Callback: exchange the code and store the inbox under its address. Returns the address. */
export async function completeGmailConnect(userId: string, code: string): Promise<string> {
  const tokens = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: redirectUri() });
  if (!tokens.refresh_token) throw new Error("google returned no refresh token");
  const res = await fetch(`${API}/profile`, { headers: { Authorization: `Bearer ${tokens.access_token}` } });
  if (!res.ok) throw new Error(`gmail profile ${res.status}`);
  const { emailAddress } = (await res.json()) as { emailAddress: string };
  const email = emailAddress.toLowerCase();
  await saveConnection(userId, `gmail:${email}`, tokens, { email });
  return email;
}

export async function gmailAccounts(userId: string): Promise<string[]> {
  const rows = await db()
    .select({ provider: connections.provider })
    .from(connections)
    .where(and(eq(connections.userId, userId), like(connections.provider, "gmail:%")));
  return rows.map((r) => r.provider.slice("gmail:".length));
}

async function gmail<T>(userId: string, email: string, path: string): Promise<T> {
  const provider = `gmail:${email}`;
  let token = await accessTokenFor(userId, provider, refresh);
  let res = await fetch(`${API}${path}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) });
  if (res.status === 401) {
    token = await accessTokenFor(userId, provider, refresh, true);
    res = await fetch(`${API}${path}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) });
  }
  if (!res.ok) throw new Error(`gmail ${path.split("?")[0]} -> ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return (await res.json()) as T;
}

interface Header { name: string; value: string }
interface Part {
  partId?: string;
  mimeType?: string;
  filename?: string;
  body?: { data?: string; attachmentId?: string; size?: number };
  parts?: Part[];
  headers?: Header[];
}
interface Message { id: string; threadId: string; snippet?: string; labelIds?: string[]; internalDate?: string; payload?: Part }

const header = (m: Message, name: string) =>
  m.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? "";

export interface EmailSummary {
  account: string;
  id: string;
  from: string;
  to: string;
  subject: string;
  date: string;
  snippet: string;
  unread: boolean;
  labels: string[];
}

/** Gmail search syntax (e.g. "is:unread newer_than:1d", "from:amazon subject:order"), across one or all inboxes. */
export async function searchEmail(userId: string, query: string, opts: { account?: string; max?: number } = {}): Promise<EmailSummary[]> {
  const accounts = opts.account ? [opts.account.toLowerCase()] : await gmailAccounts(userId);
  const max = Math.min(Math.max(opts.max ?? 10, 1), 25);
  const out: EmailSummary[] = [];
  for (const account of accounts) {
    const list = await gmail<{ messages?: Array<{ id: string }> }>(
      userId,
      account,
      `/messages?${new URLSearchParams({ q: query, maxResults: String(max) })}`,
    );
    const metas = await Promise.all(
      (list.messages ?? []).map((m) =>
        gmail<Message>(
          userId,
          account,
          `/messages/${m.id}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date`,
        ),
      ),
    );
    for (const m of metas) {
      out.push({
        account,
        id: m.id,
        from: header(m, "From"),
        to: header(m, "To"),
        subject: header(m, "Subject"),
        date: header(m, "Date"),
        snippet: m.snippet ?? "",
        unread: !!m.labelIds?.includes("UNREAD"),
        labels: (m.labelIds ?? []).filter((l) => /^(IMPORTANT|STARRED|CATEGORY_)/.test(l)),
      });
    }
  }
  return out;
}

function decode(data: string | undefined): string {
  return data ? Buffer.from(data, "base64url").toString("utf8") : "";
}

/** Plain text of a message: text/plain if present, else stripped HTML. */
export function messageText(p: Part | undefined): string {
  if (!p) return "";
  const plain: string[] = [];
  const html: string[] = [];
  const walk = (x: Part) => {
    if (x.mimeType === "text/plain" && x.body?.data) plain.push(decode(x.body.data));
    else if (x.mimeType === "text/html" && x.body?.data) html.push(decode(x.body.data));
    x.parts?.forEach(walk);
  };
  walk(p);
  if (plain.length) return plain.join("\n\n");
  return html
    .join("\n\n")
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>|<\/p>|<\/div>|<\/tr>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export interface AttachmentInfo {
  /** Gmail's part id ("1", "0.2"): stable, unlike attachmentId. */
  part_id: string;
  filename: string;
  mime_type: string;
  size: number;
}

/** Every named file in a message (inline images without a filename are skipped). */
export function listAttachments(p: Part | undefined): AttachmentInfo[] {
  const out: AttachmentInfo[] = [];
  const walk = (x: Part) => {
    if (x.filename && x.partId !== undefined && (x.body?.attachmentId || x.body?.data)) {
      out.push({ part_id: x.partId, filename: x.filename, mime_type: x.mimeType ?? "", size: x.body?.size ?? 0 });
    }
    x.parts?.forEach(walk);
  };
  if (p) walk(p);
  return out;
}

function findPart(p: Part | undefined, partId: string): Part | undefined {
  if (!p) return undefined;
  if (p.partId === partId) return p;
  for (const c of p.parts ?? []) {
    const f = findPart(c, partId);
    if (f) return f;
  }
  return undefined;
}

export async function readEmail(userId: string, account: string, id: string) {
  const m = await gmail<Message>(userId, account.toLowerCase(), `/messages/${encodeURIComponent(id)}?format=full`);
  const body = messageText(m.payload);
  const attachments = listAttachments(m.payload);
  return {
    account,
    id: m.id,
    from: header(m, "From"),
    to: header(m, "To"),
    subject: header(m, "Subject"),
    date: header(m, "Date"),
    body: body.length > 8000 ? `${body.slice(0, 8000)}\n…(truncated)` : body,
    ...(attachments.length ? { attachments } : {}),
  };
}

const MAX_ATTACHMENT = 25 * 1024 * 1024;

/** Download one attachment's bytes by part id. */
export async function fetchAttachment(
  userId: string,
  account: string,
  id: string,
  partId: string,
): Promise<{ filename: string; mimeType: string; bytes: Buffer } | { error: string }> {
  const acct = account.toLowerCase();
  const m = await gmail<Message>(userId, acct, `/messages/${encodeURIComponent(id)}?format=full`);
  const part = findPart(m.payload, partId);
  if (!part?.filename) return { error: "no attachment with that part_id; use read_email to list them" };
  if ((part.body?.size ?? 0) > MAX_ATTACHMENT) return { error: "attachment is too large to open" };
  let data = part.body?.data;
  if (!data && part.body?.attachmentId) {
    const a = await gmail<{ data?: string }>(
      userId,
      acct,
      `/messages/${encodeURIComponent(id)}/attachments/${encodeURIComponent(part.body.attachmentId)}`,
    );
    data = a.data;
  }
  if (!data) return { error: "attachment has no content" };
  return { filename: part.filename, mimeType: part.mimeType ?? "", bytes: Buffer.from(data, "base64url") };
}

export async function disconnectGmail(userId: string, account: string): Promise<boolean> {
  const provider = `gmail:${account.toLowerCase()}`;
  try {
    const token = await accessTokenFor(userId, provider, refresh);
    await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`, { method: "POST" });
  } catch (err) {
    log.warn("gmail revoke failed (removing locally anyway)", { err: String(err).slice(0, 200) });
  }
  const r = await db()
    .delete(connections)
    .where(and(eq(connections.userId, userId), eq(connections.provider, provider)))
    .returning({ id: connections.id });
  return r.length > 0;
}
