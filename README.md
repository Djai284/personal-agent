# AgentPhone Personal Agent

A personal agent on an AgentPhone number. It tracks your life and sends you the briefings and reminders you ask for. Each user shapes their own agent just by texting it. Multiple users are supported.

See [PLAN.md](./PLAN.md) for the architecture, phases, and roadmap.

## What works now

- **Chat by text** (Claude `claude-opus-5-5` with 15 tools). Anyone can text the number (`OPEN_SIGNUPS`, default on). Admins come only from `ADMIN_PHONES`.
- **Onboarding.** New users are asked their name, and their timezone is inferred from their number. Nothing is scheduled by default: users set up whatever briefings or reminders they want by asking.
- **Everything is configurable by text.** Settings, standing instructions, and schedules (text or call, any time or days, the user's own wording).
- **Track anything** with *collections* of free-form JSON *entries*. Meals (photo or description, with calorie/macro estimates and clarifying questions), lifts, inventory, purchases, or anything new, with no code needed. Supports text search, and totals per local day, week, or month.
- **Photos.** iPhone HEIC/JPEG photos are converted, stored, and shown to Claude, and can be attached to entries.
- **Apple Health.** "Connect my Apple Health" gives a private upload URL for the Health Auto Export app. Metrics and workouts become entries and are deduped across syncs.
- **Scheduler.** Runs every minute, claims due schedules with `SKIP LOCKED`, and handles DST and timezone changes. Brief writers can look up data with read-only tools.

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
  agentphone/           webhook parsing/signature check, REST client
  integrations/         apple-health, whoop, gmail, notion, oauth (state + token helpers)
  routes/webhooks.ts    inbound messages → per-user queue → agent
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
npm run chat -- "hi" "I'm Sam, Eastern"   # local simulator: real Claude, in-memory DB, prints replies
npm run db:generate        # after changing src/db/schema.ts
```

## Deploy

The service runs on Railway (personal workspace, project `agentphone-personal-agent`, service `app` + Postgres). Service config lives in `.railway/railway.ts` (`railway config plan` / `apply`). Deploy with `railway up`. The AgentPhone agent's webhook points at `https://<domain>/webhooks/agentphone`.
