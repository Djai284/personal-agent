import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import heicConvert from "heic-convert";
import sharp from "sharp";
import { getConfig, publicBaseUrl } from "./config.js";
import { db } from "./db/index.js";
import { media } from "./db/schema.js";
import { log } from "./log.js";

const MAX_DOWNLOAD = 25 * 1024 * 1024;
// Claude reads PDFs up to 32 MB per request; leave room for the rest of the turn.
const MAX_PDF = 20 * 1024 * 1024;
// Claude downsizes anything bigger than ~1568px on the long side anyway.
const MAX_EDGE = 1568;

export function sniffImageType(b: Buffer): "jpeg" | "png" | "gif" | "webp" | "heic" | undefined {
  if (b.length < 12) return undefined;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (b.subarray(0, 4).toString("latin1") === "GIF8") return "gif";
  if (b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP") return "webp";
  if (/^ftyp(heic|heix|hevc|mif1|msf1)/.test(b.subarray(4, 12).toString("latin1"))) return "heic";
  return undefined;
}

export function isPdf(b: Buffer): boolean {
  return b.length >= 5 && b.subarray(0, 5).toString("latin1") === "%PDF-";
}

/** Any phone photo → upright JPEG, long edge ≤ 1568px. Undefined if it isn't an image. */
export async function normalizeImage(input: Buffer): Promise<Buffer | undefined> {
  const type = sniffImageType(input);
  if (!type) return undefined;
  const decodable =
    type === "heic" ? Buffer.from(await heicConvert({ buffer: new Uint8Array(input), format: "JPEG", quality: 0.9 })) : input;
  return sharp(decodable, { failOn: "error" })
    .rotate()
    .resize(MAX_EDGE, MAX_EDGE, { fit: "inside", withoutEnlargement: true })
    .flatten({ background: "#ffffff" })
    .jpeg({ quality: 85 })
    .toBuffer();
}

/**
 * Download an inbound attachment. The API key is only ever sent to
 * AgentPhone's own host, and only AgentPhone URLs are fetched (no SSRF).
 */
export async function fetchInboundMedia(url: string): Promise<Buffer | undefined> {
  const cfg = getConfig();
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  const apiHost = new URL(cfg.AGENTPHONE_BASE_URL).host;
  if (u.protocol !== "https:" || u.host !== apiHost) {
    log.info("media url skipped (not AgentPhone)", { host: u.host });
    return undefined;
  }
  try {
    let res = await fetch(u, {
      headers: { Authorization: `Bearer ${cfg.AGENTPHONE_API_KEY}` },
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
    });
    // Redirects (e.g. to a CDN) are followed without the key, public https only.
    for (let hops = 0; hops < 3 && res.status >= 300 && res.status < 400; hops++) {
      const loc = res.headers.get("location");
      if (!loc) return undefined;
      const next = new URL(loc, u);
      if (next.protocol !== "https:" || !next.hostname.includes(".") || /^[\d.]+$|^\[/.test(next.hostname)) return undefined;
      u = next;
      res = await fetch(u, { redirect: "manual", signal: AbortSignal.timeout(20_000) });
    }
    if (!res.ok) return undefined;
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.length > MAX_DOWNLOAD ? undefined : buf;
  } catch (err) {
    log.info("media fetch failed", { err: String(err).slice(0, 200) });
    return undefined;
  }
}

/** Store a file for a user; returns its public (unguessable) URL. */
export async function saveMedia(userId: string, bytes: Buffer, contentType = "image/jpeg"): Promise<string> {
  const token = randomBytes(18).toString("base64url");
  await db().insert(media).values({ userId, token, contentType, bytes });
  return `${publicBaseUrl()}/media/${token}`;
}

export interface StoredFile {
  kind: "photo" | "pdf";
  url: string;
}

/**
 * Store a file Claude can read: PDFs as-is, images as normalized JPEGs.
 * Undefined for anything else (or a PDF too big to read).
 */
export async function storeReadable(userId: string, raw: Buffer): Promise<StoredFile | undefined> {
  if (isPdf(raw)) {
    if (raw.length > MAX_PDF) return undefined;
    return { kind: "pdf", url: await saveMedia(userId, raw, "application/pdf") };
  }
  const jpeg = await normalizeImage(raw);
  return jpeg ? { kind: "photo", url: await saveMedia(userId, jpeg) } : undefined;
}

export async function loadMedia(token: string): Promise<{ contentType: string; bytes: Buffer } | undefined> {
  if (!/^[A-Za-z0-9_-]{20,40}$/.test(token)) return undefined;
  const [m] = await db().select().from(media).where(eq(media.token, token)).limit(1);
  return m ? { contentType: m.contentType, bytes: m.bytes } : undefined;
}

/** Inbound photos and PDFs → stored URLs (unreadable attachments are skipped). */
export async function ingestInbound(userId: string, urls: string[]): Promise<{ photos: string[]; documents: string[] }> {
  const photos: string[] = [];
  const documents: string[] = [];
  for (const url of urls.slice(0, 4)) {
    const raw = await fetchInboundMedia(url);
    if (!raw) continue;
    try {
      const f = await storeReadable(userId, raw);
      if (f) (f.kind === "pdf" ? documents : photos).push(f.url);
    } catch (err) {
      log.warn("attachment processing failed", { err: String(err).slice(0, 200) });
    }
  }
  return { photos, documents };
}
