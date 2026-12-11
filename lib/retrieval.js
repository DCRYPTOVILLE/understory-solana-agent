// Budgeted historical trade retrieval for CoinGecko's cursor-paginated /trades/range endpoint.
//
// Strategy (all of it uses only documented parameters: from, to, per_page, cursor, include_anomalous):
//  1. Start with ONE cursor chain over the whole requested window (newest first).
//  2. After `splitAfterPages` pages, if the chain is still going, split the not-yet-retrieved remainder of the
//     window into independent, disjoint time slices sized from the observed trade density, and crawl those in parallel.
//  3. Every call is rate-spaced, retried on 429 / 5xx / network errors (honouring Retry-After), and charged against
//     a call budget, a record budget and a wall-clock budget. When a budget is exhausted nothing new is started,
//     in-flight work is aborted after a short grace period, and everything already retrieved is kept.
//  4. Coverage is computed from what each slice actually delivered, never assumed.
//
// The engine is pure with respect to the provider: it only needs an async `cg(path, { signal })` function.

export const RETRIEVAL_DEFAULTS = Object.freeze({
  pageSize: 300,            // documented maximum for per_page
  concurrency: 5,           // parallel cursor chains
  maxCalls: 300,            // API attempts (retries included) per investigation
  maxRecords: 60000,        // stop starting new calls once this many unique records are held
  timeBudgetMs: 40000,      // wall clock for the whole retrieval
  graceMs: 5000,            // extra time for in-flight calls before they are aborted
  splitAfterPages: 3,       // a chain pages sequentially this many times before its remainder is sliced
  targetPagesPerSlice: 8,   // slice sizing target, from observed density
  maxSlices: 128,           // hard cap on slices created
  minCallGapMs: 150,        // spacing between call starts across all workers (about 400 requests/minute)
  maxRetries: 2,
  retryBaseMs: 400,
  retryMaxMs: 8000,
  maxRetryAfterMs: 30000    // a longer Retry-After is not waited for
});

export class BudgetStop extends Error {
  constructor(reason) { super("retrieval budget reached: " + reason); this.name = "BudgetStop"; this.reason = reason; }
}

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
 */
export async function callWithRetry(cg, path, o = {}) {
  const { maxRetries = 2, baseMs = 400, maxMs = 8000, maxRetryAfterMs = 30000, signal, deadline, beforeAttempt, onRetry, sleep = sleepMs, now = Date.now, random = Math.random } = o;
  for (let attempt = 0; ; attempt++) {
    if (beforeAttempt) await beforeAttempt(attempt);
    try {
      return await cg(path, { signal });
    } catch (e) {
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

/**
 * @param {object} p
 * @param {Function} p.cg           async (path, {signal}) => json
 * @param {string}   p.basePath     e.g. /onchain/networks/solana/tokens/{mint}/trades/range
 * @param {number}   p.fromSec      inclusive UNIX seconds
 * @param {number}   p.toSec        inclusive UNIX seconds
 */
export async function retrieveTrades({ cg, basePath, fromSec, toSec, limits = {}, now = Date.now, sleep = sleepMs, random = Math.random }) {
  const L = { ...RETRIEVAL_DEFAULTS, ...limits };
  const startedAt = now();
  const deadline = L.timeBudgetMs ? startedAt + L.timeBudgetMs : null;
  const ac = new AbortController();
  const hardTimer = L.timeBudgetMs ? setTimeout(() => ac.abort(), L.timeBudgetMs + L.graceMs) : null;
  hardTimer?.unref?.();

  const rows = new Map();
  let raw = 0, duplicates = 0, invalid = 0;
  let calls = 0, okCalls = 0, retries = 0, rateLimited = 0, waitedMs = 0, orderingViolations = 0;
  let stopReason = null, fatal = null;
  let nextId = 1, nextStart = 0, pauseUntil = 0, active = 0;
  const slices = [], queue = [], waiters = [];
  const notify = () => { while (waiters.length) waiters.pop()(); };

  const makeSlice = (from, to, parent = null) => {
    const s = { id: nextId++, parent, from, to, cursor: null, pages: 0, records: 0, newestSec: null, oldestSec: null,
      lastSec: null, lastPageRate: null, ordered: true, status: "pending", error: null, children: [] };
    slices.push(s);
    return s;
  };

  const check = () => {
    if (stopReason) throw new BudgetStop(stopReason);
    if (calls >= L.maxCalls) { stopReason = "call_budget"; throw new BudgetStop(stopReason); }
    if (rows.size >= L.maxRecords) { stopReason = "record_budget"; throw new BudgetStop(stopReason); }
    if (deadline && now() >= deadline) { stopReason = "time_budget"; throw new BudgetStop(stopReason); }
  };

  // Space call starts across all workers and honour a shared pause after a 429.
  const gate = async () => {
    const t = now();
    const startAt = Math.max(t, nextStart, pauseUntil);
    nextStart = startAt + L.minCallGapMs;
    if (startAt > t) await sleep(startAt - t, ac.signal);
  };

  const beforeAttempt = async () => {
    check();
    await gate();
    check();
    calls++;
  };

  const onRetry = ({ wait, error }) => {
    retries++;
    waitedMs += wait;
    if (error.httpStatus === 429) { rateLimited++; pauseUntil = Math.max(pauseUntil, now() + wait); }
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
        if (e instanceof BudgetStop || (ac.signal.aborted && isAbort(e))) {
          if (!stopReason) stopReason = "time_budget";
          s.status = s.pages ? "partial" : "pending";
          return;
        }
        s.error = errInfo(e);
        s.status = "failed";
        if (e.retryAbandoned === "deadline" && !stopReason) stopReason = "time_budget";
        if ([400, 401, 403].includes(e.httpStatus)) fatal = fatal || e;   // the same request would fail everywhere
        return;
      }
      okCalls++;
      s.pages++;
      const data = Array.isArray(res?.data) ? res.data : [];
      let pageNewest = null, pageOldest = null;
      for (const r of data) {
        raw++;
        if (r?.id === undefined || r?.id === null) { invalid++; continue; }
        const sec = secOf(r);
        if (sec !== null) {
          if (s.lastSec !== null && sec > s.lastSec) { s.ordered = false; orderingViolations++; }
          s.lastSec = sec;
          if (s.newestSec === null || sec > s.newestSec) s.newestSec = sec;
          if (s.oldestSec === null || sec < s.oldestSec) s.oldestSec = sec;
          if (pageNewest === null || sec > pageNewest) pageNewest = sec;
          if (pageOldest === null || sec < pageOldest) pageOldest = sec;
        }
        if (rows.has(r.id)) duplicates++;
        else { rows.set(r.id, r); s.records++; }
      }
      if (pageNewest !== null) s.lastPageRate = data.length / Math.max(1, pageNewest - pageOldest + 1);
      s.cursor = res?.meta?.next_cursor || null;
      if (!s.cursor) { s.status = "done"; return; }
      if (L.concurrency > 1 && s.pages >= L.splitAfterPages && s.ordered && s.oldestSec !== null && s.oldestSec > s.from && split(s)) return;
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
  }

  // ---- coverage: only what slices actually delivered counts
  const covered = [];
  for (const s of slices) {
    if (s.status === "done") covered.push([s.from, s.to]);
    else if (["split", "partial", "failed"].includes(s.status) && s.pages > 0 && s.ordered && s.oldestSec !== null) {
      if (s.oldestSec + 1 <= s.to) covered.push([s.oldestSec + 1, s.to]);   // everything newer than the oldest second seen
    }
  }
  const intervals = mergeIntervals(covered);
  const windowSeconds = toSec - fromSec + 1;
  const coveredSeconds = intervals.reduce((n, [a, b]) => n + (b - a + 1), 0);
  const gaps = complement(intervals, fromSec, toSec);
  const count = st => slices.filter(s => s.status === st).length;
  const failed = count("failed");
  const notStarted = slices.filter(s => s.status === "pending" || s.status === "running").length;
  const fullyCovered = gaps.length === 0 && failed === 0;
  const finalReason = fullyCovered ? "complete"
    : fatal ? "error"
    : stopReason ? stopReason
    : failed ? "slice_errors" : "incomplete";

  return {
    rows: [...rows.values()],
    raw_records: raw, duplicates_removed: duplicates, invalid_records: invalid,
    calls, ok_calls: okCalls, retries, rate_limited: rateLimited, waited_ms: Math.round(waitedMs),
    elapsed_ms: now() - startedAt,
    stop_reason: finalReason,
    ordering_violations: orderingViolations,
    slices: {
      total: slices.length, completed: count("done"), split: count("split"),
      partial: count("partial"), failed, not_started: notStarted
    },
    slice_details: slices.map(s => ({ id: s.id, parent: s.parent, from: s.from, to: s.to, status: s.status, pages: s.pages, records: s.records, ordered: s.ordered, error: s.error })),
    first_error: slices.find(s => s.error)?.error || (fatal ? errInfo(fatal) : null),
    coverage: {
      requested_seconds: windowSeconds,
      covered_seconds: coveredSeconds,
      fraction: windowSeconds > 0 ? coveredSeconds / windowSeconds : 0,
      fully_covered: fullyCovered,
      intervals: intervals.slice(0, 200),
      interval_count: intervals.length,
      gaps: gaps.slice(0, 20),
      gap_count: gaps.length
    },
    limits_used: { ...L }
  };
}
