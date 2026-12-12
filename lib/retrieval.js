// Budgeted historical trade retrieval for CoinGecko's cursor-paginated /trades/range endpoint.
//
// Strategy (all of it uses only documented parameters: from, to, per_page, cursor, include_anomalous):
//  1. Start with ONE cursor chain over the whole requested window (newest first).
//  2. After `splitAfterPages` pages, if the chain is still going, split the not-yet-retrieved remainder of the
//     window into independent, disjoint time slices sized from the observed trade density, and crawl those in parallel.
//  3. Every call is rate-spaced, retried on 429 / 5xx / network errors (honouring Retry-After), and charged against
//     a call budget, a record budget and a wall-clock budget. When a budget is exhausted (or the caller cancels)
//     nothing new is started, in-flight work is aborted after a short grace period, and everything already
//     retrieved is kept.
//  4. Coverage is computed from what each slice actually delivered, clamped to that slice's own window, and is
//     never claimed for a slice whose provider response broke the requested bounds.
//
// The engine is pure with respect to the provider: it only needs an async `cg(path, { signal })` function.

export const RETRIEVAL_DEFAULTS = Object.freeze({
  pageSize: 300,            // documented maximum for per_page
  concurrency: 5,           // parallel cursor chains
  maxCalls: 300,            // trade-endpoint attempts (retries included) for one retrieval
  maxRecords: 60000,        // stop starting new calls once this many unique records are held
  timeBudgetMs: 40000,      // wall clock for the whole retrieval
  graceMs: 5000,            // extra time for in-flight calls before they are aborted
  splitAfterPages: 3,       // a chain pages sequentially this many times before its remainder is sliced
  targetPagesPerSlice: 8,   // slice sizing target, from observed density
  maxSlices: 128,           // hard cap on slices created
  minCallGapMs: 150,        // spacing between call starts inside one retrieval (the server also applies a process-wide gate)
  maxRetries: 2,
  retryBaseMs: 400,
  retryMaxMs: 8000,
  maxRetryAfterMs: 30000,   // a longer Retry-After is not waited for
  maxStalePages: 3,         // consecutive pages with no new record before a slice is declared stuck
  maxConsecutive400: 5      // this many 400s in a row with no success means the request itself is invalid
});

export class BudgetStop extends Error {
  constructor(reason) { super("retrieval budget reached: " + reason); this.name = "BudgetStop"; this.reason = reason; }
}

export const abortError = () => new DOMException("The operation was aborted.", "AbortError");

export const sleepMs = (ms, signal) => new Promise(resolve => {
  if (!(ms > 0)) return resolve();
  let timer;
  const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
  timer = setTimeout(done, ms);
  signal?.addEventListener("abort", done, { once: true });
});

export function isRetryable(e) {
  const s = e?.httpStatus;
  return s === 429 || s === 408 || (s >= 500 && s <= 599) || e?.transient === true;
}

const isAbort = e => e?.name === "AbortError" || e?.cause?.name === "AbortError";

/**
 * Call cg(path) with retry/backoff for 429, 408, 5xx and transient network errors.
 * Retry-After (e.retryAfterMs) wins over exponential backoff. Never sleeps past `deadline`.
 * `beforeAttempt` runs before EVERY attempt, so cancellation and budgets are checked each time. It may return a ticket
 * { sent(), done(error) }: sent() is called when the request really leaves the process, done(error) when the attempt is
 * over (error is null on success).
 * A provider function that sets `reportsSend = true` calls `onSend()` itself at the send point (after any gate wait);
 * for any other function the request counts as sent as soon as it is invoked.
 */
export async function callWithRetry(cg, path, o = {}) {
  const { maxRetries = 2, baseMs = 400, maxMs = 8000, maxRetryAfterMs = 30000, signal, deadline, beforeAttempt, onRetry, sleep = sleepMs, now = Date.now, random = Math.random } = o;
  for (let attempt = 0; ; attempt++) {
    const ticket = beforeAttempt ? await beforeAttempt(attempt) : undefined;
    let sent = false;
    const markSent = () => { if (!sent) { sent = true; ticket?.sent?.(); } };
    if (cg.reportsSend !== true) markSent();
    let result, failure = null;
    try {
      result = await cg(path, { signal, onSend: markSent });
    } catch (e) {
      failure = e;
    } finally {
      ticket?.done?.(failure);              // frees the slot of an attempt that never reached the provider; also sees the outcome (for 429 accounting)
    }
    if (!failure) return result;
    {
      const e = failure;
      if (e instanceof BudgetStop) throw e;
      if (signal?.aborted && isAbort(e)) throw e;
      if (!isRetryable(e) || attempt >= maxRetries) throw e;
      const hinted = Number.isFinite(e.retryAfterMs) ? e.retryAfterMs : null;
      if (hinted !== null && hinted > maxRetryAfterMs) {
        e.retryAbandoned = "retry_after_too_long";
        throw e;
      }
      const wait = hinted !== null ? hinted : Math.min(maxMs, baseMs * 2 ** attempt) * (1 + 0.2 * random());
      if (deadline && now() + wait > deadline) { e.retryAbandoned = "deadline"; throw e; }
      onRetry?.({ attempt, wait, error: e });
      await sleep(wait, signal);
    }
  }
}

export function mergeIntervals(list) {
  const a = list.filter(x => x && x[0] <= x[1]).map(x => [x[0], x[1]]).sort((p, q) => p[0] - q[0]);
  const out = [];
  for (const iv of a) {
    const last = out[out.length - 1];
    if (last && iv[0] <= last[1] + 1) last[1] = Math.max(last[1], iv[1]);   // integer seconds: adjacent intervals join
    else out.push(iv);
  }
  return out;
}

function complement(intervals, from, to) {
  const gaps = [];
  let cursor = from;
  for (const [a, b] of intervals) {
    if (a > cursor) gaps.push([cursor, a - 1]);
    cursor = Math.max(cursor, b + 1);
  }
  if (cursor <= to) gaps.push([cursor, to]);
  return gaps;
}

const errInfo = e => ({ message: e?.message || "Unknown error", http_status: e?.httpStatus ?? null });

/** BudgetStop / cancellation reasons -> the stop_reason vocabulary used in investigation metadata. */
const mapStop = r => (r === "cancelled" ? "time_budget" : r === "kind_cap" ? "call_budget" : r);

/**
 * @param {object} p
 * @param {Function} p.cg           async (path, {signal}) => json
 * @param {string}   p.basePath     e.g. /onchain/networks/solana/tokens/{mint}/trades/range
 * @param {number}   p.fromSec      inclusive UNIX seconds
 * @param {number}   p.toSec        inclusive UNIX seconds
 * @param {AbortSignal} [p.signal]  cancels the retrieval: no new call starts, waits and in-flight calls are aborted
 * @param {object}   [p.budget]     shared per-investigation call budget (see lib/callbudget.js)
 */
export async function retrieveTrades({ cg, basePath, fromSec, toSec, limits = {}, now = Date.now, sleep = sleepMs, random = Math.random, signal, budget }) {
  const L = { ...RETRIEVAL_DEFAULTS, ...limits };
  const startedAt = now();
  const deadline = L.timeBudgetMs ? startedAt + L.timeBudgetMs : null;
  const ac = new AbortController();
  const hardTimer = L.timeBudgetMs ? setTimeout(() => ac.abort(), L.timeBudgetMs + L.graceMs) : null;
  hardTimer?.unref?.();
  const onExternalAbort = () => ac.abort();
  if (signal) { if (signal.aborted) ac.abort(); else signal.addEventListener("abort", onExternalAbort, { once: true }); }

  const rows = new Map();
  const firstSeenIn = new Map();                       // id -> id of the slice that first delivered it
  let raw = 0, invalidId = 0, malformedTs = 0, outsideRequested = 0, providerDuplicates = 0, boundaryRefetch = 0, outOfSlice = 0;
  let calls = 0, okCalls = 0, retries = 0, rateLimited = 0, waitedMs = 0, orderingViolations = 0, boundsViolations = 0, cursorAnomalies = 0, consecutive400 = 0;
  let stopReason = null, fatal = null;
  let nextId = 1, nextStart = 0, pauseUntil = 0, active = 0, pendingCalls = 0;
  const slices = [], queue = [], waiters = [];
  const notify = () => { while (waiters.length) waiters.pop()(); };

  const makeSlice = (from, to, parent = null) => {
    const s = { id: nextId++, parent, from, to, cursor: null, seenCursors: new Set(), pages: 0, records: 0, stalePages: 0,
      newestSec: null, oldestSec: null, lastSec: null, lastPageRate: null, ordered: true, boundsViolated: false,
      status: "pending", error: null, children: [] };
    slices.push(s);
    return s;
  };
  const isAncestor = (maybeAncestorId, sliceId) => {
    for (let p = slices[sliceId - 1]?.parent; p; p = slices[p - 1]?.parent) if (p === maybeAncestorId) return true;
    return false;
  };

  const stop = reason => { stopReason = stopReason || mapStop(reason); throw new BudgetStop(stopReason); };
  const check = () => {
    if (stopReason) throw new BudgetStop(stopReason);
    if (ac.signal.aborted) stop("time_budget");
    if (calls + pendingCalls >= L.maxCalls) stop("call_budget");
    if (rows.size >= L.maxRecords) stop("record_budget");
    if (deadline && now() >= deadline) stop("time_budget");
    const blocked = budget?.blockReason("trades");
    if (blocked && blocked !== "reserved") stop(blocked);        // "reserved" is not final: calls held for liquidity events are released as pools finish
  };

  // Space call starts inside this retrieval and honour a shared pause after a 429.
  const gate = async () => {
    const t = now();
    const startAt = Math.max(t, nextStart, pauseUntil);
    nextStart = startAt + L.minCallGapMs;
    if (startAt > t) await sleep(startAt - t, ac.signal);
  };

  const beforeAttempt = async () => {
    for (;;) {
      check();
      // Only calls held back for liquidity events stand in the way: wait for them to be used or released instead of stopping.
      while (budget?.blockReason("trades") === "reserved") { await sleep(50, ac.signal); check(); }
      await gate();
      check();
      if (budget?.blockReason("trades") === "reserved") continue;     // the situation changed while waiting in the gate
      break;
    }
    // No await between the last check and the reservation, so concurrent workers cannot overshoot the ceiling.
    const bTicket = budget ? budget.begin("trades") : null;
    pendingCalls++;
    let sent = false, done = false;
    return {
      sent() { if (sent || done) return; sent = true; pendingCalls--; calls++; bTicket?.sent(); },     // charged when the request is sent
      done(error) { if (done) return; done = true; if (!sent) pendingCalls--; bTicket?.done(error); }
    };
  };

  const onRetry = ({ wait, error }) => {
    retries++;
    waitedMs += wait;
    if (error.httpStatus === 429) { rateLimited++; pauseUntil = Math.max(pauseUntil, now() + wait); }
    budget?.noteRetry({ wait, error });
  };

  const secOf = r => {
    const t = Date.parse(r?.attributes?.block_timestamp);
    return Number.isFinite(t) ? Math.floor(t / 1000) : null;
  };

  function split(s) {
    // The part of s's window not yet delivered is [s.from, s.oldestSec] (the oldestSec second may be incomplete).
    const A = s.from, B = s.oldestSec;
    const span = B - A + 1;
    const rate = s.lastPageRate || 1;                                   // records per second, last page
    const estPages = (rate * span) / L.pageSize;
    const fanout = Math.max(2, L.concurrency * 2);
    const room = L.maxSlices - slices.length;
    const k = Math.min(span, room, Math.max(2, Math.min(fanout, Math.ceil(estPages / L.targetPagesPerSlice))));
    if (k < 2) return false;
    const base = Math.floor(span / k), extra = span % k;
    const children = [];
    let hi = B;                                                         // newest child first
    for (let i = 0; i < k; i++) {
      const size = base + (i < extra ? 1 : 0);
      const lo = hi - size + 1;
      children.push(makeSlice(lo, hi, s.id));
      hi = lo - 1;
    }
    s.children = children.map(c => c.id);
    s.status = "split";
    queue.unshift(...children);
    return true;
  }

  async function crawl(s) {
    s.status = "running";
    for (;;) {
      const qs = `from=${s.from}&to=${s.to}&per_page=${L.pageSize}&include_anomalous=false` + (s.cursor ? `&cursor=${encodeURIComponent(s.cursor)}` : "");
      let res;
      try {
        res = await callWithRetry(cg, `${basePath}?${qs}`, {
          maxRetries: L.maxRetries, baseMs: L.retryBaseMs, maxMs: L.retryMaxMs, maxRetryAfterMs: L.maxRetryAfterMs,
          signal: ac.signal, deadline, beforeAttempt, onRetry, sleep, now, random
        });
      } catch (e) {
        if (e instanceof BudgetStop) {
          stopReason = stopReason || mapStop(e.reason);
          s.status = s.pages ? "partial" : "pending";
          return;
        }
        if (ac.signal.aborted && isAbort(e)) {
          stopReason = stopReason || "time_budget";
          s.status = s.pages ? "partial" : "pending";
          return;
        }
        s.error = errInfo(e);
        s.status = "failed";
        if (e.httpStatus === 429) rateLimited++;                         // a 429 that exhausted its retries still counts
        if (e.retryAbandoned === "deadline") stopReason = stopReason || "time_budget";
        if (e.httpStatus === 401 || e.httpStatus === 403) fatal = fatal || e;      // credentials: every slice would fail
        else if (e.httpStatus === 400) {
          consecutive400++;
          // A 400 on the very first request of the whole window means the parameters are invalid. A 400 on any other
          // slice (for example a rejected cursor) is local to that slice; many in a row means the request is bad.
          if ((s.parent === null && s.pages === 0) || consecutive400 >= L.maxConsecutive400) fatal = fatal || e;
        }
        return;
      }
      okCalls++;
      consecutive400 = 0;
      s.pages++;
      const data = Array.isArray(res?.data) ? res.data : [];
      let pageNewest = null, pageOldest = null, inSlice = 0, newInPage = 0;
      for (const r of data) {
        raw++;
        if (r?.id === undefined || r?.id === null) { invalidId++; continue; }
        const sec = secOf(r);
        if (sec === null) { malformedTs++; continue; }
        if (sec < fromSec || sec > toSec) {                              // outside the whole requested window: never kept
          outsideRequested++; boundsViolations++; s.boundsViolated = true;
          continue;
        }
        if (sec < s.from || sec > s.to) {                                // inside the request but outside this slice
          outOfSlice++; boundsViolations++; s.boundsViolated = true;     // keep the (valid) trade, but trust no coverage from this slice
        } else {
          if (s.lastSec !== null && sec > s.lastSec) { s.ordered = false; orderingViolations++; }
          s.lastSec = sec;
          if (s.newestSec === null || sec > s.newestSec) s.newestSec = sec;
          if (s.oldestSec === null || sec < s.oldestSec) s.oldestSec = sec;
          if (pageNewest === null || sec > pageNewest) pageNewest = sec;
          if (pageOldest === null || sec < pageOldest) pageOldest = sec;
          inSlice++;
        }
        if (rows.has(r.id)) {
          // Seen before. If an ancestor slice delivered it, this is our own boundary re-fetch, not a provider duplicate.
          if (firstSeenIn.get(r.id) !== s.id && isAncestor(firstSeenIn.get(r.id), s.id)) boundaryRefetch++;
          else providerDuplicates++;
        } else {
          rows.set(r.id, r); firstSeenIn.set(r.id, s.id); s.records++; newInPage++;
        }
      }
      if (pageNewest !== null) s.lastPageRate = inSlice / Math.max(1, pageNewest - pageOldest + 1);
      const previousCursor = s.cursor;
      s.cursor = res?.meta?.next_cursor || null;
      if (!s.cursor) { s.status = "done"; return; }

      // A cursor must make progress. Repeated cursors and empty pages that still return a cursor would otherwise
      // loop until the whole call budget is spent.
      let stuck = null;
      if (data.length === 0) stuck = "the provider returned an empty page together with a continuation cursor";
      else if (s.cursor === previousCursor || s.seenCursors.has(s.cursor)) stuck = "the provider repeated a continuation cursor";
      else if (newInPage === 0 && ++s.stalePages >= L.maxStalePages) stuck = `${L.maxStalePages} consecutive pages contained no new record`;
      if (newInPage > 0) s.stalePages = 0;
      if (stuck) {
        cursorAnomalies++;
        s.error = { message: `Retrieval of this time slice stopped: ${stuck}.`, http_status: null, kind: "cursor_no_progress" };
        s.status = "failed";
        return;
      }
      s.seenCursors.add(s.cursor);
      if (L.concurrency > 1 && s.pages >= L.splitAfterPages && s.ordered && !s.boundsViolated && s.oldestSec !== null && s.oldestSec > s.from && split(s)) return;
    }
  }

  async function worker() {
    for (;;) {
      if (stopReason || fatal) return;
      const s = queue.shift();
      if (!s) {
        if (active === 0) return;
        await new Promise(r => waiters.push(r));
        continue;
      }
      active++;
      try { await crawl(s); } finally { active--; notify(); }
    }
  }

  queue.push(makeSlice(fromSec, toSec));
  try {
    await Promise.all(Array.from({ length: Math.max(1, L.concurrency) }, worker));
  } finally {
    if (hardTimer) clearTimeout(hardTimer);
    signal?.removeEventListener("abort", onExternalAbort);
  }

  // ---- coverage: only what slices actually delivered counts, clamped to each slice's own window
  const covered = [];
  for (const s of slices) {
    if (s.boundsViolated) continue;                                   // the provider ignored the bounds: trust nothing from this slice
    if (s.status === "done") covered.push([s.from, s.to]);
    else if (["split", "partial", "failed"].includes(s.status) && s.pages > 0 && s.ordered && s.oldestSec !== null) {
      const lo = Math.max(s.from, s.oldestSec + 1), hi = s.to;        // everything newer than the oldest second seen
      if (lo <= hi) covered.push([lo, hi]);
    }
  }
  const intervals = mergeIntervals(covered.map(([a, b]) => [Math.max(a, fromSec), Math.min(b, toSec)]));
  const windowSeconds = Math.max(0, toSec - fromSec + 1);
  const coveredSeconds = Math.min(windowSeconds, intervals.reduce((n, [a, b]) => n + (b - a + 1), 0));
  const gaps = complement(intervals, fromSec, toSec);
  const count = st => slices.filter(s => s.status === st).length;
  const failed = count("failed");
  const unfinished = slices.filter(s => !["done", "split"].includes(s.status)).length;   // partial, pending, running or failed
  const notStarted = slices.filter(s => s.status === "pending" || s.status === "running").length;
  // Complete means: no gap, no failed or unfinished slice, no budget or cancellation stop, no fatal error.
  const fullyCovered = gaps.length === 0 && unfinished === 0 && !stopReason && !fatal;
  const finalReason = fullyCovered ? "complete"
    : fatal ? "error"
    : stopReason ? stopReason
    : failed ? "slice_errors"
    : boundsViolations ? "provider_bounds_violation" : "incomplete";

  const unique = rows.size;
  return {
    rows: [...rows.values()],
    raw_records: raw, duplicates_removed: providerDuplicates, invalid_records: invalidId + malformedTs,
    accounting: {
      raw_records: raw,
      invalid_id: invalidId,
      malformed_timestamp: malformedTs,
      outside_requested_window: outsideRequested,
      provider_duplicates: providerDuplicates,
      boundary_refetch: boundaryRefetch,
      unique_records: unique,
      out_of_slice_window: outOfSlice,
      reconciles: raw === invalidId + malformedTs + outsideRequested + providerDuplicates + boundaryRefetch + unique
    },
    calls, ok_calls: okCalls, retries, rate_limited: rateLimited, waited_ms: Math.round(waitedMs),
    elapsed_ms: now() - startedAt,
    stop_reason: finalReason,
    ordering_violations: orderingViolations, bounds_violations: boundsViolations, cursor_anomalies: cursorAnomalies,
    slices: {
      total: slices.length, completed: count("done"), split: count("split"),
      partial: count("partial"), failed, not_started: notStarted
    },
    slice_details: slices.map(s => ({ id: s.id, parent: s.parent, from: s.from, to: s.to, status: s.status, pages: s.pages, records: s.records, oldest_sec: s.oldestSec, ordered: s.ordered, bounds_violated: s.boundsViolated, error: s.error })),
    first_error: slices.find(s => s.error)?.error || (fatal ? errInfo(fatal) : null),
    coverage: {
      requested_seconds: windowSeconds,
      covered_seconds: coveredSeconds,
      fraction: windowSeconds > 0 ? Math.min(1, coveredSeconds / windowSeconds) : 0,
      fully_covered: fullyCovered,
      intervals: intervals.slice(0, 200),
      interval_count: intervals.length,
      gaps: gaps.slice(0, 20),
      gap_count: gaps.length
    },
    limits_used: { ...L }
  };
}
