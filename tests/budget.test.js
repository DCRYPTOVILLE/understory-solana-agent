// V1.1.2: how the per-investigation call ceiling is shared between trades and liquidity events, how duplicate
// records are described, clock-skew metadata, and the supervision of work that is slow to stop.
import test from "node:test";
import assert from "node:assert/strict";
import { LIMITS, parseRange, runInvestigation } from "../lib/investigate.js";
import { createCallBudget } from "../lib/callbudget.js";
import { superviseWork } from "../lib/supervise.js";
import { retrieveTrades } from "../lib/retrieval.js";
import { pool, snapshot } from "./fixtures.js";
import { genRows, makeProvider } from "./provider.js";

const sleep = ms => new Promise(r => setTimeout(r, ms));
const FROM_S = Date.parse("2026-12-01T00:00:00Z") / 1000;
const TO_S = FROM_S + 3599;
const RANGE = { from: FROM_S * 1000, to: (TO_S + 1) * 1000 - 1 };
const eightPools = () => snapshot(Array.from({ length: 8 }, (_, i) => pool({ pool_address: "Pool" + i, liquidity_usd: 1000 - i })));

/** A provider that serves trades from `rows`, answers liquidity-event requests with an empty page, and counts requests by kind. */
function env({ rows, lpLatencyMs = 0, overlap = false }) {
  const provider = makeProvider(rows, { overlap });
  const seen = { trades: 0, lp: 0, other: 0 };
  const cg = async (path, o) => {
    if (/liquidity_events/.test(path)) { seen.lp++; if (lpLatencyMs) await sleep(lpLatencyMs); return { data: [], meta: {} }; }
    if (/trades\/range/.test(path)) { seen.trades++; return provider(path, o); }
    seen.other++;
    return {};
  };
  return { cg, seen };
}
const limits = (maxCalls, extra = {}) => ({ ...LIMITS, maxCalls, tradePageSize: 50, concurrency: 3, minCallGapMs: 0, maxRetries: 0, timeBudgetMs: 30000, ...extra });
/** An investigation whose token snapshot (3 calls) has already been charged to the shared budget, as in server.js. */
async function investigate({ rows, maxCalls, snap = eightPools(), lpLatencyMs = 0, overlap = false, extra = {} }) {
  const e = env({ rows, lpLatencyMs, overlap });
  const budget = createCallBudget({ cg: e.cg, maxCalls, retry: { maxRetries: 0 } });
  for (let i = 0; i < 3; i++) await budget.call("/snapshot" + i, { kind: "snapshot" });
  const inv = await runInvestigation({ cg: e.cg, snapshot: snap, range: RANGE, limits: limits(maxCalls, extra), budget });
  return { inv, seen: e.seen, budget };
}
const DENSE = () => genRows(20000, FROM_S, TO_S);                    // far more pages than any budget below

test("F5-3: a 30-call budget with eight eligible LP pools lets trades run, bounds LP, and never exceeds the ceiling", async () => {
  const { inv, seen } = await investigate({ rows: DENSE(), maxCalls: 30 });
  const u = inv.provider_calls;
  assert.equal(u.total, 30, "the whole budget is used by a dense window");
  assert.deepEqual(u.by_kind, { snapshot: 3, liquidity: 8, trades: 19 });
  assert.equal(seen.trades + seen.lp + 3, 30, "the provider saw exactly the charged calls");
  assert.ok(inv.trades.length > 0 && inv.stats.trade_count > 0, "trades were retrieved");
  assert.equal(inv.trades_meta.stop_reason, "call_budget");
  assert.ok(inv.liquidity.coverage.every(c => c.status === "queried_empty"), "every pool got its liquidity query");
});
test("F5-3: trades wait for slow liquidity queries instead of stopping, then use what LP did not need", async () => {
  const { inv, seen } = await investigate({ rows: DENSE(), maxCalls: 30, lpLatencyMs: 80 });
  assert.deepEqual(inv.provider_calls.by_kind, { snapshot: 3, liquidity: 8, trades: 19 });
  assert.equal(seen.trades, 19);
  assert.equal(inv.provider_calls.total, 30);
});
test("F5-3: smaller budgets split the remaining calls fairly, never exceed the ceiling, and label pools that were not queried", async () => {
  for (const maxCalls of [4, 5, 6, 8, 9, 12, 16, 20]) {
    const { inv, seen } = await investigate({ rows: DENSE(), maxCalls });
    const u = inv.provider_calls, remaining = maxCalls - 3;
    assert.ok(u.total <= maxCalls, `budget ${maxCalls}: total ${u.total}`);
    assert.equal(seen.trades + seen.lp + 3, u.total, `budget ${maxCalls}: provider calls equal charged calls`);
    assert.ok(seen.lp <= 8, `budget ${maxCalls}: LP bounded (${seen.lp})`);
    if (remaining >= 2) assert.ok(seen.trades >= Math.floor(remaining / 2), `budget ${maxCalls}: trades got ${seen.trades} of ${remaining}`);
    if (remaining >= 1) assert.ok(seen.trades >= 1 || seen.lp >= 1);
    const skipped = inv.liquidity.coverage.filter(c => c.status === "not_queried_limit");
    assert.equal(skipped.length, 8 - seen.lp, `budget ${maxCalls}: every pool without a query is labelled as an application limit`);
    for (const c of skipped) assert.match(c.error.message, /call budget was exhausted/);
    assert.equal(inv.trades_meta.coverage.fully_covered, false);
  }
});
test("F5-3: with no eligible LP pool the trades keep the whole remaining budget", async () => {
  const { inv, seen } = await investigate({ rows: DENSE(), maxCalls: 30, snap: snapshot([pool({ dex: "raydium" })]) });
  assert.equal(seen.lp, 0);
  assert.equal(seen.trades, 27);
  assert.equal(inv.provider_calls.total, 30);
});
test("F5-3: the ceiling holds when the retrieval runs many slices concurrently", async () => {
  for (const maxCalls of [10, 31, 50]) {
    const { inv, seen } = await investigate({ rows: DENSE(), maxCalls, extra: { concurrency: 5, splitAfterPages: 1 } });
    assert.ok(inv.provider_calls.total <= maxCalls);
    assert.equal(seen.trades + seen.lp + 3, inv.provider_calls.total);
  }
});

/* ----------------------------------------------------------- 429 accounting */
const e429 = () => Object.assign(new Error("slow down"), { httpStatus: 429, retryAfterMs: 1 });
test("429 accounting: the trade engine and the investigation total agree when every attempt is a 429", async () => {
  const cg = async () => { throw e429(); };
  const budget = createCallBudget({ cg, maxCalls: 20, retry: { maxRetries: 1, baseMs: 1, maxMs: 1 } });
  const r = await retrieveTrades({ cg, basePath: "/x/trades/range", fromSec: FROM_S, toSec: TO_S, budget,
    limits: { maxRetries: 1, retryBaseMs: 1, retryMaxMs: 1, minCallGapMs: 0, concurrency: 1, timeBudgetMs: 5000 } });
  assert.equal(r.calls, 2);
  assert.equal(r.rate_limited, 2, "engine: one retried 429 and one final 429");
  assert.equal(budget.usage().rate_limited, 2, "investigation total counts the same two responses");
  assert.equal(budget.usage().total, 2);
  assert.equal(r.retries, 1);
  assert.equal(budget.usage().retries, 1, "the retry is not counted twice");
});
test("429 accounting: snapshot, trade and LP 429s (retried and final) are all counted once in provider_calls", async () => {
  const rows = genRows(300, FROM_S, TO_S), provider = makeProvider(rows);
  const served = { trades: 0, lp: 0, snapshot: 0 };
  let tradeCalls = 0, p1Calls = 0, snapCalls = 0;
  const cg = async (path, o) => {
    if (/liquidity_events/.test(path)) {
      const poolId = path.match(/pools\/([^/]+)\//)[1];
      if (poolId === "P0") { served.lp++; throw e429(); }                     // 429 on every attempt: one retried, one final
      if (poolId === "P1" && ++p1Calls === 1) { served.lp++; throw e429(); }   // 429 once, then fine
      return { data: [], meta: {} };
    }
    if (/trades\/range/.test(path)) { if (++tradeCalls === 2) { served.trades++; throw e429(); } return provider(path, o); }
    if (++snapCalls === 1) { served.snapshot++; throw e429(); }
    return {};
  };
  const retry = { maxRetries: 1, baseMs: 1, maxMs: 1 };
  const budget = createCallBudget({ cg, maxCalls: 200, retry });
  for (let i = 0; i < 3; i++) await budget.call("/snapshot" + i, { kind: "snapshot" });
  const snap = snapshot([pool({ pool_address: "P0", liquidity_usd: 2000 }), pool({ pool_address: "P1", liquidity_usd: 1000 })]);
  const inv = await runInvestigation({ cg, snapshot: snap, range: RANGE, limits: limits(200, { maxRetries: 1, retryBaseMs: 1, retryMaxMs: 1, tradePageSize: 50, concurrency: 1 }), budget });
  const all = served.lp + served.trades + served.snapshot;
  assert.deepEqual(served, { trades: 1, lp: 3, snapshot: 1 });
  assert.equal(inv.provider_calls.rate_limited, all, "every 429 response, retried or final, counted exactly once");
  assert.equal(inv.trades_meta.retrieval.rate_limited, served.trades, "engine-level count equals the trade 429s");
  assert.equal(inv.provider_calls.retries, 4, "P0, P1, one trade page and one snapshot call were retried; no retry counted twice");
  assert.equal(inv.liquidity.coverage.find(c => c.pool_address === "P0").status, "query_failed");
  assert.equal(inv.liquidity.coverage.find(c => c.pool_address === "P0").error.http_status, 429);
  assert.equal(inv.trades_meta.coverage.fully_covered, true, "the retried trade page still completed");
});

/* ----------------------------------------------------------- duplicates */
test("duplicate-record text counts only provider duplicates, never slice-boundary re-fetches", async () => {
  // A clean provider: slices re-fetch their boundary second, but the provider sent no duplicate.
  const clean = await investigate({ rows: genRows(1800, FROM_S, FROM_S + 599), maxCalls: 400, snap: snapshot([]), extra: { tradePageSize: 40, splitAfterPages: 2, concurrency: 4 } });
  assert.ok(clean.inv.trades_meta.boundary_refetched > 0, "boundary seconds were fetched again");
  assert.equal(clean.inv.trades_meta.duplicates_removed, 0);
  assert.ok(!clean.inv.limitations.some(l => /duplicate trade record/.test(l)), "no duplicate limitation for a clean provider");
  // A provider that really repeats records, while slices also re-fetch boundaries.
  const dirty = await investigate({ rows: genRows(1800, FROM_S, FROM_S + 599), maxCalls: 400, snap: snapshot([]), overlap: true, extra: { tradePageSize: 40, splitAfterPages: 2, concurrency: 4 } });
  const a = dirty.inv.trades_meta.accounting;
  assert.ok(a.provider_duplicates > 0 && a.boundary_refetch > 0, `provider ${a.provider_duplicates}, boundary ${a.boundary_refetch}`);
  const line = dirty.inv.limitations.find(l => /duplicate trade record/.test(l));
  assert.ok(line, "the duplicate limitation is present");
  assert.match(line, new RegExp(`^${a.provider_duplicates} duplicate trade record\\(s\\) returned by the provider`));
  assert.ok(!line.includes(String(a.provider_duplicates + a.boundary_refetch)) || a.boundary_refetch === 0);
  assert.equal(a.unexplained, 0);
});

/* ----------------------------------------------------------- clock skew */
test("F8-1: the clock-skew metadata reports the configured allowance and the actual adjustment, not a default", async () => {
  const now = Date.parse("2026-12-10T12:00:00Z");
  const cg = async () => ({ data: [], meta: {} });
  const run = async range => (await runInvestigation({ cg, snapshot: snapshot([]), range, limits: limits(50), now })).period;
  // end = now, allowance 12 s: moved back by exactly 12 s
  const r1 = parseRange("2026-12-10T10:00:00Z", new Date(now).toISOString(), now, 12000);
  const p1 = await run(r1);
  assert.equal(p1.end_moved_back_for_clock_skew_ms, 12000);
  assert.equal(p1.clock_skew_allowance_ms, 12000);
  assert.equal(p1.to, new Date(now - 12000).toISOString());
  // end 3 s in the future: the actual move is 15 s although the allowance is 12 s
  const r2 = parseRange("2026-12-10T10:00:00Z", new Date(now + 3000).toISOString(), now, 12000);
  const p2 = await run(r2);
  assert.equal(p2.end_moved_back_for_clock_skew_ms, 15000);
  assert.equal(p2.clock_skew_allowance_ms, 12000);
  // a different allowance gives a different value (it is not a constant)
  const p3 = await run(parseRange("2026-12-10T10:00:00Z", new Date(now).toISOString(), now, 7000));
  assert.equal(p3.end_moved_back_for_clock_skew_ms, 7000);
  // historical window: untouched, no skew fields
  const p4 = await run(parseRange("2026-12-09T02:00:00Z", "2026-12-09T05:00:00Z", now, 12000));
  assert.equal(p4.end_moved_back_for_clock_skew_ms, undefined);
  assert.equal(p4.to, "2026-12-09T05:00:00.000Z");
});

/* ----------------------------------------------------------- supervision */
test("504 path: while work that ignores the abort is still running, the answer is a 504 but the slot is NOT released", async () => {
  let released = 0;
  const sup = superviseWork({
    hardTimeoutMs: 100, graceMs: 100, onSettled: () => { released++; },
    run: () => new Promise(resolve => setTimeout(() => resolve({ done: true }), 700))      // ignores the signal
  });
  await assert.rejects(sup.result, e => e.statusCode === 504 && /too long/.test(e.message));
  assert.equal(sup.controller.signal.aborted, true, "the work was told to stop");
  assert.equal(released, 0, "the slot is still held while the work runs");
  assert.equal(sup.state.settled, false);
  await sleep(800);
  assert.equal(released, 1, "released exactly once, when the work finally settled");
  assert.equal(sup.state.settled, true);
});
test("supervision: work that honours the abort returns its partial result and releases the slot once", async () => {
  let released = 0;
  const sup = superviseWork({
    hardTimeoutMs: 100, graceMs: 1000, onSettled: () => { released++; },
    run: signal => new Promise(resolve => signal.addEventListener("abort", () => resolve({ partial: true })))
  });
  assert.deepEqual(await sup.result, { partial: true });
  assert.equal(sup.state.hardStopped, true);
  await sleep(20);
  assert.equal(released, 1);
});
test("supervision: work that fails after the hard stop is reported as a 504, and normal work leaves no timer behind", async () => {
  const failing = superviseWork({
    hardTimeoutMs: 50, graceMs: 1000,
    run: signal => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted socket"))))
  });
  await assert.rejects(failing.result, e => e.statusCode === 504);
  let released = 0;
  const ok = superviseWork({ hardTimeoutMs: 5000, graceMs: 5000, onSettled: () => { released++; }, run: async () => 42 });
  assert.equal(await ok.result, 42);
  await sleep(10);
  assert.equal(released, 1);
  assert.equal(ok.state.hardStopped, false);
});
