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

interface Inbox {
  items: unknown[];
  timer: NodeJS.Timeout | undefined;
  flush: () => void;
}
const inboxes = new Map<string, Inbox>();

/**
 * People often send one thought as several texts: "book this for 7:30" and
 * then the link, which iMessage delivers as its own message seconds later.
 * Collect a key's items until it has been quiet for `quietMs`, then run one
 * job (in the key's chain) with all of them. Items that land while an earlier
 * job is still running are picked up together by the next one. `quietMs` may
 * depend on the latest item (wait longer when it looks like more is coming).
 */
export function batch<T>(key: string, item: T, quietMs: number | ((latest: T) => number), run: (items: T[]) => Promise<void>): void {
  let box = inboxes.get(key);
  if (!box) {
    const b: Inbox = {
      items: [],
      timer: undefined,
      flush: () => {
        clearTimeout(b.timer);
        b.timer = undefined;
        void enqueue(key, async () => {
          const items = b.items.splice(0) as T[];
          // Nothing newer waiting: forget the box so the map doesn't grow.
          if (!b.timer && inboxes.get(key) === b) inboxes.delete(key);
          if (items.length) await run(items);
        });
      },
    };
    box = b;
    inboxes.set(key, box);
  }
  box.items.push(item);
  clearTimeout(box.timer);
  box.timer = setTimeout(box.flush, typeof quietMs === "function" ? quietMs(item) : quietMs);
}

export function pending(): number {
  return new Set([...tails.keys(), ...inboxes.keys()]).size;
}

/** Resolves once every queued chain has finished (or after timeoutMs). */
export async function drain(timeoutMs: number): Promise<boolean> {
  // Don't wait out quiet periods on shutdown: run what's collected now.
  for (const box of inboxes.values()) if (box.timer) box.flush();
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
