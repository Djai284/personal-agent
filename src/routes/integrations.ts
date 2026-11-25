import { Hono } from "hono";
import { redact, sendText } from "../agentphone/client.js";
import { getConfig } from "../config.js";
import { dbReady } from "../db/index.js";
import { consumeState, peekState } from "../integrations/oauth.js";
import {
  completeWhoopConnect,
  syncWhoop,
  userForWhoopId,
  verifyWhoopSignature,
  whoopAuthorizeUrl,
  whoopUserIds,
} from "../integrations/whoop.js";
import { completeGmailConnect, gmailAuthorizeUrl } from "../integrations/gmail.js";
import { completeNotionConnect, notionAuthorizeUrl, notionUserIds, syncNotion } from "../integrations/notion.js";
import { log } from "../log.js";
import { enqueue } from "../queue.js";
import { claimEvent, getUser } from "../users.js";

export const integrationRoutes = new Hono();

const page = (title: string, body: string) =>
  `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>` +
  `<body style="font:17px/1.5 -apple-system,sans-serif;max-width:520px;margin:64px auto;padding:0 20px;text-align:center">` +
  `<h2>${title}</h2><p>${body}</p></body>`;

const DAY = 86_400_000;

/** Run a sync in the user's queue (so it never interleaves with their chat) and log the outcome. */
function queueSync(userId: string, days: number, after?: (counts: Record<string, number>) => Promise<void>) {
  void (async () => {
    const user = await getUser(userId);
    if (!user) return;
    await enqueue(user.phone, async () => {
      try {
        const counts = await syncWhoop(userId, new Date(Date.now() - days * DAY));
        log.info("whoop sync", { who: redact(user.phone), ...counts });
        await after?.(counts);
      } catch (err) {
        log.warn("whoop sync failed", { who: redact(user.phone), err: String(err).slice(0, 300) });
      }
    });
  })();
}

// The link texted to the user. Validates the state first so an expired link
// gets a clear message instead of a confusing Whoop error.
integrationRoutes.get("/oauth/whoop/start", async (c) => {
  const state = c.req.query("state") ?? "";
  if (!dbReady() || !(await peekState(state, "whoop"))) {
    return c.html(page("Link expired", "Ask your agent to connect Whoop again for a fresh link."), 400);
  }
  return c.redirect(whoopAuthorizeUrl(state));
});

integrationRoutes.get("/oauth/whoop/callback", async (c) => {
  const { code, state, error } = c.req.query();
  if (error) return c.html(page("Whoop not connected", "No problem. You can try again any time by asking your agent."));
  const userId = state ? await consumeState(state, "whoop") : undefined;
  if (!userId || !code) return c.html(page("Link expired", "Ask your agent to connect Whoop again for a fresh link."), 400);
  try {
    await completeWhoopConnect(userId, code);
  } catch (err) {
    log.error("whoop connect failed", { err: String(err).slice(0, 300) });
    return c.html(page("Something went wrong", "Whoop didn't finish connecting. Ask your agent for a new link and try again."), 500);
  }
  // Backfill 30 days, then tell them by text.
  queueSync(userId, 30, async (n) => {
    const user = await getUser(userId);
    if (!user) return;
    await sendText(
      user.phone,
      `Whoop is connected. I pulled the last 30 days: ${n.sleep ?? 0} sleeps, ${n.recovery ?? 0} recoveries, ${n.workouts ?? 0} workouts and ${n.cycles ?? 0} days of strain. New data will keep syncing automatically.`,
    );
  });
  return c.html(page("Whoop connected ✓", "You can close this page. Your agent will text you once your data is in."));
});

/** Whoop says something changed; re-sync the last few days for that user. */
integrationRoutes.post("/webhooks/whoop", async (c) => {
  const raw = await c.req.text();
  const ok = verifyWhoopSignature(
    raw,
    c.req.header("x-whoop-signature"),
    c.req.header("x-whoop-signature-timestamp"),
    getConfig().WHOOP_CLIENT_SECRET,
  );
  if (!ok) return c.json({ error: "bad signature" }, 401);
  if (!dbReady()) return c.json({ error: "unavailable" }, 503);
  let ev: { user_id?: number | string; type?: string; trace_id?: string };
  try {
    ev = JSON.parse(raw);
  } catch {
    return c.json({ error: "invalid json" }, 400);
  }
  if (ev.trace_id && !(await claimEvent(`whoop:${ev.trace_id}`))) return c.json({ ok: true, duplicate: true });
  const userId = ev.user_id !== undefined ? await userForWhoopId(ev.user_id) : undefined;
  if (userId) queueSync(userId, 3);
  return c.json({ ok: true });
});

/** Backstop for missed webhooks; also keeps refresh tokens rotating. */
export function startWhoopPoller(): void {
  const run = async () => {
    try {
      for (const userId of await whoopUserIds()) queueSync(userId, 2);
    } catch (err) {
      log.warn("whoop poll failed", { err: String(err).slice(0, 200) });
    }
  };
  setInterval(() => void run(), 60 * 60_000);
}

// ---------------- Gmail ----------------

integrationRoutes.get("/oauth/google/start", async (c) => {
  const state = c.req.query("state") ?? "";
  if (!dbReady() || !(await peekState(state, "gmail"))) {
    return c.html(page("Link expired", "Ask your agent to connect Gmail again for a fresh link."), 400);
  }
  return c.redirect(gmailAuthorizeUrl(state));
});

integrationRoutes.get("/oauth/google/callback", async (c) => {
  const { code, state, error } = c.req.query();
  if (error) return c.html(page("Gmail not connected", "No problem. You can try again any time by asking your agent."));
  const userId = state ? await consumeState(state, "gmail") : undefined;
  if (!userId || !code) return c.html(page("Link expired", "Ask your agent to connect Gmail again for a fresh link."), 400);
  let email: string;
  try {
    email = await completeGmailConnect(userId, code);
  } catch (err) {
    log.error("gmail connect failed", { err: String(err).slice(0, 300) });
    return c.html(page("Something went wrong", "Gmail didn't finish connecting. Ask your agent for a new link and try again."), 500);
  }
  void (async () => {
    const user = await getUser(userId);
    if (user) {
      await sendText(
        user.phone,
        `${email} is connected (read-only). I'll look for action items in it for your briefs, and you can ask me about your email anytime.`,
      );
    }
  })();
  return c.html(page("Gmail connected ✓", `${email} is linked. You can close this page.`));
});

// ---------------- Notion ----------------

function queueNotion(userId: string, after?: (pushed: number) => Promise<void>) {
  void (async () => {
    try {
      const pushed = await syncNotion(userId);
      if (pushed) log.info("notion sync", { pushed });
      await after?.(pushed);
    } catch (err) {
      const cause = err instanceof Error && err.cause ? String(err.cause) : "";
      log.warn("notion sync failed", { err: String(err).slice(-300), cause: cause.slice(0, 300) });
    }
  })();
}

integrationRoutes.get("/oauth/notion/start", async (c) => {
  const state = c.req.query("state") ?? "";
  if (!dbReady() || !(await peekState(state, "notion"))) {
    return c.html(page("Link expired", "Ask your agent to connect Notion again for a fresh link."), 400);
  }
  return c.redirect(notionAuthorizeUrl(state));
});

integrationRoutes.get("/oauth/notion/callback", async (c) => {
  const { code, state, error } = c.req.query();
  if (error) return c.html(page("Notion not connected", "No problem. You can try again any time by asking your agent."));
  const userId = state ? await consumeState(state, "notion") : undefined;
  if (!userId || !code) return c.html(page("Link expired", "Ask your agent to connect Notion again for a fresh link."), 400);
  let root: { url?: string | undefined };
  try {
    root = await completeNotionConnect(userId, code);
  } catch (err) {
    log.error("notion connect failed", { err: String(err).slice(0, 300) });
    return c.html(
      page("Something went wrong", "Notion didn't finish connecting. If you chose specific pages, share at least one, then ask your agent for a new link."),
      500,
    );
  }
  // Confirm right away; the first copy can take a few minutes and must not block (or swallow) this.
  void (async () => {
    const user = await getUser(userId);
    if (user) {
      await sendText(
        user.phone,
        `Notion is connected. I'm setting up a "Personal Agent" page with a database for each thing you track; it'll fill in over the next few minutes.${root.url ? ` ${root.url}` : ""}`,
      );
    }
  })();
  queueNotion(userId);
  return c.html(page("Notion connected ✓", "You can close this page. Look for the “Personal Agent” page in your Notion."));
});

/** Push changes to Notion every couple of minutes. */
export function startNotionPoller(): void {
  setInterval(() => {
    void (async () => {
      try {
        for (const userId of await notionUserIds()) queueNotion(userId);
      } catch (err) {
        log.warn("notion poll failed", { err: String(err).slice(0, 200) });
      }
    })();
  }, 2 * 60_000);
}
