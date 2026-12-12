// Unit tests for the infrastructure modules: request gate, call budget, client identification,
// coverage percentage display and clock-skew handling.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequestGate } from "../lib/gate.js";
import { createCallBudget } from "../lib/callbudget.js";
import { resolveClientIp, normalizeIp } from "../lib/clientip.js";
import { BudgetStop } from "../lib/retrieval.js";
import { parseRange, CLOCK_SKEW_MS } from "../lib/investigate.js";
import { formatCoveragePercent, coveragePercentNumber, describeTradeCoverage } from "../public/core.js";

/** A deterministic clock: sleeping advances time exactly. */
function fakeClock(start = 1000) {
  let t = start;
  return { now: () => t, sleep: async ms => { await Promise.resolve(); t += ms; } };
}

/* --------------------------------------------------------------- gate */
test("gate: request starts are spaced by the minimum gap across concurrent callers", async () => {
  const clock = fakeClock();
  const gate = createRequestGate({ minGapMs: 150, ...clock });
  const starts = [];
  await Promise.all([1, 2, 3, 4].map(() => gate.acquire().then(() => starts.push(clock.now()))));
  assert.deepEqual(starts, [1000, 1150, 1300, 1450]);
  assert.equal(gate.stats().requests_started, 4);
});
test("gate: after a 429 pause, queued callers leave one at a time, still spaced by the minimum gap (no burst)", async () => {
  const clock = fakeClock();
  let gate;
  let first = true;
  // The 429 arrives while callers are already queued and waiting: it is injected during the gate's first wait.
  const sleep = async ms => { if (first) { first = false; gate.pause(2000); } await clock.sleep(ms); };
  gate = createRequestGate({ minGapMs: 150, now: clock.now, sleep });
  const starts = [];
  await Promise.all(Array.from({ length: 6 }, () => gate.acquire().then(() => starts.push(clock.now()))));
  assert.equal(starts[0], 1000);
  assert.deepEqual(starts.slice(1), [3000, 3150, 3300, 3450, 3600], "nobody starts before the pause ends, and then one every 150 ms");
  for (let i = 1; i < starts.length; i++) assert.ok(starts[i] - starts[i - 1] >= 150, `gap ${starts[i] - starts[i - 1]}`);
});
test("gate: a pause issued before any caller queues delays them all by the pause, then spaces them", async () => {
  const clock = fakeClock();
  const gate = createRequestGate({ minGapMs: 100, ...clock });
  gate.pause(1000);
  const starts = [];
  await Promise.all([1, 2, 3].map(() => gate.acquire().then(() => starts.push(clock.now()))));
  assert.deepEqual(starts, [2000, 2100, 2200]);
});
test("gate: a caller that aborts while queued is rejected without using a slot, and the others stay spaced", async () => {
  const clock = fakeClock();
  const gate = createRequestGate({ minGapMs: 150, ...clock });
  const ac = new AbortController();
  const starts = [];
  const a = gate.acquire().then(() => starts.push(["A", clock.now()]));
  const b = gate.acquire(ac.signal).then(() => starts.push(["B", clock.now()]), e => e.name);
  const c = gate.acquire().then(() => starts.push(["C", clock.now()]));
  ac.abort();
  assert.equal(await b, "AbortError");
  await Promise.all([a, c]);
  assert.deepEqual(starts, [["A", 1000], ["C", 1150]], "the aborted caller did not consume a slot");
  assert.equal(gate.stats().requests_started, 2);
  assert.equal(gate.stats().aborted_while_waiting, 1);
  await assert.rejects(gate.acquire(ac.signal), { name: "AbortError" });   // already aborted: rejected at once
});
test("gate: cancellation reaches a caller that is waiting in real time", async () => {
  const gate = createRequestGate({ minGapMs: 1500 });
  await gate.acquire();                                                    // takes the first slot
  const ac = new AbortController();
  const t = Date.now();
  const waiting = gate.acquire(ac.signal);
  setTimeout(() => ac.abort(), 50);
  await assert.rejects(waiting, { name: "AbortError" });
  assert.ok(Date.now() - t < 500, `rejected after ${Date.now() - t} ms, not after the 1500 ms wait`);
});

/* ------------------------------------------------------------- budget */
test("call budget: every kind and every retry is charged to one total", async () => {
  let n = 0;
  const cg = async () => { if (++n === 2) throw Object.assign(new Error("x"), { httpStatus: 503 }); return {}; };
  const b = createCallBudget({ cg, maxCalls: 5, retry: { maxRetries: 2, baseMs: 1, maxMs: 1 }, sleep: async () => {} });
  await b.call("/a", { kind: "snapshot" });
  await b.call("/b", { kind: "trades" });                              // fails once, retries: 2 attempts
  await b.call("/c", { kind: "liquidity" });
  assert.deepEqual(b.usage(), { total: 4, max_calls: 5, by_kind: { snapshot: 1, trades: 2, liquidity: 1 }, retries: 1, rate_limited: 0, waited_ms: b.usage().waited_ms });
  await b.call("/d", { kind: "trades" });
  await assert.rejects(b.call("/e", { kind: "trades" }), BudgetStop);
  assert.equal(b.usage().total, 5);
  assert.equal(n, 5, "the provider was never called past the budget");
});
test("call budget: a reservation holds calls for its kind (capped at half the unspent budget) until used or released", async () => {
  const b = createCallBudget({ cg: async () => ({}), maxCalls: 6, retry: { maxRetries: 0 } });
  assert.equal(b.reserve("liquidity", 4), 3, "capped at half of the 6 unspent calls");
  for (let i = 0; i < 3; i++) await b.call("/t", { kind: "trades" });
  assert.equal(b.blockReason("trades"), "reserved");                     // the other 3 calls are held, but the ceiling is not reached
  await assert.rejects(b.call("/t", { kind: "trades" }), BudgetStop);
  await b.call("/l", { kind: "liquidity" });                              // using the hold shrinks it
  assert.equal(b.blockReason("trades"), "reserved");
  b.release("liquidity", 1);                                              // a pool finished early: give 1 back
  await b.call("/t", { kind: "trades" });
  b.release("liquidity");                                                 // everything else is given back
  assert.equal(b.blockReason("trades"), null);
  await b.call("/t", { kind: "trades" });
  assert.equal(b.usage().total, 6);
  assert.equal(b.blockReason("trades"), "call_budget");
});
test("call budget: after cancellation no provider call starts", async () => {
  let n = 0;
  const ac = new AbortController();
  const b = createCallBudget({ cg: async () => { n++; return {}; }, maxCalls: 10, signal: ac.signal });
  await b.call("/a", { kind: "snapshot" });
  ac.abort();
  await assert.rejects(b.call("/b", { kind: "trades" }), BudgetStop);
  assert.equal(n, 1);
});

/* ------------------------------------------------------- 429 accounting */
const e429 = () => Object.assign(new Error("slow down"), { httpStatus: 429, retryAfterMs: 1 });
const FAST_RETRY = { baseMs: 1, maxMs: 1 };
test("429 accounting: a retried 429 and a final 429 are each counted exactly once, for every kind of call", async () => {
  for (const kind of ["snapshot", "trades", "liquidity"]) {
    // one 429, then success: two requests, one retry, one 429 response
    let n = 0;
    const retried = createCallBudget({ cg: async () => { if (++n === 1) throw e429(); return {}; }, maxCalls: 10, retry: { maxRetries: 2, ...FAST_RETRY }, sleep: async () => {} });
    await retried.call("/x", { kind });
    let u = retried.usage();
    assert.deepEqual([kind, u.total, u.retries, u.rate_limited], [kind, 2, 1, 1]);
    // 429 on every attempt with one retry allowed: two 429 responses (the first retried, the second final)
    const terminal = createCallBudget({ cg: async () => { throw e429(); }, maxCalls: 10, retry: { maxRetries: 1, ...FAST_RETRY }, sleep: async () => {} });
    await assert.rejects(terminal.call("/x", { kind }), { httpStatus: 429 });
    u = terminal.usage();
    assert.deepEqual([kind, u.total, u.retries, u.rate_limited], [kind, 2, 1, 2]);
    // no retries allowed: the single 429 is final and still counted
    const none = createCallBudget({ cg: async () => { throw e429(); }, maxCalls: 10, retry: { maxRetries: 0 } });
    await assert.rejects(none.call("/x", { kind }), { httpStatus: 429 });
    u = none.usage();
    assert.deepEqual([kind, u.total, u.retries, u.rate_limited], [kind, 1, 0, 1]);
  }
});
test("429 accounting: other failures and a 429 that was never sent are not counted", async () => {
  const server5xx = createCallBudget({ cg: async () => { throw Object.assign(new Error("down"), { httpStatus: 503 }); }, maxCalls: 10, retry: { maxRetries: 1, ...FAST_RETRY }, sleep: async () => {} });
  await assert.rejects(server5xx.call("/x", { kind: "trades" }), { httpStatus: 503 });
  assert.equal(server5xx.usage().rate_limited, 0);
  // a provider that reports its send point throws a 429-shaped error only AFTER sending, so a gate abort before it is never a 429
  const gate = createRequestGate({ minGapMs: 400 });
  const cg = async (p, { signal, onSend } = {}) => { await gate.acquire(signal); onSend?.(); throw e429(); };
  cg.reportsSend = true;
  const ac = new AbortController();
  const b = createCallBudget({ cg, maxCalls: 10, signal: ac.signal, retry: { maxRetries: 0 } });
  await assert.rejects(b.call("/first", { kind: "trades" }), { httpStatus: 429 });
  const waiting = b.call("/second", { kind: "trades" }).catch(e => e.name);
  setTimeout(() => ac.abort(), 50);
  assert.equal(await waiting, "AbortError");
  assert.deepEqual([b.usage().total, b.usage().rate_limited], [1, 1]);
});

/** A provider function like server.js cg(): waits in a gate, then reports the send point through onSend. */
function gatedProvider(gate, log) {
  const cg = async (path, { signal, onSend } = {}) => {
    await gate.acquire(signal);
    onSend?.();
    log.push(path);
    return {};
  };
  cg.reportsSend = true;
  return cg;
}
test("F5-1: a call aborted while waiting in the gate is not charged, so charged calls equal requests actually sent", async () => {
  const gate = createRequestGate({ minGapMs: 400 });
  const sent = [];
  const ac = new AbortController();
  const b = createCallBudget({ cg: gatedProvider(gate, sent), maxCalls: 10, signal: ac.signal, retry: { maxRetries: 0 } });
  await b.call("/first", { kind: "snapshot" });                           // leaves at once
  const waiting = [b.call("/second", { kind: "trades" }), b.call("/third", { kind: "liquidity" })].map(p => p.catch(e => e.name));
  setTimeout(() => ac.abort(), 60);
  assert.deepEqual(await Promise.all(waiting), ["AbortError", "AbortError"]);
  assert.deepEqual(sent, ["/first"]);
  assert.equal(b.usage().total, sent.length, "charged calls equal sent requests");
  assert.deepEqual(b.usage().by_kind, { snapshot: 1 });
});
test("F5-1: concurrent callers cannot overshoot the ceiling even though charging happens at send time", async () => {
  const gate = createRequestGate({ minGapMs: 0 });
  const sent = [];
  const b = createCallBudget({ cg: gatedProvider(gate, sent), maxCalls: 5, retry: { maxRetries: 0 } });
  const results = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => b.call("/c" + i, { kind: "trades" })));
  assert.equal(results.filter(r => r.status === "fulfilled").length, 5);
  assert.equal(sent.length, 5);
  assert.equal(b.usage().total, 5);
  assert.ok(results.filter(r => r.status === "rejected").every(r => r.reason instanceof BudgetStop));
});
test("F5-1: a provider failure before the request is sent (for example a missing key) is not charged and frees its slot", async () => {
  let n = 0;
  const cg = async (path, { onSend } = {}) => { if (++n === 1) throw new Error("CoinGecko API key is missing"); onSend?.(); return {}; };
  cg.reportsSend = true;
  const b = createCallBudget({ cg, maxCalls: 1, retry: { maxRetries: 0 } });
  await assert.rejects(b.call("/x", { kind: "snapshot" }), /key is missing/);
  assert.equal(b.usage().total, 0);
  await b.call("/y", { kind: "snapshot" });                              // the whole 1-call budget is still available
  assert.equal(b.usage().total, 1);
});
test("cancellation reaches a retry wait: no further attempt is made and the call ends promptly", async () => {
  let n = 0;
  const cg = async () => { n++; throw Object.assign(new Error("busy"), { httpStatus: 503 }); };
  const ac = new AbortController();
  const b = createCallBudget({ cg, maxCalls: 10, signal: ac.signal, retry: { maxRetries: 3, baseMs: 5000, maxMs: 5000 } });
  const t = Date.now();
  const p = b.call("/x", { kind: "trades" });
  setTimeout(() => ac.abort(), 80);
  await assert.rejects(p, BudgetStop);
  assert.equal(n, 1, "the retry after the wait never started");
  assert.ok(Date.now() - t < 1500, `ended after ${Date.now() - t} ms, not after the 5 s backoff`);
  assert.equal(b.usage().total, 1);
});

/* ---------------------------------------------------------- client ip */
test("client ip: the default ignores every forwarding header", () => {
  const r = resolveClientIp({ remoteAddress: "10.0.0.5", headers: { "x-forwarded-for": "6.6.6.6, 7.7.7.7" } });
  assert.equal(r.key, "10.0.0.5");
  assert.equal(r.reliable, false);
});
test("client ip: with N trusted hops the Nth entry from the right is used, whatever the client wrote on the left", () => {
  const h = xff => ({ "x-forwarded-for": xff });
  assert.equal(resolveClientIp({ remoteAddress: "10.0.0.5", headers: h("1.1.1.1, 2.2.2.2, 3.3.3.3"), trustedHops: 1 }).key, "3.3.3.3");
  assert.equal(resolveClientIp({ remoteAddress: "10.0.0.5", headers: h("1.1.1.1, 2.2.2.2, 3.3.3.3"), trustedHops: 2 }).key, "2.2.2.2");
  assert.equal(resolveClientIp({ remoteAddress: "10.0.0.5", headers: h("spoof, 2.2.2.2"), trustedHops: 1 }).key, "2.2.2.2");
  assert.equal(resolveClientIp({ remoteAddress: "10.0.0.5", headers: h("9.9.9.9, 2.2.2.2"), trustedHops: 1 }).key, resolveClientIp({ remoteAddress: "10.0.0.5", headers: h("8.8.8.8, 2.2.2.2"), trustedHops: 1 }).key);
});
test("client ip: a chain shorter than the configured hops, or a non-IP entry, falls back to the socket address", () => {
  assert.equal(resolveClientIp({ remoteAddress: "10.0.0.5", headers: {}, trustedHops: 1 }).key, "10.0.0.5");
  assert.equal(resolveClientIp({ remoteAddress: "10.0.0.5", headers: { "x-forwarded-for": "1.1.1.1" }, trustedHops: 2 }).key, "10.0.0.5");
  assert.equal(resolveClientIp({ remoteAddress: "10.0.0.5", headers: { "x-forwarded-for": "garbage" }, trustedHops: 1 }).key, "10.0.0.5");
});
test("client ip: a single-value client-ip header is used only when it holds exactly one valid address", () => {
  const base = { remoteAddress: "10.0.0.5", clientIpHeader: "x-real-ip" };
  assert.equal(resolveClientIp({ ...base, headers: { "x-real-ip": "4.4.4.4" } }).key, "4.4.4.4");
  assert.equal(resolveClientIp({ ...base, headers: { "x-real-ip": "4.4.4.4, 5.5.5.5" } }).key, "10.0.0.5");
});
test("client ip: IPv4-mapped IPv6 is unwrapped and an IPv6 subnet shares one key", () => {
  assert.equal(normalizeIp("::ffff:203.0.113.9"), "203.0.113.9");
  assert.equal(normalizeIp("2001:db8:1:2:aaaa:bbbb:cccc:dddd"), normalizeIp("2001:db8:1:2:1::1"));
  assert.notEqual(normalizeIp("2001:db8:1:2::1"), normalizeIp("2001:db8:1:3::1"));
});

/* ---------------------------------------------------- F2 display / F8b */
test("F2: 99.96% is never displayed as 100% unless the run is fully covered", () => {
  assert.equal(formatCoveragePercent(0.9996, false), "99.9%");
  assert.equal(formatCoveragePercent(0.99999, false), "99.9%");
  assert.equal(formatCoveragePercent(1, false), "99.9%");
  assert.equal(formatCoveragePercent(1, true), "100%");
  assert.equal(formatCoveragePercent(0, false), "0%");
  assert.equal(formatCoveragePercent(0.0004, false), "<0.1%");
  assert.equal(formatCoveragePercent(0.5, false), "50.0%");
  assert.ok(coveragePercentNumber(0.9996, false) < 100);
  assert.equal(coveragePercentNumber(1, true), 100);
});
test("F2: the report text for a 99.96% partial run keeps the gap count and never says complete", () => {
  const text = describeTradeCoverage({
    status: "partial_error", is_partial: true, stop_reason: "slice_errors", in_period_count: 100,
    requested_period: { from: "2026-12-01T00:00:00.000Z", to: "2026-12-01T01:00:00.000Z" },
    observed: { earliest: "2026-12-01T00:00:00.000Z", latest: "2026-12-01T00:59:59.000Z" },
    coverage: { fraction: 0.9996, fully_covered: false, gap_count: 1, gaps: [[1, 2]], requested_seconds: 3600, covered_seconds: 3598 },
    retrieval: { calls: 4, stop_reason: "slice_errors", slices: { total: 2, failed: 1 } },
    partial_reasons: ["API error during retrieval"]
  });
  assert.doesNotMatch(text, /100(\.0)?%/);
  assert.doesNotMatch(text, /\b(complete|fully covered|whole period)\b/i);
  assert.match(text, /99\.9%/);
  assert.match(text, /1 uncovered gap\b/);
});
test("F8b: a requested end in the future is moved back by the clock-skew allowance; historical windows are unchanged", () => {
  const now = Date.parse("2026-12-10T12:00:00Z");
  const live = parseRange("2026-12-10T10:00:00Z", new Date(now).toISOString(), now);
  assert.equal(live.to, now - CLOCK_SKEW_MS);
  assert.equal(live.clamped_for_clock_skew, true);
  const past = parseRange("2026-12-09T02:00:00Z", "2026-12-09T05:00:00Z", now);
  assert.equal(past.from, Date.parse("2026-12-09T02:00:00Z"));
  assert.equal(past.to, Date.parse("2026-12-09T05:00:00Z"));
  assert.equal(past.clamped_for_clock_skew, false);
  assert.equal(parseRange(null, new Date(now - 1000).toISOString(), now).to, now - CLOCK_SKEW_MS);
});
