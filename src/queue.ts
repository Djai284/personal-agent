import { log } from "./log.js";

/**
 * One chain of work per key (phone number). A burst like "Grandma" / "123 Main
 * St" / "wait, apt 4" arrives as three webhooks in a second; running them in
 * parallel would interleave replies and race the draft. Chaining keeps each
 * person's conversation strictly in order while different people run freely.
 */
const tails = new Map<string, Promise<void>>();

export function enqueue(key: string, job: () => Promise<void>): Promise<void> {
  const prev = tails.get(key) ?? Promise.resolve();
  const next = prev.then(job, job).catch((err: unknown) => {
    log.error("queued job failed", { err: err instanceof Error ? err.stack : String(err) });
  });
  tails.set(key, next);
  void next.finally(() => {
    if (tails.get(key) === next) tails.delete(key);
  });
  return next;
}

export function pending(): number {
  return tails.size;
}

/** Resolves once every queued chain has finished (or after timeoutMs). */
export async function drain(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (tails.size) {
    const left = deadline - Date.now();
    if (left <= 0) return false;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled([...tails.values()]),
      new Promise((r) => (timer = setTimeout(r, left))),
    ]);
    clearTimeout(timer);
  }
  return true;
}
