import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { getConfig, publicBaseUrl } from "./config.js";
import { closeDb, dbReady, initDb } from "./db/index.js";
import { contactVcf } from "./legal/contact.js";
import { homeHtml, termsHtml } from "./legal/pages.js";
import { log } from "./log.js";
import { drain, pending } from "./queue.js";
import { integrationRoutes, startNotionPoller, startWhoopPoller } from "./routes/integrations.js";
import { publicRoutes } from "./routes/public.js";
import { webhooks } from "./routes/webhooks.js";
import { startScheduler, stopScheduler } from "./schedule/scheduler.js";
import { syncAdmins } from "./users.js";

const cfg = getConfig();
const app = new Hono();

const pageOpts = () => ({ contactEmail: cfg.PRIVACY_CONTACT_EMAIL, agentNumber: cfg.AGENT_PHONE_DISPLAY });
app.get("/", (c) => c.html(homeHtml(pageOpts())));
app.get("/terms", (c) => c.html(termsHtml(pageOpts())));
// The agent's contact card (tap to save in Contacts).
app.get("/contact.vcf", async (c) => {
  const phone = cfg.AGENT_PHONE_DISPLAY.replace(/[^\d+]/g, "");
  if (!phone) return c.text("not configured", 404);
  const vcf = await contactVcf({ name: "Personal Agent", phone, url: publicBaseUrl() });
  return c.body(vcf, 200, {
    "Content-Type": "text/vcard; charset=utf-8",
    "Content-Disposition": 'attachment; filename="Personal Agent.vcf"',
  });
});
// Railway healthcheck: 503 until the database is migrated.
app.get("/health", (c) => c.json({ ok: dbReady(), queue: pending() }, dbReady() ? 200 : 503));
app.route("/", webhooks);
app.route("/", publicRoutes);
app.route("/", integrationRoutes);

const server = serve({ fetch: app.fetch, port: cfg.PORT, hostname: cfg.HOST }, (info) =>
  log.info("listening", { port: info.port }),
);

try {
  await initDb(cfg.DATABASE_URL);
  log.info("database ready", { kind: cfg.DATABASE_URL ? "postgres" : "pglite" });
  await syncAdmins(cfg.ADMIN_PHONES);
  startScheduler();
  startWhoopPoller();
  startNotionPoller();
} catch (err) {
  log.error("database init failed", { err: err instanceof Error ? err.stack : String(err) });
  process.exit(1);
}

async function shutdown(signal: string) {
  log.info("shutting down", { signal });
  stopScheduler();
  server.close();
  await drain(25_000);
  await closeDb();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
