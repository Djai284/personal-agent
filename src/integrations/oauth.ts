import { randomInt } from "node:crypto";
import { and, eq, gt, lt } from "drizzle-orm";
import { db } from "../db/index.js";
import { connections, oauthStates } from "../db/schema.js";
import { decryptJson, encryptJson } from "../crypto.js";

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

export interface StoredTokens {
  access_token: string;
  refresh_token?: string | undefined;
  /** epoch ms; absent = doesn't expire on a schedule (refresh on 401). */
  expires_at?: number | undefined;
}

/**
 * A usable access token for one connection row, refreshing when it expires
 * within 5 minutes (or when `force`, e.g. after a 401). The row is locked
 * while refreshing, since providers rotate refresh tokens.
 */
export async function accessTokenFor(
  userId: string,
  provider: string,
  refresh: (t: StoredTokens) => Promise<StoredTokens>,
  force = false,
): Promise<string> {
  return db().transaction(async (tx) => {
    const [c] = await tx
      .select()
      .from(connections)
      .where(and(eq(connections.userId, userId), eq(connections.provider, provider)))
      .for("update");
    if (!c) throw new Error(`${provider} not connected`);
    const t = decryptJson<StoredTokens>(c.secret);
    const fresh = !t.expires_at || t.expires_at - Date.now() > 5 * 60_000;
    if (fresh && !force) return t.access_token;
    if (!t.refresh_token) throw new Error(`${provider}: no refresh token; reconnect needed`);
    const next = await refresh(t);
    // Some providers (Google) don't return a new refresh token on refresh: keep the old one.
    const merged: StoredTokens = { ...next, refresh_token: next.refresh_token ?? t.refresh_token };
    await tx.update(connections).set({ secret: encryptJson(merged) }).where(eq(connections.id, c.id));
    return merged.access_token;
  });
}

/** Insert or replace a user's connection for `provider`. */
export async function saveConnection(userId: string, provider: string, tokens: StoredTokens, data: Record<string, unknown>) {
  await db()
    .insert(connections)
    .values({ userId, provider, secret: encryptJson(tokens), data })
    .onConflictDoUpdate({
      target: [connections.userId, connections.provider],
      set: { secret: encryptJson(tokens), data, lastSyncAt: null },
    });
}
