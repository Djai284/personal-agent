# AgentPhone Personal Agent

A personal agent you text like a friend. It lives on a real phone number powered by **[AgentPhone](https://agentphone.ai)**. It tracks your life, answers questions about it, and sends you the briefings, reminders and calls you ask for. Each user shapes their own agent just by texting it, and multiple users are supported.

This repo is also a worked example of building on AgentPhone. It shows one number serving many users over iMessage, SMS/RCS and WhatsApp, with signed webhooks, photos, typing indicators, tapbacks and outbound AI voice calls, all wired to a Claude tool-use loop.

📚 **AgentPhone docs:** [docs.agentphone.ai](https://docs.agentphone.ai/welcome) · [Quickstart](https://docs.agentphone.ai/quickstart) · [API reference](https://docs.agentphone.ai/api-reference)

## How it uses AgentPhone

AgentPhone handles the phone side: the number, every messaging channel, and voice. This app is just an HTTP server that receives webhooks and calls the AgentPhone REST API.

```
 texter ──iMessage/SMS/RCS/WhatsApp──▶ AgentPhone number
                                           │  signed webhook (agent.message, agent.reaction, …)
                                           ▼
                              POST /webhooks/agentphone   (this app)
                                           │  per-user queue → Claude + tools → Postgres
                                           ▼
                     AgentPhone REST API: POST /v1/messages · /v1/calls · …/typing
```

| AgentPhone feature | What this agent does with it | Code | Docs |
|---|---|---|---|
| [Agents](https://docs.agentphone.ai/documentation/guides/agents) and [phone numbers](https://docs.agentphone.ai/documentation/guides/phone-numbers) | One agent and one number serve every user. The texter's number identifies them. | `src/config.ts` (`AGENTPHONE_AGENT_ID`) | [Agents](https://docs.agentphone.ai/documentation/guides/agents), [Phone numbers](https://docs.agentphone.ai/documentation/guides/phone-numbers) |
| [Webhooks](https://docs.agentphone.ai/documentation/guides/webhooks) | Inbound messages, reactions and contact cards arrive as signed webhooks. They are verified (HMAC-SHA256 with a timestamp), deduped, and routed to a per-user queue. | `src/agentphone/webhook.ts`, `src/routes/webhooks.ts` | [Webhooks](https://docs.agentphone.ai/documentation/guides/webhooks) |
| [Messages](https://docs.agentphone.ai/documentation/guides/messages) | Replies, scheduled briefs and reminders are sent with `POST /v1/messages`. Inbound photos (`mediaUrls`) are downloaded, converted from HEIC, and shown to Claude. | `src/agentphone/client.ts` (`sendText`), `src/media.ts` | [Messages](https://docs.agentphone.ai/documentation/guides/messages) |
| [iMessage](https://docs.agentphone.ai/imessage) | Shows a typing bubble while the agent works, understands inline replies and tapbacks, and picks up the name a texter shares. Non-Apple phones fall back to SMS/RCS on the same number. | `src/agentphone/client.ts` (`showTyping`), `src/agentphone/webhook.ts` | [iMessage](https://docs.agentphone.ai/imessage), [RCS](https://docs.agentphone.ai/documentation/guides/rcs), [WhatsApp](https://docs.agentphone.ai/documentation/guides/whatsapp) |
| [Calls](https://docs.agentphone.ai/documentation/guides/calls) (inbound) | Users can call their agent. In `webhook` voice mode, each thing the caller says arrives as a voice `agent.message`. The same per-user agent and tools answer, streamed back as NDJSON with short fillers while it works. It can text links during the call and hangs up on goodbye. The transcript is saved when `agent.call_ended` arrives. | `src/routes/webhooks.ts` (`voiceTurn`), `src/agent/run.ts` (`voiceReply`) | [Calls](https://docs.agentphone.ai/documentation/guides/calls), [Webhooks](https://docs.agentphone.ai/documentation/guides/webhooks) |
| [Calls](https://docs.agentphone.ai/documentation/guides/calls) (outbound) | "Call me at 7 to wake me up", "call me now", or "call Luigi's and book a table for two at 7". `call_tool` and the scheduler place calls with `POST /v1/calls` without a `systemPrompt`, so every turn comes back to the webhook. Calls to the user get their own agent with its tools. Calls to anyone else get a separate assistant with no tools that only knows the brief, and the user is texted the result when the call ends. Capped at 10 calls to other numbers per user per day. To find a business's number (including from a Google Maps link the user texts), the agent uses `lookup_place`, which calls the Google Places API; it needs `GOOGLE_MAPS_API_KEY`. | `src/calls.ts`, `src/schedule/scheduler.ts`, `src/agent/run.ts` (`voiceReplyForOther`, `reportCall`), `src/integrations/places.ts` | [Calls](https://docs.agentphone.ai/documentation/guides/calls) |

## Run your own

1. **Get an AgentPhone account and API key.** See [Quickstart](https://docs.agentphone.ai/quickstart) and [Authentication](https://docs.agentphone.ai/authentication).
2. **Create an agent and attach a number.** See [Agents](https://docs.agentphone.ai/documentation/guides/agents) and [Phone numbers](https://docs.agentphone.ai/documentation/guides/phone-numbers). US SMS needs [registration](https://docs.agentphone.ai/sms-registration).
3. **Point the agent's webhook at your server**, `https://<your-domain>/webhooks/agentphone`, and copy the webhook secret. See [Webhooks](https://docs.agentphone.ai/documentation/guides/webhooks). Keep the agent's `voiceMode` as `webhook` (the default) so calls reach the agent too.
4. **Fill in `.env`** (see `.env.example`):

   | Variable | What it is |
   |---|---|
   | `AGENTPHONE_API_KEY` | Your AgentPhone API key |
   | `AGENTPHONE_AGENT_ID` | The agent that owns the number |
   | `AGENTPHONE_WEBHOOK_SECRET` | Used to verify webhook signatures. Required in production; unsigned webhooks are rejected. |
   | `ANTHROPIC_API_KEY` | Claude |
   | `ADMIN_PHONES` | Comma-separated E.164 numbers that get admin rights |
   | `OPEN_SIGNUPS` | `false` (default): invite-only. Admins invite numbers by texting the agent ("invite 860-555-1234"), and uninvited texters get one "private beta" reply and go on a waitlist. `true` lets anyone sign up. |
   | `DATABASE_URL` | Postgres. Leave empty locally to use embedded PGlite. |

5. **Run it** (see [Develop](#develop)), then text your number.

## What works now

- **Chat by text.** Claude (`claude-opus-5-5`) with 29 tools, plus web search and fetch. Invite-only by default: admins invite people by text (`OPEN_SIGNUPS=true` opens it to anyone). Admins come only from `ADMIN_PHONES`.
- **Onboarding.** New users are asked their name, and their timezone is inferred from their number. Nothing is scheduled by default: users set up whatever briefings or reminders they want by asking.
- **Everything is configurable by text.** Settings, standing instructions, and schedules. Schedules can be recurring or one-off ("remind me tonight at 9", "call me now"), by text or call, in the user's own wording.
- **Track anything** with *collections* of free-form JSON *entries*. Meals (photo or description, with calorie/macro estimates and clarifying questions), lifts, inventory, purchases, or anything new, with no code needed. Supports text search, and totals per local day, week, or month.
- **Photos.** iPhone HEIC/JPEG photos are converted, stored, and shown to Claude, and can be attached to entries.
- **Integrations.** Apple Health, Whoop, Gmail (read-only, several inboxes) and a Notion mirror. See [Integrations](#integrations).
- **Scheduler.** Runs every minute, claims due schedules with `SKIP LOCKED`, and handles DST and timezone changes. Scheduled messages are written by the agent using read-only tools. One-offs remove themselves after running.

See [PLAN.md](./PLAN.md) for the architecture, phases, and roadmap.

## Layout

```
src/
  index.ts              server, health check, scheduler start
  config.ts             env validation
  users.ts              user profile/settings/instructions/schedules (every query filters on user_id)
  data.ts               collections + free-form entries: log, search, totals (user-scoped)
  media.ts              inbound photo download (AgentPhone only), HEIC→JPEG, storage
  db/                   Drizzle schema + migrate-on-boot
  agent/                prompt, tools, Claude turn loop, scheduled-message writer
  agentphone/           AgentPhone webhook parsing/signature check, REST client
  integrations/         apple-health, whoop, gmail, notion, oauth (state + token helpers)
  routes/webhooks.ts    inbound AgentPhone webhooks → per-user queue → agent
  routes/public.ts      /media/:token, /ingest/apple-health/:token, /privacy
  routes/integrations.ts  OAuth start/callback per provider, Whoop webhook, pollers
  schedule/             timezone math + the 1-minute scheduler
scripts/chat.ts         local simulator (real Claude, in-memory DB)
tests/                  time math, tools, entries/totals, Apple Health, tenant isolation
```

## Integrations

| Integration | Status | How users connect | Where data goes |
|---|---|---|---|
| Apple Health | ✓ | "connect my Apple Health" → private upload URL for Health Auto Export | `health_metrics`, `workouts` |
| Whoop | ✓ | "connect my Whoop" → OAuth link | `whoop_sleep`, `whoop_recovery`, `whoop_workouts`, `whoop_cycles` (webhooks + hourly) |
| Gmail (read-only) | ✓ | "connect my Gmail" → OAuth link; repeat for more inboxes | not stored; searched on demand (`search_email`, `read_email`) |
| Notion | ✓ | "connect my Notion" → OAuth link | mirror: "Personal Agent" page, one database per collection, synced every 2 min |
| Plaid | needs keys | | |

OAuth tokens are AES-256-GCM encrypted (`TOKEN_ENCRYPTION_KEY`) and refreshed under a row lock. Client ids/secrets: `WHOOP_*`, `GOOGLE_*`, `NOTION_*` env vars.

## Develop

```bash
npm install
cp .env.example .env       # fill in values; leave DATABASE_URL empty for embedded PGlite
npm test && npm run typecheck
npm run dev
npm run chat -- "hi" "I'm Sam, Eastern"   # local simulator: real Claude, in-memory DB, prints replies instead of texting
npm run db:generate        # after changing src/db/schema.ts
```

To test real texts locally, expose `npm run dev` with a tunnel and point the AgentPhone agent's webhook at it. See AgentPhone's [testing guide](https://docs.agentphone.ai/documentation/reference/testing).

## Deploy

The service runs on Railway (project `agentphone-personal-agent`, service `app` + Postgres). Service config lives in `.railway/railway.ts` (`railway config plan` / `apply`). Deploy with `railway up`. The AgentPhone agent's webhook points at `https://<domain>/webhooks/agentphone`.
