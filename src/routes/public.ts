import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { dbReady } from "../db/index.js";
import { ingestAppleHealth } from "../integrations/apple-health.js";
import { log } from "../log.js";
import { loadMedia } from "../media.js";
import { getConfig } from "../config.js";
import { privacyHtml } from "../legal/privacy.js";

export const publicRoutes = new Hono();

publicRoutes.get("/privacy", (c) => {
  const cfg = getConfig();
  return c.html(privacyHtml({ contactEmail: cfg.PRIVACY_CONTACT_EMAIL, agentNumber: cfg.AGENT_PHONE_DISPLAY }));
});

/** Stored photos, by unguessable token (Claude fetches these when replaying history). */
publicRoutes.get("/media/:token", async (c) => {
  if (!dbReady()) return c.text("unavailable", 503);
  const m = await loadMedia(c.req.param("token"));
  if (!m) return c.text("not found", 404);
  return c.body(new Uint8Array(m.bytes), 200, {
    "Content-Type": m.contentType,
    "Cache-Control": "private, max-age=86400",
  });
});

/** Health Auto Export → per-user private URL. */
publicRoutes.post(
  "/ingest/apple-health/:token",
  bodyLimit({ maxSize: 50 * 1024 * 1024, onError: (c) => c.json({ error: "payload too large" }, 413) }),
  async (c) => {
    if (!dbReady()) return c.json({ error: "unavailable" }, 503);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid json" }, 400);
    }
    try {
      const r = await ingestAppleHealth(c.req.param("token"), body);
      if (!r.ok) return c.json({ error: "unknown upload url" }, 404);
      return c.json(r);
    } catch (err) {
      log.error("apple health ingest failed", { err: err instanceof Error ? err.stack : String(err) });
      return c.json({ error: "ingest failed" }, 500);
    }
  },
);
