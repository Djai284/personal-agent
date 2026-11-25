import { randomInt } from "node:crypto";
import { and, eq, gt, lt } from "drizzle-orm";
import { db } from "../db/index.js";
import { oauthStates } from "../db/schema.js";

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
const TTL_MS = 30 * 60_000;

/**
 * A short-lived OAuth `state` tying the provider's callback back to the user
 * who asked to connect. 8 characters because Whoop requires exactly that.
 */
export async function createState(userId: string, provider: string): Promise<string> {
  await db().delete(oauthStates).where(lt(oauthStates.expiresAt, new Date()));
  const state = Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
  await db().insert(oauthStates).values({ state, userId, provider, expiresAt: new Date(Date.now() + TTL_MS) });
  return state;
}

/** Look up a pending state (still valid) without consuming it. */
export async function peekState(state: string, provider: string): Promise<string | undefined> {
  const [r] = await db()
    .select({ userId: oauthStates.userId })
    .from(oauthStates)
    .where(and(eq(oauthStates.state, state), eq(oauthStates.provider, provider), gt(oauthStates.expiresAt, new Date())))
    .limit(1);
  return r?.userId;
}

/** Single use: returns the user and deletes the state. */
export async function consumeState(state: string, provider: string): Promise<string | undefined> {
  const r = await db()
    .delete(oauthStates)
    .where(and(eq(oauthStates.state, state), eq(oauthStates.provider, provider), gt(oauthStates.expiresAt, new Date())))
    .returning({ userId: oauthStates.userId });
  return r[0]?.userId;
}
