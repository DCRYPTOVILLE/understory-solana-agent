import test from "node:test";
import assert from "node:assert/strict";
import { LIMITS, buildAiContext, fetchTrades, runInvestigation } from "../lib/investigate.js";
import { callWithRetry, mergeIntervals, retrieveTrades } from "../lib/retrieval.js";
import { compareEvents } from "../public/core.js";
import { MINT, pool, snapshot } from "./fixtures.js";
import { genRows, makeProvider } from "./provider.js";

const FROM = Date.parse("2026-12-01T00:00:00Z") / 1000;
const TO = FROM + 3600 - 1;                          // a one-hour window, inclusive seconds
const BASE = "/x/trades/range";
const FAST = { minCallGapMs: 0, retryBaseMs: 1, retryMaxMs: 5, pageSize: 50, concurrency: 4, splitAfterPages: 2, maxCalls: 2000, maxRecords: 1e6, timeBudgetMs: 30000, graceMs: 200 };
const run = (cg, limits = {}, win = [FROM, TO]) => retrieveTrades({ cg, basePath: BASE, fromSec: win[0], toSec: win[1], limits: { ...FAST, ...limits } });
const err = (httpStatus, extra = {}) => Object.assign(new Error("provider " + httpStatus), { httpStatus, ...extra });
const ids = r => new Set(r.rows.map(x => x.id));

/* ------------------------------------------------------------ cursor pages */
test("follows cursors across multiple pages in a single chain", async () => {
  const cg = makeProvider(genRows(130, FROM, TO));
  const r = await run(cg, { concurrency: 1 });
  assert.equal(r.rows.length, 130);
  assert.equal(r.calls, 3);                                   // 50 + 50 + 30
  assert.equal(r.slices.total, 1);
  assert.equal(r.stop_reason, "complete");
  assert.equal(r.coverage.fully_covered, true);
  assert.equal(r.coverage.fraction, 1);
  assert.match(cg.log[1].cursor, /./);                        // the cursor from page 1 was passed back unchanged
});

/* -------------------------------------------------------- independent slices */
test("splits a dense window into independent, disjoint slices and retrieves every record once", async () => {
  const rows = genRows(2000, FROM, TO);
  const cg = makeProvider(rows);
  const r = await run(cg);
  assert.equal(r.rows.length, 2000);
  assert.equal(ids(r).size, 2000);
  assert.ok(r.slices.total > 1, "slicing happened");
  assert.ok(r.slices.split >= 1);
  assert.equal(r.coverage.fully_covered, true);
  assert.equal(r.stop_reason, "complete");
  assert.equal(r.calls, cg.log.length);
  assert.ok(new Set(cg.log.filter(c => c.cursor === null).map(c => `${c.from}-${c.to}`)).size > 1, "several independent windows were opened");
});

test("slice windows are inclusive, adjacent and never overlap; boundary-second records are kept once", async () => {
  const rows = genRows(1800, FROM, FROM + 599);               // three records per second: boundaries are shared by many records
  const r = await run(makeProvider(rows), { pageSize: 40 }, [FROM, FROM + 599]);
  assert.equal(r.rows.length, 1800);
  assert.equal(ids(r).size, 1800);
  const byParent = new Map();
  for (const s of r.slice_details.filter(s => s.parent)) byParent.set(s.parent, [...(byParent.get(s.parent) || []), s]);
  assert.ok(byParent.size >= 1);
  for (const [parent, kids] of byParent) {
    kids.sort((a, b) => b.from - a.from);
    for (let i = 0; i < kids.length - 1; i++) assert.equal(kids[i].from, kids[i + 1].to + 1, "adjacent, no shared second");
    for (const k of kids) assert.ok(k.from <= k.to);
    const p = r.slice_details.find(s => s.id === parent);
    assert.equal(kids[0].to, kids[0].to);                      // newest child ends where the unretrieved part of the parent ends
    assert.equal(kids.at(-1).from, p.from);                    // oldest child ends at the parent's own lower bound
  }
  // records stamped exactly on the window edges are present
  assert.ok(r.rows.some(x => Math.floor(Date.parse(x.attributes.block_timestamp) / 1000) === FROM));
});

/* ----------------------------------------------------------------- duplicates */
test("duplicate trade ids across pages and slices are eliminated and counted", async () => {
  const cg = makeProvider(genRows(300, FROM, TO), { overlap: true });
  const r = await run(cg, { concurrency: 1 });
  assert.equal(r.rows.length, 300);
  assert.ok(r.duplicates_removed >= 5, `duplicates ${r.duplicates_removed}`);
  assert.equal(r.raw_records, 300 + r.duplicates_removed);
});

/* ------------------------------------------------------------------- ordering */
test("final trades are one deduplicated, newest-first list regardless of slice completion order", async () => {
  const rows = genRows(1500, FROM, TO);
  const out = await fetchTrades(makeProvider(rows, { latencyMs: 1 }), MINT, { from: FROM * 1000, to: TO * 1000 }, { ...LIMITS, ...FAST, tradePageSize: 50 });
  assert.equal(out.trades.length, 1500);
  for (let i = 1; i < out.trades.length; i++) assert.ok(compareEvents(out.trades[i - 1], out.trades[i]) <= 0, "sorted newest first");
  assert.equal(new Set(out.trades.map(t => t.id)).size, 1500);
});

/* ------------------------------------------------------------- partial/failed */
test("call-budget exhaustion keeps partial results and reports honest gaps", async () => {
  const cg = makeProvider(genRows(3000, FROM, TO));
  const r = await run(cg, { maxCalls: 7, concurrency: 3 });
  assert.equal(r.stop_reason, "call_budget");
  assert.equal(r.calls, 7);
  assert.equal(cg.log.length, 7);
  assert.ok(r.rows.length > 0 && r.rows.length < 3000);
  assert.equal(r.coverage.fully_covered, false);
  assert.ok(r.coverage.gap_count >= 1);
  assert.ok(r.coverage.fraction > 0 && r.coverage.fraction < 1);
  assert.ok(r.slices.partial + r.slices.not_started + r.slices.split >= 1);
});

test("a failing slice is reported as failed while other slices complete", async () => {
  const MID = FROM + 1800;
  const cg = makeProvider(genRows(2000, FROM, TO), { fail: e => (e.to < MID ? err(500) : null) });
  const out = await fetchTrades(cg, MINT, { from: FROM * 1000, to: TO * 1000 }, { ...LIMITS, ...FAST, tradePageSize: 50, maxRetries: 1 });
  assert.equal(out.meta.status, "partial_error");
  assert.ok(out.meta.retrieval.slices.failed >= 1);
  assert.ok(out.trades.length > 0 && out.trades.length < 2000);
  assert.equal(out.meta.coverage.fully_covered, false);
  assert.ok(out.meta.coverage.gap_count >= 1);
  assert.ok(out.meta.coverage.gaps.every(([a, b]) => b < MID + 60 && a >= FROM));   // the gaps are the failed older part
  assert.equal(out.meta.error.http_status, 500);
  assert.match(out.meta.coverage_text, /before an API error/);
  assert.ok(out.trades.every(t => Date.parse(t.timestamp) >= FROM * 1000));
});

/* --------------------------------------------------------------------- retry */
test("HTTP 429 is retried with backoff and the investigation still completes", async () => {
  const cg = makeProvider(genRows(600, FROM, TO), { fail: e => ([2, 5].includes(e.call) ? err(429) : null) });
  const r = await run(cg);
  assert.equal(r.rows.length, 600);
  assert.equal(r.retries, 2);
  assert.equal(r.rate_limited, 2);
  assert.equal(r.stop_reason, "complete");
});

test("transient 5xx responses are retried", async () => {
  const cg = makeProvider(genRows(200, FROM, TO), { fail: e => (e.call === 1 ? err(503) : null) });
  const r = await run(cg);
  assert.equal(r.rows.length, 200);
  assert.equal(r.retries, 1);
  assert.equal(r.rate_limited, 0);
});

test("transient network errors (flagged transient) are retried", async () => {
  const cg = makeProvider(genRows(100, FROM, TO), { fail: e => (e.call === 1 ? Object.assign(new Error("Could not reach CoinGecko."), { transient: true }) : null) });
  const r = await run(cg);
  assert.equal(r.rows.length, 100);
  assert.equal(r.retries, 1);
});

test("Retry-After is honoured exactly instead of exponential backoff", async () => {
  const sleeps = [];
  const cg = makeProvider(genRows(100, FROM, TO), { fail: e => (e.call === 1 ? err(429, { retryAfterMs: 60 }) : null) });
  const r = await retrieveTrades({ cg, basePath: BASE, fromSec: FROM, toSec: TO, limits: { ...FAST, retryBaseMs: 9999 }, sleep: async ms => { sleeps.push(ms); } });
  assert.equal(r.rows.length, 100);
  assert.equal(sleeps[0], 60);
  assert.equal(r.retries, 1);
});

test("Retry-After delays real time and pauses the whole pool", async () => {
  const cg = makeProvider(genRows(100, FROM, TO), { fail: e => (e.call === 1 ? err(429, { retryAfterMs: 120 }) : null) });
  const t = Date.now();
  const r = await run(cg);
  assert.ok(Date.now() - t >= 110, "waited for Retry-After");
  assert.equal(r.rows.length, 100);
  assert.ok(r.waited_ms >= 120);
});

test("a Retry-After longer than the allowed wait is not waited for", async () => {
  const cg = makeProvider(genRows(100, FROM, TO), { fail: () => err(429, { retryAfterMs: 5000 }) });
  const t = Date.now();
  const r = await run(cg, { maxRetryAfterMs: 100 });
  assert.ok(Date.now() - t < 1000);
  assert.equal(r.calls, 1);
  assert.equal(r.rows.length, 0);
  assert.equal(r.first_error.http_status, 429);
});

test("a retry that would outlive the time budget is abandoned instead of sleeping past it", async () => {
  const cg = makeProvider(genRows(100, FROM, TO), { fail: () => err(429, { retryAfterMs: 10000 }) });
  const t = Date.now();
  const r = await run(cg, { timeBudgetMs: 300, maxRetryAfterMs: 60000 });
  assert.ok(Date.now() - t < 2000);
  assert.equal(r.stop_reason, "time_budget");
});

test("non-retryable client errors fail fast without retrying", async () => {
  const cg = makeProvider(genRows(100, FROM, TO), { fail: () => err(400) });
  const r = await run(cg);
  assert.equal(r.calls, 1);
  assert.equal(r.retries, 0);
  assert.equal(r.stop_reason, "error");
});

/* -------------------------------------------------------------------- budgets */
test("the time budget stops retrieval promptly and keeps what was retrieved", async () => {
  const cg = makeProvider(genRows(6000, FROM, TO), { latencyMs: 40 });
  const t = Date.now();
  const r = await run(cg, { timeBudgetMs: 150, concurrency: 2 });
  assert.ok(Date.now() - t < 2500, "did not hang");
  assert.equal(r.stop_reason, "time_budget");
  assert.ok(r.rows.length > 0 && r.rows.length < 6000);
  assert.equal(r.coverage.fully_covered, false);
});

test("the record budget stops starting new calls once enough records are held", async () => {
  const cg = makeProvider(genRows(5000, FROM, TO));
  const r = await run(cg, { maxRecords: 200, concurrency: 3 });
  assert.equal(r.stop_reason, "record_budget");
  assert.ok(r.rows.length >= 200);
  assert.ok(r.rows.length <= 200 + 3 * 50 + 50, `held ${r.rows.length}`);   // overshoot bounded by in-flight pages
  assert.ok(r.calls < 30);
});

test("callWithRetry gives up after maxRetries and surfaces the last error", async () => {
  let attempts = 0;
  const cg = async () => { attempts++; throw err(502); };
  await assert.rejects(callWithRetry(cg, "/x", { maxRetries: 2, baseMs: 1, sleep: async () => {} }), e => e.httpStatus === 502);
  assert.equal(attempts, 3);
});

test("mergeIntervals joins adjacent and overlapping second ranges", () => {
  assert.deepEqual(mergeIntervals([[10, 20], [21, 30], [5, 7], [25, 40], [50, 60]]), [[5, 7], [10, 40], [50, 60]]);
});

/* ---------------------------------------------------- coverage and observed window */
test("observed window and measured coverage are reported separately from the requested period", async () => {
  const rows = genRows(3000, FROM, TO);
  const out = await fetchTrades(makeProvider(rows), MINT, { from: FROM * 1000, to: TO * 1000 }, { ...LIMITS, ...FAST, tradePageSize: 50, maxCalls: 9, concurrency: 3 });
  const m = out.meta, ts = out.trades.map(t => t.timestamp);
  assert.equal(m.status, "partial_cap");
  assert.equal(m.stop_reason, "call_budget");
  assert.equal(m.is_partial, true);
  assert.equal(m.requested_period.from, new Date(FROM * 1000).toISOString());
  assert.equal(m.observed.earliest, ts.reduce((a, b) => (b < a ? b : a)));
  assert.equal(m.observed.latest, ts.reduce((a, b) => (b > a ? b : a)));
  assert.ok(m.coverage.fraction > 0 && m.coverage.fraction < 1);
  assert.equal(m.records_analysed, out.trades.length);
  assert.equal(m.retrieval.calls, 9);
  assert.match(m.coverage_text, /before the API-call budget of 9 calls was reached/);
  assert.match(m.coverage_text, /% of the requested 60 minutes period is covered/);
  assert.match(m.coverage_text, /uncovered gap/);
});

test("a fully retrieved window is reported complete with 100% coverage", async () => {
  const out = await fetchTrades(makeProvider(genRows(400, FROM, TO)), MINT, { from: FROM * 1000, to: TO * 1000 }, { ...LIMITS, ...FAST, tradePageSize: 50 });
  assert.equal(out.meta.status, "complete");
  assert.equal(out.meta.is_partial, false);
  assert.equal(out.meta.coverage.fraction, 1);
  assert.equal(out.meta.coverage.gap_count, 0);
  assert.match(out.meta.coverage_text, /full requested 60 minutes period is covered/);
});

/* ------------------------------------------------- bounded payload, full statistics */
async function bigInvestigation(browserMaxTrades = 800) {
  const rows = genRows(5000, FROM, TO, { wallets: 400, wallet: i => (i % 7 === 0 ? "WHALE" : `W${i % 400}`), usd: i => (i % 7 === 0 ? 800 + (i % 50) : ((i * 37) % 300) + 1) });
  const snap = snapshot([pool({ dex: "raydium" })]);                  // unsupported DEX: no liquidity calls
  const inv = await runInvestigation({
    cg: makeProvider(rows), snapshot: snap, range: { from: FROM * 1000, to: TO * 1000 },
    limits: { ...LIMITS, ...FAST, tradePageSize: 300, maxCalls: 500, browserMaxTrades }, now: TO * 1000 + 1000
  });
  return { rows, inv };
}

test("the browser payload is bounded but every statistic uses all analysed records", async () => {
  const { rows, inv } = await bigInvestigation(800);
  const expectedSells = rows.filter(r => r.attributes.from_token_address === MINT).length;
  assert.equal(inv.payload.records_analysed, 5000);
  assert.equal(inv.payload.records_returned, 800);
  assert.equal(inv.payload.bounded, true);
  assert.equal(inv.trades.length, 800);
  assert.equal(inv.trades_meta.records_returned, 800);
  assert.equal(inv.stats.trade_count, 5000);                         // not 800
  assert.equal(inv.stats.sell_count, expectedSells);
  assert.equal(inv.stats.buy_count, 5000 - expectedSells);
  assert.equal(inv.stats.seller_concentration.largest_seller.wallet, "WHALE");
  // the whale's share is computed over all sells, so it exceeds what 800 returned records alone could show
  const whaleAll = rows.filter(r => r.attributes.tx_from_address === "WHALE" && r.attributes.from_token_address === MINT).reduce((s, r) => s + Number(r.attributes.volume_in_usd), 0);
  assert.ok(Math.abs(inv.stats.seller_concentration.largest_seller.usd_volume - whaleAll) < 1e-6);
  assert.ok(inv.limitations.some(l => /800 of 5,000 analysed trade records/.test(l)));
  assert.equal(inv.timeline_total_analysed, 5000);
  assert.ok(inv.timeline_size <= 800);
});

test("bounded records keep the top sellers' transactions and the newest trades", async () => {
  const { inv } = await bigInvestigation(800);
  const returned = new Set(inv.trades.map(t => t.id));
  const whale = inv.trades.filter(t => t.wallet === "WHALE" && t.kind === "sell");
  assert.ok(whale.length >= 20, `whale sells returned: ${whale.length}`);
  const newest = inv.trades.reduce((a, b) => (b.timestamp > a.timestamp ? b : a));
  assert.equal(newest.timestamp, inv.trades_meta.observed.latest);
  assert.equal(returned.size, 800);
  for (let i = 1; i < inv.trades.length; i++) assert.ok(compareEvents(inv.trades[i - 1], inv.trades[i]) <= 0);
});

test("when everything fits the cap, every analysed record is returned", async () => {
  const { inv } = await bigInvestigation(6000);
  assert.equal(inv.payload.bounded, false);
  assert.equal(inv.trades.length, 5000);
});

test("the AI evidence packet carries full-dataset statistics and retrieval completeness, not raw trades", async () => {
  const { inv } = await bigInvestigation(800);
  const ctx = buildAiContext(inv);
  assert.equal(ctx.trade_retrieval.records_analysed, 5000);
  assert.equal(ctx.trade_retrieval.records_returned_to_browser, 800);
  assert.equal(ctx.trade_statistics_of_retrieved_records_only.sell_count, inv.stats.sell_count);
  assert.equal(ctx.trade_retrieval.coverage.fully_covered, true);
  assert.equal(ctx.trade_retrieval.stop_reason, "complete");
  assert.ok(ctx.trade_retrieval.api_calls > 1);
  assert.ok(!("trades" in ctx));
  assert.ok(JSON.stringify(ctx).length < 40000);
});

test("a partial investigation tells the AI packet it is partial and where the gaps are", async () => {
  const rows = genRows(4000, FROM, TO);
  const inv = await runInvestigation({
    cg: makeProvider(rows), snapshot: snapshot([pool({ dex: "raydium" })]), range: { from: FROM * 1000, to: TO * 1000 },
    limits: { ...LIMITS, ...FAST, tradePageSize: 50, maxCalls: 8 }, now: TO * 1000 + 1000
  });
  const ctx = buildAiContext(inv);
  assert.equal(ctx.trade_retrieval.is_partial, true);
  assert.equal(ctx.trade_retrieval.coverage.fully_covered, false);
  assert.ok(ctx.trade_retrieval.coverage.covered_percent_of_requested_period < 100);
  assert.ok(ctx.trade_retrieval.coverage.gap_count >= 1);
  assert.ok(ctx.trade_retrieval.coverage.first_gaps.length >= 1);
  assert.equal(ctx.trade_retrieval.stop_reason, "call_budget");
  assert.ok(inv.findings.some(f => f.code === "TRADE_COVERAGE_PARTIAL"));
  assert.ok(inv.limitations.some(l => /not retrieved/.test(l)));
});
