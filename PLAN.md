# AgentPhone Personal Agent — Plan

A personal agent you reach by text (iMessage/SMS) or phone call. It logs and tracks your life, sends scheduled briefings, and can propose changes to its own code.

**Built for many users from day one.** Jai is user #1, but nothing about any one person is hardcoded. Timezones, briefing times, delivery method, nutrition targets, and which trackers are on are all per-user data. Users set them by talking to the agent.

## Core principle: the user shapes their agent

Each user's agent becomes whatever that user asks it to be, so no two agents need to look alike.

- **No imposed behavior.** We don't ship opinionated extras like wake-up challenges, retry rules, nags, or default trackers. A feature does the simplest version of what was asked, and anything more comes from the user's own words.
- **Instructions are first-class data.** Anything a user tells the agent about *how* to behave ("keep briefs to 3 bullets", "quiz me before you hang up", "never mention my balance before noon") is saved as a per-user instruction. It's scoped either globally or to one schedule, module, or integration, and injected into the prompt wherever that scope applies.
- **Everything is opt-in.** Integrations, trackers, and reminders turn on when the user asks for them. The only default is the morning and night brief, sent by text.
- **Users can see and edit everything.** "What have I told you to do?" lists their instructions and settings. "Forget that" removes one.

## Is this doable?

Yes. Each piece has a working API today, and the stack matches `holiday-postcards` (Hono + Drizzle + Anthropic SDK + the `agentphone` SDK, deployed on Railway).

| Risk | Why | Mitigation |
|---|---|---|
| **Apple Health / Fitness** | Apple has no server API. The data lives only on the iPhone. | Each user installs an iOS Shortcut or the *Health Auto Export* app, which POSTs to `/ingest/health/<per-user token>`. |
| **Gmail for other users** | `gmail.readonly` is a *restricted* Google scope. Personal use and up to 100 test users are fine. Going fully public needs Google verification plus a yearly CASA security assessment. | Start in "testing" mode. Budget for verification before a public launch. |
| **Plaid in production** | Sandbox is free. Real bank data needs Plaid production approval and is billed per connected account. | Build on sandbox now and apply for production in parallel. TD Bank, Capital One, and Robinhood are all on Plaid. |
| **Self-modifying code** | With many users, a code change affects everyone. | Per-user customization is data, not code (see §6). Code changes go through PRs that an **admin** approves. |
| **Sensitive data** | Finances, health, and mail for multiple people. | Every row is scoped by `user_id`. Tokens are encrypted at rest, webhook signatures are verified, and finance data never goes to Notion. |

## 1. Architecture

```
 Users (iMessage / SMS / call)
        │
 AgentPhone number(s)  ── v1: one shared number, users identified by their phone
        │ webhook (signed)
        ▼
 ┌──────────── Hono server (Railway) ─────────────┐
 │  /webhooks/agentphone   inbound msgs + voice    │
 │  /ingest/health/:token  Apple Health exports    │
 │  /webhooks/whoop, /webhooks/plaid               │
 │  /oauth/*  /link/plaid  short-lived signed links│
 │                                                 │
 │  Agent core: Claude + tool use, per-user context│
 │  Scheduler: 1-min tick → runs due per-user jobs │
 └───────┬───────────────────────┬────────────────┘
         ▼                       ▼
   Postgres (source of truth)   Each user's own Notion (one-way mirror)
```

**Identity.** v1 identifies users by the phone number they text from. Later, each user can get a dedicated AgentPhone number (one agent per user) for a more personal feel.

**Postgres is the source of truth and Notion is a mirror.** Notion's API is rate-limited to about 3 requests per second and can't do aggregates, so it works well for viewing data but poorly as the main database. Each user connects **their own** Notion through a public OAuth integration. On connect, the agent creates its databases under a page the user picks.

## 2. Per-user settings: data, not code

```
users(id, phone, name, timezone, created_at, onboarded_at)
user_settings(user_id, key, value jsonb)      -- targets, routines, prefs
user_instructions(id, user_id, scope, text, created_at)
   scope:   global | schedule:<id> | module:<name> | integration:<name>
schedules(id, user_id, kind, local_time, days, channel, instructions, enabled, next_run_at)
   kind:    morning_brief | night_report | reminder | custom
   channel: text | call
   instructions: free text from the user, e.g. "ask me a riddle before reading the brief"
connections(user_id, provider, encrypted_tokens, status)   -- gmail, whoop, plaid, notion
```

The agent gets tools like `update_schedule`, `set_setting`, and `get_settings`. So all of these just work:

- "Move my morning brief to 6:30" → updates `schedules.local_time` and recomputes `next_run_at` in the user's timezone.
- "I moved to Pacific time" → updates `users.timezone`, and every schedule shifts with it.
- "Call me for my morning brief instead" → sets `channel = call`.
- "Stop the water reminders on weekends" → sets `days = Mon–Fri`.

**No defaults for new users.** Nobody gets automatic messages until they ask for them. Briefings, reminders and their times, days, channel and content are all created by the user through the agent's schedule tools.

**Scheduler.** It ticks once a minute and runs schedules where `next_run_at <= now`. It claims each one with `SELECT … FOR UPDATE SKIP LOCKED`, so a deploy or a second instance never double-sends. Then it sets the next run. DST is handled because times are stored in local time and converted with the user's IANA zone.

## 3. Onboarding (any new user)

On their first text, the agent:

1. Introduces itself and asks for their name and timezone.
2. Says that they can set up briefings or reminders, and change anything else, just by asking. Nothing is scheduled until they do.
3. Briefly says what it *can* connect to, but doesn't push. When the user asks for an integration, the agent sends a signed, expiring setup link.

**Goals are asked for when they're needed, not upfront.** When a user says "help me track my fitness", the agent asks their goal (cut, bulk, maintain), current weight, and calorie and protein targets. It can offer to suggest targets from their weight and goal. The answers are saved as settings and can be changed any time ("bump my protein to 180").

## 4. Modules (how features are added and removed)

Every built-in domain is a self-contained module under `src/modules/<name>/`:

```ts
export default defineModule({
  name: "meals",
  schema: [mealsTable],                 // Drizzle tables (all keyed by user_id)
  tools: [logMeal, getNutritionToday],  // Claude tools
  settings: { calorieTarget: z.number().optional(), proteinTarget: z.number().optional() },
  notion: { database: "Meals", map: row => ({...}) },
  briefings: { morning?: fn, night?: fn },  // sections contributed to reports
  scheduleKinds?: ["water"],
});
```

A user turns modules on and off by asking ("stop tracking water"). Removing a module from the codebase means deleting its folder.

Built-in modules: `meals`, `lifts`, `water`, `possessions`, `purchases`, `finances`, `sleep_recovery` (Whoop), `health_vitals` (Apple Health), `inbox` (personal Gmail, more than one inbox allowed), `routines`, `action_items`. All modules are opt-in per user.

**Custom trackers (no code).** When a user says "track my supplements" or "track books I read", the agent defines a tracker as data: a name, typed fields (JSON Schema), an optional daily target, and whether it appears in briefings. Its entries go in a generic `custom_entries` table and are mirrored to a new Notion database. Most "track X" requests are handled this way, so they never need a deploy.

## 5. Key flows

**Meal logging.** The user sends a photo or a description. Claude vision identifies the items and asks about portions it can't tell ("about how many oz of chicken?"). It estimates calories and protein, grounded in USDA FoodData Central. It saves the meal, then replies with the totals and progress against *that user's* targets, if they've set any.

**Example: morning brief (user-created).** Whoop sleep and recovery, action items from their personal Gmail inboxes, their morning routine checklist, and a breakfast nudge based on protein so far.

**Example: night report (user-created).** Health vitals (strain, steps, calories and protein vs. target), financial vitals (today's spend, notable transactions, balances, budget pace), open action items (what's done and what's still pending), and their night routine. *Your original separate 7 PM action-item rundown is merged into this report, since both now run at 7 PM.*

**Reminders (e.g. water).** These are just `reminder` schedules the user creates in their own words, like "remind me to drink water every 2 hours from 9 to 9, skip it if I've logged some recently". The frequency, hours, and skip rules come from what they asked for.

**Finance assistant.** The user links accounts through Plaid Link (TD Bank, Capital One, and Robinhood for the first user). The agent syncs transactions (`/transactions/sync`), balances, and Robinhood holdings (`/investments`), and auto-categorizes spending. Then users can just ask:
- "How much did I spend on food this month vs. last?"
- "What subscriptions am I paying for?"
- "Can I afford a $400 purchase this week?"

It also flags unusual charges in the night report. Logged `purchases` are matched to their card transactions.

**Ask about yourself.** "What did I bench last Tuesday?" or "do I own an HDMI cable?" Each module exposes read-only query tools, all scoped to the asking user.

## 6. Called briefs and wake-up calls

If a user says "call me for my morning brief", the brief's `channel` switches to `call`. At the scheduled time, the agent places one simple call (`POST /v1/calls`) with the brief pre-rendered into the prompt. That's all it does by default.

Anything beyond that comes from the user. Examples:
- "Keep calling until I pick up."
- "Make me answer a math question so I know I'm awake."
- "If I miss it, just text me."

These are saved as the schedule's `instructions`. Rules like retries and fallbacks become fields the agent sets from the user's words. Call outcomes are stored in `call_attempts`, so the agent can follow any rule that depends on whether the call was answered.

## 7. Voice

Use **webhook** voice mode, so calls go through the same agent core and per-user tools as texts. For outbound calls (wake calls and called briefings), the server places the call with context pre-rendered into the prompt.

## 8. Self-improvement

There are two levels, because there are many users:

| | What | Who approves | Ships how |
|---|---|---|---|
| **Per-user** | Custom trackers, settings, routines, schedules | Nobody (it's the user's own data) | Instantly, no deploy |
| **Codebase** | New built-in modules, integrations, bug fixes, prompt and tool improvements | An **admin** (Jai) by text | PR → CI → merge → Railway deploy |

**The code loop:**
1. **Trigger.** An admin request, or repeated failures and "I can't do that yet" moments, aggregated across all users.
2. **Work.** The Claude Agent SDK runs in a sandbox on a new branch and writes the code plus tests.
3. **Gate.** CI runs typecheck, vitest, and migrations against a throwaway Postgres. It also runs a multi-user eval suite: replayed conversations with expected tool calls, plus a **tenant-isolation test** that fails if any query can read another user's rows.
4. **Approve.** The agent texts the admin a summary and the PR link, and "ship it" merges.
5. **Rollback.** "Roll back" reverts the merge commit.

**Guardrails.** Migrations can only add things. Changes can't touch `src/core/{auth,security,tenancy}` or the CI config. The GitHub token is scoped to this one repo.

## 9. Security

- Every table has `user_id`, and every query goes through a tenant-scoped repository layer. The isolation test in CI enforces this.
- An unknown phone number starts onboarding, and a user can only ever read their own data.
- OAuth and Plaid tokens are AES-GCM encrypted, with the key in a Railway env var.
- AgentPhone, Plaid, and Whoop webhook signatures are verified.
- Notion gets summaries only: no account numbers and no raw financial data.
- A per-user "delete all my data" command (needed for multiple users anyway).
- **Rotate the AgentPhone API key** that was pasted into chat.

## 10. Phases

Integration priority: **health and finance first**. Personal inventory cataloging comes after that, and everything else is added per user when they ask for it.

| Phase | Scope | Done when |
|---|---|---|
| **0. Skeleton** | Hono, Postgres, AgentPhone webhook, `users`, onboarding, Claude chat loop with per-user memory, Railway deploy | A new phone texts in, gets onboarded, and chats |
| **1. Personalization + scheduler** | `user_settings`, `user_instructions`, `schedules`, 1-min scheduler, morning and night briefs (text), change anything by text | "Move my brief to 6:30" and "keep it to 3 bullets" both stick |
| **2. Health** | Whoop OAuth + webhooks, Apple Health ingest, `meals` (photo + clarifying questions), `lifts`, user-defined fitness goals and targets | The morning brief has real sleep and recovery data, and a meal photo is logged with calories and protein |
| **3. Finance** | Plaid Link (TD Bank, Capital One, Robinhood), transactions, balances, investments, categorization, finance Q&A | The night report shows today's spend and balances, and "what did I spend on food this month?" works |
| **4. Notion mirror + custom trackers** | Per-user Notion OAuth, mirroring for health and finance summaries, trackers defined as data | Logged data appears in the user's Notion |
| **5. Personal inventory** | `possessions` + `purchases` catalog (photo, description, receipt, linked Plaid transaction), "do I own X?" | "Log this" plus a photo of an item lands in the catalog and in Notion |
| **6. Voice** | Webhook voice mode, called briefs that follow the user's instructions | "Call me at 7 for my brief" works |
| **7. Self-improvement** | Admin PR loop, eval and isolation suites, text-to-approve, rollback | An admin request becomes a merged module |
| **Later, per user** | Gmail, Slack, and any other integration a user asks for | |
