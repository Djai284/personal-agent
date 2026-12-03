import type { BetaMessageParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { sql } from "drizzle-orm";
import {
  boolean,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const bytea = customType<{ data: Buffer }>({ dataType: () => "bytea" });

/**
 * Multi-user from day one: every user-owned table carries user_id, and all
 * access goes through functions that take a userId (see src/users.ts).
 */
export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  phone: text("phone").notNull().unique(),
  name: text("name"),
  // IANA zone, e.g. America/New_York. Null until the user tells us.
  timezone: text("timezone"),
  isAdmin: boolean("is_admin").notNull().default(false),
  // Chat transcript replayed to Claude (trimmed in chunks; facts live in tables).
  history: jsonb("history").$type<BetaMessageParam[]>().notNull().default(sql`'[]'::jsonb`),
  lastChannel: text("last_channel"),
  conversationId: text("conversation_id"),
  // When they last texted us, so scheduled runs can check "if I haven't replied".
  lastInboundAt: timestamp("last_inbound_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  onboardedAt: timestamp("onboarded_at", { withTimezone: true }),
});

/** Free-form per-user settings: targets, routines, preferences. */
export const userSettings = pgTable(
  "user_settings",
  {
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    value: jsonb("value").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.key] })],
);

/**
 * How the user wants their agent to behave, in their own words.
 * scope: "global" | "schedule:<id>" | "module:<name>" | "integration:<name>"
 */
export const userInstructions = pgTable(
  "user_instructions",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    scope: text("scope").notNull().default("global"),
    text: text("text").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("user_instructions_user_idx").on(t.userId)],
);

/** Briefings and reminders. Times are local to the user's timezone. */
export const schedules = pgTable(
  "schedules",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    // free-form tag, e.g. brief | reminder | check_in
    kind: text("kind").notNull(),
    label: text("label").notNull(),
    // "HH:MM", 24h, in the user's timezone
    localTime: text("local_time").notNull(),
    // 0 = Sunday … 6 = Saturday
    days: integer("days").array().notNull().default(sql`'{0,1,2,3,4,5,6}'::int[]`),
    // One-off: the local "YYYY-MM-DD" it runs on (days is ignored). Null = recurring.
    runOn: text("run_on"),
    // text | call
    channel: text("channel").notNull().default("text"),
    // What the user asked this schedule to do, in their words.
    instructions: text("instructions").notNull().default(""),
    enabled: boolean("enabled").notNull().default(true),
    nextRunAt: timestamp("next_run_at", { withTimezone: true }),
    lastRunAt: timestamp("last_run_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("schedules_user_idx").on(t.userId),
    index("schedules_due_idx").on(t.nextRunAt),
  ],
);

/**
 * Anything a user tracks: meals, lifts, inventory, supplements… Created on
 * the fly by the agent. Deliberately loose: `fields` is a hint for the agent
 * (not enforced), `settings` holds targets and display preferences.
 */
export const collections = pgTable(
  "collections",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    // snake_case, unique per user, e.g. "meals"
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    fields: jsonb("fields").$type<Record<string, string>>().notNull().default(sql`'{}'::jsonb`),
    settings: jsonb("settings").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    archived: boolean("archived").notNull().default(false),
    // Integration bookkeeping (e.g. the Notion database for this collection). Never shown to Claude.
    refs: jsonb("refs").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("collections_user_name_uq").on(t.userId, t.name)],
);

/** One logged thing. `data` is free-form JSON; integrations dedupe on external_id. */
export const entries = pgTable(
  "entries",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    collectionId: integer("collection_id").notNull().references(() => collections.id, { onDelete: "cascade" }),
    data: jsonb("data").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    note: text("note").notNull().default(""),
    // When it happened (a meal, a lift, a purchase), not when it was logged.
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
    // Our /media URLs (photos of meals, items, receipts).
    media: jsonb("media").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    // chat | apple_health | whoop | plaid | …
    source: text("source").notNull().default("chat"),
    externalId: text("external_id"),
    // Integration bookkeeping (e.g. the Notion page mirroring this entry). Never shown to Claude.
    refs: jsonb("refs").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("entries_user_coll_time_idx").on(t.userId, t.collectionId, t.occurredAt),
    index("entries_user_updated_idx").on(t.userId, t.updatedAt),
    uniqueIndex("entries_external_uq").on(t.userId, t.source, t.externalId),
  ],
);

/** Photos users send, stored so they can be replayed to Claude and linked from entries. */
export const media = pgTable(
  "media",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    // Unguessable; the public URL is /media/<token>.
    token: text("token").notNull().unique(),
    contentType: text("content_type").notNull(),
    bytes: bytea("bytes").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("media_user_idx").on(t.userId)],
);

/**
 * A user's link to an outside service. `secret` is the per-user ingest token
 * (Apple Health) or encrypted OAuth tokens (Whoop, Plaid, Notion, Gmail).
 */
export const connections = pgTable(
  "connections",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    secret: text("secret").notNull(),
    data: jsonb("data").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    lastSyncAt: timestamp("last_sync_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("connections_user_provider_uq").on(t.userId, t.provider), uniqueIndex("connections_secret_uq").on(t.secret)],
);

/** Pending OAuth handshakes: the link we text the user → the provider's callback. */
export const oauthStates = pgTable("oauth_states", {
  state: text("state").primaryKey(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  provider: text("provider").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

/**
 * Calls the agent placed (to the user, or to someone else for them). Voice
 * webhooks look the call up by id to know whose call it is and what it's for.
 */
export const calls = pgTable(
  "calls",
  {
    // AgentPhone's call id.
    id: text("id").primaryKey(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    toNumber: text("to_number").notNull(),
    // self: calling the user. other: calling someone else on their behalf.
    target: text("target").notNull(),
    // Who's being called, e.g. "Luigi's" (empty when calling the user).
    toName: text("to_name").notNull().default(""),
    // What the call is for and what may be shared, in the agent's words.
    purpose: text("purpose").notNull().default(""),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("calls_user_time_idx").on(t.userId, t.createdAt)],
);

/** Webhook dedupe: AgentPhone retries, a retry must not run a turn twice. */
/** Numbers an admin has invited to the beta (when OPEN_SIGNUPS is off). */
export const invites = pgTable("invites", {
  phone: text("phone").primaryKey(),
  invitedBy: uuid("invited_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Uninvited numbers that texted in; each gets one "private beta" reply. */
export const waitlist = pgTable("waitlist", {
  phone: text("phone").primaryKey(),
  firstMessage: text("first_message").notNull().default(""),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const processedEvents = pgTable("processed_events", {
  id: text("id").primaryKey(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export type User = typeof users.$inferSelect;
export type Schedule = typeof schedules.$inferSelect;
export type Instruction = typeof userInstructions.$inferSelect;
export type Collection = typeof collections.$inferSelect;
export type Entry = typeof entries.$inferSelect;
export type Call = typeof calls.$inferSelect;
