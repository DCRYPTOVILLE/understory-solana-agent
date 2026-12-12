// V1.1.1 regression tests: coverage truthfulness (F1), cursor anomalies (F6), record accounting (F7),
// slice-local failures (F8) and the exact-behaviour tests that replace weak ones (F14).
import test from "node:test";
import assert from "node:assert/strict";
import { fetchTrades } from "../lib/investigate.js";
import { mergeIntervals, retrieveTrades } from "../lib/retrieval.js";
import { MINT, tradeRow } from "./fixtures.js";
import { genRows, makeProvider } from "./provider.js";

const FROM = Date.parse("2026-12-01T00:00:00Z") / 1000;
const TO = FROM + 3600 - 1;
const BASE = "/x/trades/range";
const FAST = { minCallGapMs: 0, retryBaseMs: 1, retryMaxMs: 5, pageSize: 50, concurrency: 4, splitAfterPages: 2, maxCalls: 2000, maxRecords: 1e6, timeBudgetMs: 30000, graceMs: 200 };
const run = (cg, limits = {}, win = [FROM, TO]) => retrieveTrades({ cg, basePath: BASE, fromSec: win[0], toSec: win[1], limits: { ...FAST, ...limits } });
const secOf = r => Math.floor(Date.parse(r.attributes.block_timestamp) / 1000);
const row = (n, sec, extra = {}) => tradeRow({ n, at: sec * 1000, ...extra });
const page = (data, next = null) => ({ data, meta: { next_cursor: next } });
const err = (httpStatus) => Object.assign(new Error("provider " + httpStatus), { httpStatus });

/* ------------------------------------------------------------------ F1 */
test("F1: a record outside the requested window is excluded, and the run is never reported complete or over 100%", async () => {
  const cg = async () => page([row(1, TO - 5), row(2, TO - 10), row(3, FROM - 500)]);      // provider ignores the lower bound
  const r = await run(cg, { maxCalls: 1, concurrency: 1 });
  assert.equal(r.accounting.outside_requested_window, 1);
  assert.equal(r.rows.length, 2);
  assert.equal(r.coverage.fully_covered, false);
  assert.notEqual(r.stop_reason, "complete");
  assert.ok(r.coverage.fraction <= 1 && r.coverage.fraction >= 0);
  assert.ok(r.bounds_violations >= 1);
});
test("F1: an unfinished cursor is never complete, even when the observed records span the whole window", async () => {
  const cg = async () => page([row(1, TO), row(2, FROM)], "more");                         // spans [FROM, TO] but a cursor remains
  const r = await run(cg, { maxCalls: 1, concurrency: 1 });
  assert.equal(r.coverage.fully_covered, false);
  assert.ok(r.coverage.fraction < 1, `fraction ${r.coverage.fraction}`);
  assert.notEqual(r.stop_reason, "complete");
});
test("F1: call-budget exhaustion leaves an uncovered gap and is not complete", async () => {
  const r = await run(makeProvider(genRows(3000, FROM, TO)), { maxCalls: 3 });
  assert.equal(r.stop_reason, "call_budget");
  assert.equal(r.coverage.fully_covered, false);
  assert.ok(r.coverage.gap_count >= 1);
  assert.ok(r.coverage.fraction < 1);
  assert.ok(r.calls <= 3);
});
test("F1: a record inside the request but outside its slice window removes that slice's coverage", async () => {
  const base = makeProvider(genRows(600, FROM, TO));
  let n = 0;
  const cg = async (path, o) => {                                   // after the first page, every answer also carries a record from the newest second
    const res = await base(path, o);
    return ++n === 1 ? res : { ...res, data: [...res.data, row(777000 + n, TO)] };
  };
  const r = await run(cg, { concurrency: 4, splitAfterPages: 1, pageSize: 50 });
  assert.ok(r.slice_details.some(s => s.parent && s.bounds_violated), "a child slice was flagged");
  assert.ok(r.bounds_violations >= 1);
  assert.equal(r.coverage.fully_covered, false);
  assert.notEqual(r.stop_reason, "complete");
  assert.ok(r.coverage.fraction <= 1);
});
test("F14: covered seconds equal the provider's data exactly (no one-second overstatement)", async () => {
  const rows = genRows(120, FROM, TO);
  const cg = makeProvider(rows);
  const r = await run(cg, { maxCalls: 1, concurrency: 1 });
  const firstPage = [...rows].sort((a, b) => secOf(b) - secOf(a)).slice(0, 50);
  const oldest = Math.min(...firstPage.map(secOf));
  assert.deepEqual(r.coverage.intervals, [[oldest + 1, TO]]);
  assert.equal(r.coverage.covered_seconds, TO - oldest);              // seconds oldest+1 .. TO inclusive
  assert.equal(r.coverage.requested_seconds, TO - FROM + 1);
});
test("F14: a provider that returns oldest-first is detected, counted, and earns no coverage", async () => {
  const rows = genRows(120, FROM, TO);
  const asc = [...rows].sort((a, b) => secOf(a) - secOf(b));
  const cg = async () => page(asc.slice(0, 50), "next");
  const r = await run(cg, { maxCalls: 1, concurrency: 1 });
  assert.ok(r.ordering_violations > 0);
  assert.equal(r.coverage.covered_seconds, 0);
  assert.equal(r.coverage.fully_covered, false);
});
test("F14: the soft time budget stops new calls on its own (grace is huge, so the hard abort cannot be what ends the run)", async () => {
  const cg = makeProvider(genRows(2000, FROM, TO), { latencyMs: 40 });
  const t = Date.now();
  const r = await run(cg, { pageSize: 10, concurrency: 1, splitAfterPages: 1000, timeBudgetMs: 150, graceMs: 20000 });
  assert.equal(r.stop_reason, "time_budget");
  assert.ok(Date.now() - t < 2000, `took ${Date.now() - t} ms`);      // 200 pages would take 8 s
  assert.ok(r.calls >= 1 && r.calls < 20, `calls ${r.calls}`);
  assert.equal(r.coverage.fully_covered, false);
});
test("F14: interval merging and slice boundaries hold for 300 seeded random scenarios", async () => {
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  for (let i = 0; i < 300; i++) {
    const span = 60 + Math.floor(rnd() * 3000), from = FROM, to = FROM + span - 1;
    const n = Math.floor(rnd() * 900);
    const rows = genRows(n, from, to, { wallets: 20 });
    const stray = rnd() < 0.2;
    const base = makeProvider(rows, { overlap: rnd() < 0.2 });
    const failAt = rnd() < 0.3 ? 1 + Math.floor(rnd() * 8) : 0;
    let calls = 0;
    const cg = async (path, o) => {
      calls++;
      if (failAt && calls === failAt) throw err(400 + (rnd() < 0.5 ? 0 : 100));       // 400 or 500
      const res = await base(path, o);
      if (stray && calls === 2) res.data = [...res.data, row(900000 + i, from - 777)];
      return res;
    };
    const maxCalls = rnd() < 0.4 ? 1 + Math.floor(rnd() * 10) : 2000;
    const r = await run(cg, { maxCalls, pageSize: 25 + Math.floor(rnd() * 50), concurrency: 1 + Math.floor(rnd() * 4), splitAfterPages: 1 + Math.floor(rnd() * 3), maxRetries: 0 }, [from, to]);
    const c = r.coverage;
    assert.ok(c.fraction >= 0 && c.fraction <= 1, `scenario ${i}: fraction ${c.fraction}`);
    assert.ok(c.covered_seconds <= c.requested_seconds, `scenario ${i}: covered > requested`);
    for (const [a, b] of c.intervals) assert.ok(a >= from && b <= to && a <= b, `scenario ${i}: interval [${a},${b}] outside window`);
    assert.deepEqual(mergeIntervals(c.intervals), c.intervals, `scenario ${i}: intervals not merged`);
    const gapSeconds = c.gaps.reduce((s, [a, b]) => s + (b - a + 1), 0);
    assert.equal(gapSeconds + c.covered_seconds, c.requested_seconds, `scenario ${i}: gaps + covered != requested`);
    if (c.fully_covered) {
      assert.equal(c.gap_count, 0); assert.equal(r.stop_reason, "complete");
      assert.equal(r.slice_details.every(s => s.status === "done" || s.status === "split"), true, `scenario ${i}: complete with unfinished slice`);
      if (!stray) assert.equal(r.rows.length, n, `scenario ${i}: complete but records missing`);
    }
    if (!stray && !failAt && maxCalls === 2000) { assert.equal(c.fully_covered, true, `scenario ${i}`); assert.equal(r.rows.length, n); }
    assert.ok(r.accounting.reconciles, `scenario ${i}: accounting does not reconcile`);
    // slice boundaries: children are adjacent, non-overlapping, inside the parent
    for (const s of r.slice_details.filter(x => x.parent)) {
      const p = r.slice_details.find(x => x.id === s.parent);
      assert.ok(s.from >= p.from && s.to <= p.to && s.from <= s.to, `scenario ${i}: child outside parent`);
    }
    if (!r.rows.every(x => secOf(x) >= from && secOf(x) <= to)) assert.fail(`scenario ${i}: out-of-window record kept`);
  }
});

/* ------------------------------------------------------------------ F6 */
test("F6: a repeated cursor stops the slice with an error state instead of burning the budget", async () => {
  let n = 0;
  const cg = async () => { n++; return page([row(n * 10, TO - n), row(n * 10 + 1, TO - n - 1000)], "same"); };
  const r = await run(cg, { concurrency: 1, splitAfterPages: 1000 });
  assert.ok(r.calls <= 3, `calls ${r.calls}`);
  assert.equal(r.slice_details[0].status, "failed");
  assert.equal(r.slice_details[0].error.kind, "cursor_no_progress");
  assert.ok(r.cursor_anomalies >= 1);
  assert.equal(r.coverage.fully_covered, false);
  assert.notEqual(r.stop_reason, "complete");
});
test("F6: an empty page that still returns a cursor stops the slice", async () => {
  const cg = async () => page([], "again");
  const r = await run(cg, { concurrency: 1 });
  assert.ok(r.calls <= 2);
  assert.equal(r.slice_details[0].status, "failed");
  assert.equal(r.slice_details[0].error.kind, "cursor_no_progress");
  assert.equal(r.coverage.fully_covered, false);
});
test("F6: pages that keep returning only records already seen stop after maxStalePages", async () => {
  let n = 0;
  const cg = async () => { n++; return page([row(1, TO - 5), row(2, TO - 6)], "c" + n); };
  const r = await run(cg, { concurrency: 1, splitAfterPages: 1000, maxStalePages: 3, maxCalls: 100 });
  assert.ok(r.calls <= 6, `calls ${r.calls}`);
  assert.equal(r.slice_details[0].error.kind, "cursor_no_progress");
  assert.equal(r.coverage.fully_covered, false);
});

/* ------------------------------------------------------------------ F7 */
test("F7: malformed timestamps, missing ids, out-of-window records and provider duplicates are counted separately and reconcile", async () => {
  const good = [row(1, TO - 10), row(2, TO - 20)];
  const noId = { ...row(3, TO - 30), id: undefined };
  const badTs = row(4, TO - 40); badTs.attributes.block_timestamp = "not a date";
  const outside = row(5, FROM - 50);
  const cg = async () => page([...good, good[0], noId, badTs, outside]);
  const r = await run(cg, { concurrency: 1 });
  const a = r.accounting;
  assert.equal(a.raw_records, 6);
  assert.equal(a.invalid_id, 1);
  assert.equal(a.malformed_timestamp, 1);
  assert.equal(a.outside_requested_window, 1);
  assert.equal(a.provider_duplicates, 1);
  assert.equal(a.boundary_refetch, 0);
  assert.equal(a.unique_records, 2);
  assert.equal(a.reconciles, true);
  assert.equal(r.duplicates_removed, 1);
  assert.equal(r.invalid_records, 2);
});
test("F7: re-fetching a slice-boundary second is not a provider duplicate when the provider is clean", async () => {
  const rows = genRows(1800, FROM, FROM + 599);                      // three records per second
  const r = await run(makeProvider(rows), { pageSize: 40 }, [FROM, FROM + 599]);
  assert.equal(r.rows.length, 1800);
  assert.equal(r.accounting.provider_duplicates, 0);
  assert.equal(r.duplicates_removed, 0);
  assert.ok(r.accounting.boundary_refetch > 0, "boundary seconds were fetched again by the child slice");
  assert.equal(r.accounting.raw_records, 1800 + r.accounting.boundary_refetch);
  assert.equal(r.accounting.reconciles, true);
});
test("F7: fetchTrades reports provider duplicates and flagged records separately, and the accounting reconciles", async () => {
  const rows = genRows(300, FROM, TO);
  rows.push(row(9001, TO - 7, { anomalous: true }));
  const cg = makeProvider(rows, { overlap: true });
  const t = await fetchTrades(cg, MINT, { from: FROM * 1000, to: (TO + 1) * 1000 - 1 }, FAST, {});
  const a = t.meta.accounting;
  assert.ok(a.provider_duplicates >= 1);
  assert.equal(a.provider_flagged_anomalous, 1);
  assert.equal(a.analysed, 300);
  assert.equal(a.unexplained, 0);
  assert.equal(a.reconciles, true);
  assert.equal(t.meta.duplicates_removed, a.provider_duplicates);
});

/* ------------------------------------------------------------------ F8 */
test("F8: a 400 on one child slice does not abort the others; the failed slice stays uncovered and the status is partial", async () => {
  const rows = genRows(2000, FROM, TO);
  const probe = await run(makeProvider(rows));
  const leaf = probe.slice_details.find(s => s.parent && s.status === "done" && s.records > 0);
  assert.ok(leaf, "found a leaf child slice to break");
  const cg = makeProvider(rows, { fail: e => (e.from === leaf.from && e.to === leaf.to ? err(400) : null) });
  const r = await run(cg);
  assert.equal(r.stop_reason, "slice_errors");
  assert.equal(r.coverage.fully_covered, false);
  assert.ok(r.coverage.gaps.some(([a, b]) => a <= leaf.from && b >= leaf.to), "the failed slice is a gap");
  assert.ok(r.slices.failed >= 1);
  const missing = rows.filter(x => secOf(x) >= leaf.from && secOf(x) <= leaf.to).length;
  assert.ok(missing > 0);
  const got = new Set(r.rows.map(x => x.id));
  assert.ok(rows.filter(x => secOf(x) < leaf.from || secOf(x) > leaf.to).every(x => got.has(x.id)), "every record outside the failed slice was still retrieved");
  assert.ok(r.rows.length < 2000 && r.rows.length >= 2000 - missing, "records of the failed slice are missing (its newest second may already have been delivered by the parent)");
});
test("F8: a 400 on the very first request of the whole window is a genuine invalid request and ends the run", async () => {
  const cg = makeProvider(genRows(500, FROM, TO), { fail: () => err(400) });
  const r = await run(cg);
  assert.equal(r.calls, 1);
  assert.equal(r.stop_reason, "error");
  assert.equal(r.coverage.fully_covered, false);
});
test("F8: 401 is fatal for the whole retrieval", async () => {
  const cg = makeProvider(genRows(2000, FROM, TO), { fail: e => (e.call >= 3 ? err(401) : null) });
  const r = await run(cg);
  assert.equal(r.stop_reason, "error");
  assert.equal(r.coverage.fully_covered, false);
});
