// Unit tests of lib/usagecap.js: daily reserve-and-settle accounting, the hard counter, and the monthly allowance check.
import test from "node:test";
import assert from "node:assert/strict";
import { UsageCapError, createUsageCap } from "../lib/usagecap.js";

const NOON = Date.parse("2026-12-10T12:00:00Z");
function setup(over = {}) {
  const clock = { t: NOON };
  const logs = [];
  const cap = createUsageCap({ dailyCap: 100, now: () => clock.t, log: m => logs.push(m), keyLagMargin: 0, ...over });
  return { cap, clock, logs };
}
/** One request leaving the process, exactly as cg() does it: the hard limit is checked, then the send is counted. */
const send = (cap, n = 1) => { for (let i = 0; i < n; i++) { cap.beforeSend(); cap.recordSend(); } };
const rejection = async promise => { try { await promise; } catch (e) { return e; } return null; };

/* ------------------------------------------------------------ reserve and settle */
test("settling releases only the calls that were reserved but never sent", async () => {
  const { cap } = setup();
  const r = await cap.admit(60);
  cap.within(r, () => send(cap, 10));
  assert.deepEqual(r.settle(), { released: 50, sent: 10, units: 60 });
  assert.equal(cap.snapshot().sent_today, 10);
  assert.equal(cap.snapshot().unsent_held, 0);
  await cap.admit(90);                                              // 10 sent + 90 = 100
  assert.ok(await rejection(cap.admit(1)) instanceof UsageCapError);
});
test("calls that were sent are never refunded, whether the request succeeded, failed, timed out or was aborted", async () => {
  const { cap } = setup();
  const r = await cap.admit(10);
  const outcomes = [async () => "ok", async () => { throw new Error("HTTP 500"); }, async () => { throw new Error("timeout"); }, async () => { throw Object.assign(new Error("aborted"), { name: "AbortError" }); }];
  for (const outcome of outcomes) {
    await cap.within(r, async () => { cap.beforeSend(); cap.recordSend(); try { await outcome(); } catch { /* the provider failed AFTER the send */ } });
  }
  assert.equal(cap.snapshot().sent_today, 4);
  r.settle();
  assert.equal(cap.snapshot().sent_today, 4, "settling does not change the count of sent calls");
});
test("a reservation that never sent anything (client gone before the first request, validation failure) is fully released", async () => {
  const { cap } = setup();
  const r = await cap.admit(100);
  assert.ok(await rejection(cap.admit(1)), "all of the day is held while the work is open");
  assert.equal(r.settle().released, 100);
  await cap.admit(100);
});
test("settling twice releases nothing the second time", async () => {
  const { cap } = setup();
  const r = await cap.admit(60);
  assert.equal(r.settle().released, 60);
  assert.equal(r.settle().released, 0);
  await cap.admit(100);
  assert.ok(await rejection(cap.admit(1)), "the capacity was not inflated by the second settle");
});
test("work that sends more than it reserved is still counted in full", async () => {
  const { cap, logs } = setup();
  const r = await cap.admit(5);
  cap.within(r, () => send(cap, 8));
  assert.deepEqual(r.settle(), { released: 0, sent: 8, units: 5 });
  assert.equal(cap.snapshot().sent_today, 8);
  assert.ok(logs.some(l => /sent 8 calls but had reserved 5/.test(l)));
});
test("calls are attributed to their own reservation even when two pieces of work interleave", async () => {
  const { cap } = setup();
  const a = await cap.admit(20), b = await cap.admit(20);
  await Promise.all([
    cap.within(a, async () => { send(cap, 3); await new Promise(r => setTimeout(r, 5)); send(cap, 3); }),
    cap.within(b, async () => { await new Promise(r => setTimeout(r, 2)); send(cap, 4); })
  ]);
  assert.deepEqual([a.settle().sent, b.settle().sent], [6, 4]);
});

/* ------------------------------------------------------------ crashes and restarts */
test("a reservation that is never settled (work that never finished) keeps holding its unsent calls", async () => {
  const { cap } = setup();
  const r = await cap.admit(80);
  cap.within(r, () => send(cap, 5));                                // ... and then the work disappears without settling
  assert.ok(await rejection(cap.admit(30)), "5 sent + 75 unsent held + 30 would exceed 100");
  await cap.admit(20);                                              // 5 + 75 + 20 = 100
});
test("RESTART LIMITATION: a new instance, which is what a restarted process has, starts again from zero", async () => {
  const before = setup();
  const r = await before.cap.admit(100);
  before.cap.within(r, () => send(before.cap, 100));
  assert.ok(await rejection(before.cap.admit(1)), "the first instance is exhausted");
  const afterRestart = setup();                                     // nothing is persisted: this is the documented limitation
  assert.equal(afterRestart.cap.snapshot().sent_today, 0);
  await afterRestart.cap.admit(100);
});

/* ------------------------------------------------------------ daily exhaustion */
test("daily exhaustion refuses admission with the seconds until 00:00 UTC, and the next UTC day starts empty", async () => {
  const { cap, clock } = setup();
  const r = await cap.admit(100);
  cap.within(r, () => send(cap, 100));
  r.settle();
  const e = await rejection(cap.admit(1));
  assert.ok(e instanceof UsageCapError);
  assert.equal(e.reason, "daily_cap");
  assert.equal(e.statusCode, 503);
  assert.equal(e.retryAfterSeconds, 12 * 3600, "12:00 UTC is exactly 12 hours before the reset");
  clock.t = Date.parse("2026-12-10T23:59:59.500Z");
  assert.equal((await rejection(cap.admit(1))).retryAfterSeconds, 1, "never less than one second");
  clock.t = Date.parse("2026-12-11T00:00:01Z");
  assert.equal(cap.snapshot().sent_today, 0);
  await cap.admit(100);
});
test("the hard counter refuses a request at the send point once the cap is reached, whatever the reservations say", async () => {
  const { cap } = setup({ dailyCap: 10 });
  const r = await cap.admit(10);
  cap.within(r, () => send(cap, 10));
  assert.throws(() => cap.beforeSend(), e => e instanceof UsageCapError && e.reason === "daily_cap");
  assert.equal(cap.snapshot().sent_today, 10, "a refused request is not counted");
  const unreserved = setup({ dailyCap: 3 });                        // e.g. /key reads: counted although they hold no reservation
  send(unreserved.cap, 3);
  assert.throws(() => unreserved.cap.beforeSend(), UsageCapError);
});
test("concurrent admissions cannot pass on the same remaining capacity", async () => {
  const { cap } = setup();
  const results = await Promise.allSettled(Array.from({ length: 10 }, () => cap.admit(30)));
  assert.equal(results.filter(r => r.status === "fulfilled").length, 3);
  const withKey = setup({ monthlyReserve: 10, fetchKey: async () => { await new Promise(r => setTimeout(r, 10)); return { current_remaining_monthly_calls: 1_000_000 }; } });
  const results2 = await Promise.allSettled(Array.from({ length: 10 }, () => withKey.cap.admit(30)));
  assert.equal(results2.filter(r => r.status === "fulfilled").length, 3, "also when each admission waits for the /key reading");
});
test("progress is announced once at 50%, 80% and 100% of the daily cap", async () => {
  const { cap, logs } = setup();
  send(cap, 100);
  assert.equal(logs.filter(l => /threshold reached/.test(l)).length, 3);
  assert.ok(logs.some(l => /50% threshold/.test(l)) && logs.some(l => /80% threshold/.test(l)) && logs.some(l => /100% threshold/.test(l)));
});
test("a cap of 0 disables the daily limit; units must be a positive whole number", async () => {
  const { cap } = setup({ dailyCap: 0 });
  await cap.admit(1_000_000);
  send(cap, 500);
  for (const bad of [0, -1, 1.5, "3", NaN]) assert.ok((await rejection(cap.admit(bad))) instanceof RangeError, String(bad));
});

/* ------------------------------------------------------------ monthly allowance (/key) */
const keyReply = (remaining, extra = {}) => ({ current_remaining_monthly_calls: remaining, ...extra });
test("monthly reserve: admission stops when the estimate minus the unsent reservations and the request would fall below the reserve", async () => {
  const { cap } = setup({ dailyCap: 0, monthlyReserve: 9000, fetchKey: async () => keyReply(10_000) });
  await cap.admit(500);                                             // 10000 - 500 = 9500 >= 9000
  const e = await rejection(cap.admit(600));                        // 10000 - 500 held - 600 = 8900 < 9000
  assert.ok(e instanceof UsageCapError);
  assert.equal(e.reason, "monthly_reserve");
  assert.equal(e.retryAfterSeconds, 3600);
});
test("monthly reserve: calls sent after the reading lower the estimate before the next reading", async () => {
  const { cap } = setup({ dailyCap: 0, monthlyReserve: 9000, fetchKey: async () => keyReply(10_000) });
  const first = await cap.admit(100);
  first.settle();
  send(cap, 600);                                                   // 600 sent after the reading, not yet visible in /key
  assert.equal((await rejection(cap.admit(500))).reason, "monthly_reserve");   // 10000 - 600 - 500 = 8900
  await cap.admit(400);                                             // 10000 - 600 - 400 = 9000
});
test("the /key reading is itself counted as a call, not assumed free", async () => {
  // fetchKey sends through cg(), so it passes the hard counter. Estimate = remaining - 1 (the /key call) - units.
  const make = remaining => {
    const ctx = setup({ dailyCap: 0, monthlyReserve: 9000, fetchKey: async () => { ctx.cap.beforeSend(); ctx.cap.recordSend(); return keyReply(remaining); } });
    return ctx;
  };
  const low = make(10_000);
  assert.equal((await rejection(low.cap.admit(1000))).reason, "monthly_reserve");   // 10000 - 1 - 1000 = 8999 < 9000
  assert.equal(low.cap.snapshot().sent_today, 1);
  await make(10_001).cap.admit(1000);                                                // 10001 - 1 - 1000 = 9000
});
test("the lag margin is subtracted from the reported remaining credits", async () => {
  const { cap } = setup({ dailyCap: 0, monthlyReserve: 9000, keyLagMargin: 100, fetchKey: async () => keyReply(10_000) });
  assert.equal((await rejection(cap.admit(901))).reason, "monthly_reserve");        // 10000 - 100 - 901 = 8999
  await cap.admit(900);
});
test("the lower of the reported remaining credits and (credit - used) is trusted", async () => {
  const { cap } = setup({ monthlyReserve: 9000, fetchKey: async () => keyReply(10_000, { monthly_call_credit: 500_000, current_total_monthly_calls: 499_500 }) });
  assert.equal((await rejection(cap.admit(1))).reason, "monthly_reserve");          // min(10000, 500) = 500
});
test("the /key reading is cached for the refresh interval and refreshed after it", async () => {
  let reads = 0;
  const { cap, clock } = setup({ monthlyReserve: 10, keyRefreshMs: 60_000, fetchKey: async () => { reads++; return keyReply(1_000_000); } });
  for (let i = 0; i < 5; i++) (await cap.admit(1)).settle();
  assert.equal(reads, 1);
  clock.t += 61_000;
  (await cap.admit(1)).settle();
  assert.equal(reads, 2);
});
test("fail closed: no usable /key reading means no new work, and failures are not retried in a tight loop", async () => {
  let reads = 0, mode = "fail";
  const { cap, clock } = setup({ monthlyReserve: 10, keyRetryMs: 30_000, fetchKey: async () => { reads++; if (mode === "fail") throw new Error("HTTP 500"); return keyReply(1_000_000); } });
  const e = await rejection(cap.admit(1));
  assert.equal(e.reason, "monthly_unverified");
  assert.equal(e.retryAfterSeconds, 60);
  assert.equal((await rejection(cap.admit(1))).reason, "monthly_unverified");
  assert.equal(reads, 1, "the second attempt within the back-off did not call /key again");
  clock.t += 31_000; mode = "ok";
  await cap.admit(1);
  assert.equal(reads, 2);
});
test("fail closed: malformed /key answers are failures", async () => {
  for (const payload of [{}, null, "text", keyReply(-1), keyReply("100"), keyReply(1.5), keyReply(null), keyReply(NaN)]) {
    const { cap } = setup({ monthlyReserve: 10, fetchKey: async () => payload });
    assert.equal((await rejection(cap.admit(1)))?.reason, "monthly_unverified", JSON.stringify(payload));
  }
});
test("a good reading is used while it is fresh enough, and is no longer trusted once older than the stale limit", async () => {
  let fail = false;
  const { cap, clock } = setup({ monthlyReserve: 10, keyRefreshMs: 60_000, keyRetryMs: 1000, keyMaxStaleMs: 600_000, fetchKey: async () => { if (fail) throw new Error("down"); return keyReply(1_000_000); } });
  (await cap.admit(1)).settle();
  fail = true;
  clock.t += 120_000;                                               // stale for refresh purposes, still inside the stale limit
  (await cap.admit(1)).settle();
  clock.t += 600_000;                                               // now beyond the stale limit and /key is still down
  assert.equal((await rejection(cap.admit(1))).reason, "monthly_unverified");
});
test("monthly check off: /key is never read", async () => {
  let reads = 0;
  const { cap } = setup({ monthlyReserve: 0, fetchKey: async () => { reads++; return keyReply(0); } });
  await cap.admit(1);
  assert.equal(reads, 0);
});
