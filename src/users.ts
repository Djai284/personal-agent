import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { db } from "./db/index.js";
import {
  processedEvents,
  schedules,
  type Schedule,
  type User,
  userInstructions,
  userSettings,
  users,
} from "./db/schema.js";
import { nextRun } from "./schedule/time.js";

/**
 * All user data access. Every function that reads or writes user-owned rows
 * takes the userId and filters on it, so one user can never see another's data.
 */

export async function findUserByPhone(phone: string): Promise<User | undefined> {
  const [u] = await db().select().from(users).where(eq(users.phone, phone)).limit(1);
  return u;
}

/** Make users.is_admin match ADMIN_PHONES exactly (run on boot). */
export async function syncAdmins(adminPhones: Set<string>): Promise<void> {
  const phones = [...adminPhones];
  await db()
    .update(users)
    .set({ isAdmin: phones.length ? inArray(users.phone, phones) : sql`false` });
}

export async function createUser(phone: string, isAdmin: boolean): Promise<User> {
  const [u] = await db()
    .insert(users)
    .values({ phone, isAdmin })
    .onConflictDoUpdate({ target: users.phone, set: { phone } })
    .returning();
  return u!;
}

export async function updateUser(
  userId: string,
  patch: Partial<Pick<User, "name" | "timezone" | "history" | "lastChannel" | "conversationId" | "onboardedAt" | "isAdmin">>,
): Promise<void> {
  await db().update(users).set(patch).where(eq(users.id, userId));
}

/**
 * Delete a user and everything they own (every user table cascades from
 * users). Returns false if they were already gone.
 */
export async function deleteUserData(userId: string): Promise<boolean> {
  const r = await db().delete(users).where(eq(users.id, userId)).returning({ id: users.id });
  return r.length > 0;
}

export async function getUser(userId: string): Promise<User | undefined> {
  const [u] = await db().select().from(users).where(eq(users.id, userId)).limit(1);
  return u;
}

// ---- settings ----

export async function getSettings(userId: string): Promise<Record<string, unknown>> {
  const rows = await db().select().from(userSettings).where(eq(userSettings.userId, userId));
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

export async function setSetting(userId: string, key: string, value: unknown): Promise<void> {
  await db()
    .insert(userSettings)
    .values({ userId, key, value })
    .onConflictDoUpdate({ target: [userSettings.userId, userSettings.key], set: { value, updatedAt: new Date() } });
}

export async function deleteSetting(userId: string, key: string): Promise<boolean> {
  const r = await db()
    .delete(userSettings)
    .where(and(eq(userSettings.userId, userId), eq(userSettings.key, key)))
    .returning({ key: userSettings.key });
  return r.length > 0;
}

// ---- instructions ----

export async function listInstructions(userId: string) {
  return db().select().from(userInstructions).where(eq(userInstructions.userId, userId)).orderBy(asc(userInstructions.id));
}

export async function addInstruction(userId: string, scope: string, text: string) {
  const [r] = await db().insert(userInstructions).values({ userId, scope, text }).returning();
  return r!;
}

export async function removeInstruction(userId: string, id: number): Promise<boolean> {
  const r = await db()
    .delete(userInstructions)
    .where(and(eq(userInstructions.userId, userId), eq(userInstructions.id, id)))
    .returning({ id: userInstructions.id });
  return r.length > 0;
}

// ---- schedules ----

export async function listSchedules(userId: string): Promise<Schedule[]> {
  return db().select().from(schedules).where(eq(schedules.userId, userId)).orderBy(asc(schedules.id));
}

export interface ScheduleInput {
  kind: string;
  label: string;
  localTime: string;
  days: number[];
  channel: "text" | "call";
  instructions: string;
  enabled: boolean;
}

export async function createSchedule(userId: string, tz: string, input: ScheduleInput): Promise<Schedule> {
  const nextRunAt = input.enabled ? (nextRun(input.localTime, input.days, tz, new Date()) ?? null) : null;
  const [r] = await db().insert(schedules).values({ userId, ...input, nextRunAt }).returning();
  return r!;
}

export async function updateSchedule(
  userId: string,
  tz: string,
  id: number,
  patch: Partial<ScheduleInput>,
): Promise<Schedule | undefined> {
  const [cur] = await db()
    .select()
    .from(schedules)
    .where(and(eq(schedules.userId, userId), eq(schedules.id, id)))
    .limit(1);
  if (!cur) return undefined;
  const merged = { ...cur, ...patch };
  const nextRunAt = merged.enabled ? (nextRun(merged.localTime, merged.days, tz, new Date()) ?? null) : null;
  const [r] = await db()
    .update(schedules)
    .set({ ...patch, nextRunAt })
    .where(and(eq(schedules.userId, userId), eq(schedules.id, id)))
    .returning();
  return r;
}

export async function deleteSchedule(userId: string, id: number): Promise<boolean> {
  const r = await db()
    .delete(schedules)
    .where(and(eq(schedules.userId, userId), eq(schedules.id, id)))
    .returning({ id: schedules.id });
  return r.length > 0;
}

/** After a timezone change every schedule keeps its local time, so recompute. */
export async function rescheduleAll(userId: string, tz: string): Promise<void> {
  for (const s of await listSchedules(userId)) {
    const nextRunAt = s.enabled ? (nextRun(s.localTime, s.days, tz, new Date()) ?? null) : null;
    await db().update(schedules).set({ nextRunAt }).where(and(eq(schedules.userId, userId), eq(schedules.id, s.id)));
  }
}

/** Default briefs for a newly onboarded user: 07:00 and 19:00 by text. */
export async function createDefaultSchedules(userId: string, tz: string): Promise<void> {
  if ((await listSchedules(userId)).length) return;
  const every = [0, 1, 2, 3, 4, 5, 6];
  await createSchedule(userId, tz, {
    kind: "morning_brief",
    label: "Morning brief",
    localTime: "07:00",
    days: every,
    channel: "text",
    instructions: "",
    enabled: true,
  });
  await createSchedule(userId, tz, {
    kind: "night_report",
    label: "Night report",
    localTime: "19:00",
    days: every,
    channel: "text",
    instructions: "",
    enabled: true,
  });
}

// ---- webhook dedupe ----

/** True the first time an id is seen. */
export async function claimEvent(id: string): Promise<boolean> {
  const r = await db().insert(processedEvents).values({ id }).onConflictDoNothing().returning({ id: processedEvents.id });
  return r.length > 0;
}
