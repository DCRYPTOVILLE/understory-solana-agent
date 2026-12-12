// Per-investigation CoinGecko call budget. Token-snapshot, trade and liquidity-event requests, retries included,
// are all charged to ONE total, and one AbortSignal cancels all of them. (The process-wide request RATE is a
// separate concern handled by lib/gate.js.)
//
// Accounting model. A call is charged when it is actually SENT, not when it is merely planned:
//   begin(kind)  reserves one slot ("pending") so concurrent callers cannot overshoot the ceiling,
//   ticket.sent() turns that slot into a charged call (the provider function reports the send point via `onSend`),
//   ticket.done(error) frees a slot that was never sent (for example a caller aborted while waiting in the request gate)
//   and counts every HTTP 429 response exactly once, including a final 429 after the retries are used up.
// So `usage().total` equals the number of requests that really left the process.
import { BudgetStop, callWithRetry } from "./retrieval.js";

export function createCallBudget({ cg, maxCalls = 300, signal, retry = {}, now, sleep, random } = {}) {
  const byKind = {};
  const pendingByKind = {};
  const held = new Map();                    // kind -> calls still held back for that kind (see reserve)
  let total = 0, pending = 0, retries = 0, rateLimited = 0, waitedMs = 0;

  const reservedForOthers = kind => {
    let n = 0;
    for (const [k, h] of held) if (k !== kind) n += h;
    return n;
  };

  // 429 responses are counted once per response, in ticket.done(), whether the attempt is retried or is the last one.
  function noteRetry({ wait }) {
    retries++;
    waitedMs += wait || 0;
  }

  /**
   * null when a call of this kind may start, otherwise why not:
   *   cancelled   the investigation was aborted
   *   call_budget the ceiling is reached (sent + in preparation >= maxCalls)
   *   reserved    only calls held back for ANOTHER kind stand in the way; this can clear when that kind finishes
   */
  function blockReason(kind) {
    if (signal?.aborted) return "cancelled";
    const used = total + pending;
    if (used >= maxCalls) return "call_budget";
    if (used + reservedForOthers(kind) >= maxCalls) return "reserved";
    return null;
  }

  /** Reserve one slot for a call about to be made. Throws BudgetStop when cancelled or the ceiling is reached. */
  function begin(kind) {
    const reason = blockReason(kind);
    if (reason) throw new BudgetStop(reason === "reserved" ? "call_budget" : reason);
    pending++;
    pendingByKind[kind] = (pendingByKind[kind] || 0) + 1;
    let sent = false, done = false;
    return {
      /** The request is leaving the process: charge it. */
      sent() {
        if (sent || done) return;
        sent = true;
        pending--; pendingByKind[kind]--;
        total++; byKind[kind] = (byKind[kind] || 0) + 1;
        if (held.has(kind)) held.set(kind, Math.max(0, held.get(kind) - 1));
      },
      /** The attempt is over. A slot that was never sent is given back. A sent attempt that ended in HTTP 429 is counted once. */
      done(error) {
        if (done) return;
        done = true;
        if (!sent) { pending--; pendingByKind[kind]--; }
        else if (error?.httpStatus === 429) rateLimited++;
      }
    };
  }

  return {
    maxCalls,
    signal,
    blockReason,
    begin,
    noteRetry,
    /**
     * Hold back up to `n` calls for `kind` (for example liquidity events) so other kinds cannot use them. The hold is
     * capped at half of the capacity that is still unspent, so that the other kinds always keep a fair share, and it
     * shrinks by one for each call the kind sends. Returns the number actually held.
     */
    reserve(kind, n) {
      const free = Math.max(0, maxCalls - total - pending - reservedForOthers(kind));
      const granted = Math.max(0, Math.min(Math.floor(n), Math.floor(free / 2)));
      if (granted > 0) held.set(kind, granted); else held.delete(kind);
      return granted;
    },
    /** Give back `n` held calls (a pool that finished early), or all of them when `n` is omitted. */
    release(kind, n) {
      if (n === undefined) { held.delete(kind); return; }
      if (!held.has(kind)) return;
      const left = Math.max(0, held.get(kind) - Math.max(0, n));
      if (left > 0) held.set(kind, left); else held.delete(kind);
    },

    /** One request with retry/backoff. Every attempt, including each retry, is charged when sent and checks cancellation first. */
    call(path, { kind = "other" } = {}) {
      return callWithRetry(cg, path, {
        ...retry, signal, now, sleep, random,
        beforeAttempt: () => begin(kind),
        onRetry: noteRetry
      });
    },

    usage() {
      return { total, max_calls: maxCalls, by_kind: { ...byKind }, retries, rate_limited: rateLimited, waited_ms: Math.round(waitedMs) };
    }
  };
}
