// Process-wide request-start gate. Every CoinGecko request in the process (token snapshot, trades, liquidity events,
// retries included) waits here before it is sent, so concurrent investigations share one request rate instead of
// each running its own. server.js applies it inside its single provider function, so no endpoint can bypass it.
//
// Design: a FIFO queue drained by ONE pump. The pump releases a waiter only when both conditions hold at that moment:
//   - at least `minGapMs` has passed since the previous release, and
//   - no pause is active (pause() is used after an HTTP 429).
// Both are re-evaluated before every release, so a pause that arrives while callers are queued delays all of them and
// they leave one by one, `minGapMs` apart, instead of waking together. Slots are never reserved in advance, so two
// callers cannot share a slot, and a caller that aborts while queued leaves the queue without consuming a slot.
import { abortError, sleepMs } from "./retrieval.js";

export function createRequestGate({ minGapMs = 150, now = Date.now, sleep = sleepMs } = {}) {
  const queue = [];
  let lastStart = -Infinity, pausedUntil = 0, pumping = false;
  let started = 0, waitedMs = 0, pauses = 0, aborted = 0;

  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      while (queue.length) {
        const t = now();
        const startAt = Math.max(lastStart + minGapMs, pausedUntil);
        if (startAt > t) { await sleep(startAt - t); continue; }          // re-evaluate: a pause or an abort may have changed things
        const waiter = queue.shift();
        lastStart = now();
        started++;
        waitedMs += lastStart - waiter.queuedAt;
        waiter.cleanup();
        waiter.resolve();
      }
    } finally {
      pumping = false;
      if (queue.length) pump();                                           // a caller queued while the pump was exiting
    }
  }

  return {
    minGapMs,
    /** Resolves when the caller may send its request. Rejects with an AbortError if `signal` aborts while waiting. */
    acquire(signal) {
      if (signal?.aborted) return Promise.reject(abortError());
      return new Promise((resolve, reject) => {
        const waiter = { resolve, queuedAt: now(), cleanup: () => signal?.removeEventListener("abort", onAbort) };
        function onAbort() {
          const i = queue.indexOf(waiter);
          if (i >= 0) queue.splice(i, 1);
          aborted++;
          reject(abortError());
        }
        signal?.addEventListener("abort", onAbort, { once: true });
        queue.push(waiter);
        pump();
      });
    },
    /** Delay every request in the process (used after an HTTP 429). Queued callers are delayed too. */
    pause(ms) {
      if (!(ms > 0)) return;
      pausedUntil = Math.max(pausedUntil, now() + ms);
      pauses++;
    },
    stats() { return { min_gap_ms: minGapMs, requests_started: started, waited_ms: Math.round(waitedMs), pauses, aborted_while_waiting: aborted, queued: queue.length }; }
  };
}
