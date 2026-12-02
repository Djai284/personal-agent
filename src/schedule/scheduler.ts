import { and, eq, isNotNull, lte } from "drizzle-orm";
import { placeCall, redact, sendText } from "../agentphone/client.js";
import { composeScheduled, isSkip, recordScheduled } from "../agent/run.js";
import { db } from "../db/index.js";
import { type Schedule, schedules, users } from "../db/schema.js";
import { log } from "../log.js";
import { enqueue } from "../queue.js";
import { getUser } from "../users.js";
import { nextScheduleRun } from "./time.js";

const TICK_MS = 60_000;
// A run more than this late (e.g. the service was down) is skipped, not sent
// hours after the fact. The schedule just moves on to its next time.
const MAX_LATENESS_MS = 30 * 60_000;

/**
 * Claim every due schedule and advance its next_run_at in one transaction.
 * SKIP LOCKED means two instances overlapping during a deploy never both
 * claim the same run.
 */
export async function claimDue(now: Date): Promise<Array<{ schedule: Schedule; late: boolean }>> {
  return db().transaction(async (tx) => {
    const due = await tx
      .select({ s: schedules, tz: users.timezone })
      .from(schedules)
      .innerJoin(users, eq(users.id, schedules.userId))
      .where(and(eq(schedules.enabled, true), isNotNull(schedules.nextRunAt), lte(schedules.nextRunAt, now)))
      .limit(50)
      .for("update", { skipLocked: true, of: schedules });
    const claimed: Array<{ schedule: Schedule; late: boolean }> = [];
    for (const { s, tz } of due) {
      if (s.runOn) {
        // One-off: it's done once claimed, so it doesn't linger in the profile.
        await tx.delete(schedules).where(eq(schedules.id, s.id));
      } else {
        const next = tz ? (nextScheduleRun(s, tz, now) ?? null) : null;
        await tx.update(schedules).set({ nextRunAt: next, lastRunAt: now }).where(eq(schedules.id, s.id));
      }
      const late = now.getTime() - (s.nextRunAt?.getTime() ?? now.getTime()) > MAX_LATENESS_MS;
      claimed.push({ schedule: s, late });
    }
    return claimed;
  });
}

async function runSchedule(schedule: Schedule): Promise<void> {
  const user = await getUser(schedule.userId);
  if (!user) return;
  const message = await composeScheduled(user, schedule);
  if (!message) {
    log.warn("scheduled run produced nothing", { schedule: schedule.id });
    return;
  }
  if (isSkip(message)) {
    log.info("scheduled run skipped (condition not met)", { schedule: schedule.id });
    return;
  }
  if (schedule.channel === "call") {
    const name = user.name ? ` ${user.name}` : "";
    const prompt =
      `You are${name ? `${name}'s` : " the user's"} personal agent, calling them for their "${schedule.label}". ` +
      `Deliver this naturally and conversationally:\n\n${message}\n\n` +
      (schedule.instructions ? `They asked for this call to: ${schedule.instructions}\n` : "") +
      `Answer any quick questions about it. Keep turns short. Never read code or URLs aloud. ` +
      `When they say goodbye, say one short warm line and invoke end_call in the same turn.`;
    const callId = await placeCall(user.phone, prompt, `Hey${name}, it's your ${schedule.label.toLowerCase()}.`);
    log.info("scheduled call", { who: redact(user.phone), schedule: schedule.id, placed: !!callId });
    if (callId) await recordScheduled(user.id, schedule, message);
    return;
  }
  const ok = await sendText(user.phone, message);
  log.info("scheduled text", { who: redact(user.phone), schedule: schedule.id, ok });
  if (ok) await recordScheduled(user.id, schedule, message);
}

async function tick(): Promise<void> {
  const now = new Date();
  const claimed = await claimDue(now);
  for (const { schedule, late } of claimed) {
    if (late) {
      log.warn("skipped late schedule", { schedule: schedule.id, due: schedule.nextRunAt?.toISOString() });
      continue;
    }
    // Same per-user queue as inbound texts, so a brief never interleaves with a reply.
    const user = await getUser(schedule.userId);
    void enqueue(user?.phone ?? schedule.userId, () => runSchedule(schedule));
  }
}

let timer: NodeJS.Timeout | undefined;
let running = false;

export function startScheduler(): void {
  const loop = async () => {
    if (running) return;
    running = true;
    try {
      await tick();
    } catch (err) {
      log.error("scheduler tick failed", { err: err instanceof Error ? err.stack : String(err) });
    } finally {
      running = false;
    }
  };
  // Align roughly to the top of each minute.
  setTimeout(() => {
    void loop();
    timer = setInterval(() => void loop(), TICK_MS);
  }, TICK_MS - (Date.now() % TICK_MS) + 1_000);
  log.info("scheduler started");
}

export function stopScheduler(): void {
  if (timer) clearInterval(timer);
}
