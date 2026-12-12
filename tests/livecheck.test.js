// Offline tests of scripts/live-check.mjs call accounting. The script runs as a real child process against two LOCAL mock
// servers (a fake Understory server and a fake CoinGecko), so no real network access and no real credentials are used.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { LIMITS, runInvestigation } from "../lib/investigate.js";
import { createCallBudget } from "../lib/callbudget.js";
import { MINT, pool, snapshot } from "./fixtures.js";
import { genRows, makeProvider } from "./provider.js";

const SCRIPT = fileURLToPath(new URL("../scripts/live-check.mjs", import.meta.url));
const FAKE_KEY = "fake-live-check-key-0123456789";
const FROM_S = Date.parse("2026-12-01T00:00:00Z") / 1000, TO_S = FROM_S + 3599;
const RANGE = { from: FROM_S * 1000, to: (TO_S + 1) * 1000 - 1 };

/** A real investigation produced by the real engine against an in-memory provider: 3 snapshot calls, trades, 2 LP pools. */
async function buildInvestigation() {
  const provider = makeProvider(genRows(120, FROM_S, TO_S));
  const cg = async (path, o) => {
    if (/liquidity_events/.test(path)) return { data: [], meta: {} };
    if (/trades\/range/.test(path)) return provider(path, o);
    return {};
  };
  const budget = createCallBudget({ cg, maxCalls: 25, retry: { maxRetries: 0 } });
  for (let i = 0; i < 3; i++) await budget.call("/snapshot" + i, { kind: "snapshot" });
  const snap = snapshot([pool({ pool_address: "PoolA", liquidity_usd: 50000 }), pool({ pool_address: "PoolB", liquidity_usd: 10 })]);
  const inv = await runInvestigation({ cg, snapshot: snap, range: RANGE, limits: { ...LIMITS, maxCalls: 25, tradePageSize: 50, minCallGapMs: 0, maxRetries: 0, concurrency: 2 }, budget });
  return { inv, rows: genRows(120, FROM_S, TO_S) };
}

const listen = handler => new Promise(resolve => { const s = http.createServer(handler); s.listen(0, "127.0.0.1", () => resolve(s)); });

/** Runs the script once. `mutate` edits a copy of the investigation before the fake server returns it. */
async function runScript(base, { flags = [], mutate = x => x, failTrades = false, keyReads = [100, 107], env = {} } = {}) {
  const cgLog = [];
  const provider = makeProvider(base.rows);
  let keyCall = 0, understoryHits = 0;
  const cgServer = await listen(async (req, res) => {
    const url = new URL(req.url, "http://x");
    cgLog.push(url.pathname);
    const send = (status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (url.pathname === "/key") return send(200, { current_total_monthly_calls: keyReads[Math.min(keyCall++, keyReads.length - 1)] });
    if (/\/trades\/range$/.test(url.pathname)) {
      if (failTrades) return send(500, { error: "boom" });
      return send(200, await provider(url.pathname + url.search));
    }
    if (/liquidity_events$/.test(url.pathname)) return send(200, { data: [] });
    send(404, {});
  });
  const appServer = await listen((req, res) => {
    understoryHits++;
    const body = JSON.stringify(mutate(structuredClone(base.inv)));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(body);
  });
  try {
    const child = spawn(process.execPath, [SCRIPT, MINT, "--from=2026-12-01T00:00", "--to=2026-12-01T01:00", ...flags], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: process.env.PATH, COINGECKO_API_KEY: FAKE_KEY,
        LIVE_CHECK_SERVER_URL: `http://127.0.0.1:${appServer.address().port}`, LIVE_CHECK_COINGECKO_BASE: `http://127.0.0.1:${cgServer.address().port}`, ...env }
    });
    let out = "";
    child.stdout.on("data", d => (out += d)); child.stderr.on("data", d => (out += d));
    const code = await new Promise(resolve => child.on("close", resolve));
    return { code, out, cgLog, understoryHits };
  } finally {
    cgServer.close(); appServer.close();
  }
}
const lines = out => out.split(/\r?\n/);
const line = (out, re) => lines(out).find(l => re.test(l));
const passes = (out, name) => lines(out).some(l => l.startsWith("PASS ") && l.includes(name));
const fails = (out, name) => lines(out).some(l => l.startsWith("FAIL ") && l.includes(name));

test("live-check: prints provider_calls and a server / direct / combined breakdown that matches what CoinGecko actually received", async () => {
  const base = await buildInvestigation();
  const pc = base.inv.provider_calls;
  assert.equal(base.inv.liquidity.coverage.filter(c => c.queried).length, 2, "fixture queried two pools");
  const r = await runScript(base, { flags: ["--max-total-calls=40", "--server-budget=25"] });
  assert.equal(r.code, 0, r.out);
  // the complete provider_calls object is printed
  for (const k of ["total", "max_calls", "by_kind", "retries", "rate_limited", "waited_ms"]) assert.ok(r.out.includes(`"${k}"`), `provider_calls field ${k} is printed`);
  assert.ok(r.out.includes(`"total": ${pc.total}`));
  // 2 /key reads + 1 trades comparison + 1 per queried pool
  const direct = 2 + 1 + 2;
  assert.equal(r.cgLog.length, direct, "CoinGecko received exactly the direct calls the script reports");
  assert.equal(r.cgLog.filter(p => p === "/key").length, 2);
  assert.ok(new RegExp(`Server investigation calls : ${pc.total} `).test(r.out));
  assert.ok(new RegExp(`Live-check direct calls    : ${direct} \\(key 2, trades-comparison 1, lp-comparison 2\\)`).test(r.out));
  assert.ok(new RegExp(`Combined total             : ${pc.total + direct} of overall ceiling 40 \\(configured\\)`).test(r.out));
  for (const name of ["provider_calls is present and complete", "server calls do not exceed the server budget", "server is running with the expected budget",
    "by_kind counts sum to the total", "trade engine calls agree with by_kind.trades", "no comparison call was skipped", "combined calls are within the overall ceiling"]) {
    assert.ok(passes(r.out, name), `PASS ${name}`);
  }
  assert.ok(!r.out.includes(FAKE_KEY), "the key is never printed");
});

test("live-check: the credit-balance counter is shown only as secondary corroboration and never decides pass or fail", async () => {
  const base = await buildInvestigation();
  const r = await runScript(base, { flags: ["--max-total-calls=40"], keyReads: [100, 999999] });
  assert.equal(r.code, 0, "a wildly different credit delta does not fail the run");
  assert.match(r.out, /Credit counter \(SECONDARY corroboration only, NOT proof of the call counts\): before 100, after 999999, delta 999899/);
  assert.match(r.out, /can lag/);
  assert.match(r.out, /never passes or fails/);
  const r2 = await runScript(base, { flags: ["--max-total-calls=40"], keyReads: [5, 5] });   // a delta of 0 does not hide a real difference either
  assert.equal(r2.code, 0);
  assert.equal(r2.cgLog.length, 5);
});

test("live-check: a ceiling that cannot cover the comparison calls skips them and fails clearly, never exceeding the ceiling", async () => {
  const base = await buildInvestigation();
  const total = base.inv.provider_calls.total;
  const r = await runScript(base, { flags: [`--max-total-calls=${total + 2}`] });
  assert.equal(r.code, 1);
  assert.equal(r.cgLog.length, 2, "only the two /key reads were sent");
  assert.match(r.out, /SKIPPED trades-comparison/);
  assert.match(r.out, /SKIPPED lp-comparison/);
  assert.ok(fails(r.out, "no comparison call was skipped because of the ceiling"));
  assert.ok(passes(r.out, "combined calls are within the overall ceiling"), "the ceiling itself was respected");
});
test("live-check: a combined total over the ceiling fails with a clear message and stops further direct calls", async () => {
  const base = await buildInvestigation();
  const total = base.inv.provider_calls.total;
  const r = await runScript(base, { flags: [`--max-total-calls=${total}`] });         // the server alone already uses the whole ceiling
  assert.equal(r.code, 1);
  assert.ok(fails(r.out, "no comparison call was skipped"));
  assert.equal(r.cgLog.length, 1, "after the investigation no direct call fit under the ceiling");
  const over = await runScript(base, { flags: [`--max-total-calls=${total - 1}`] });  // the investigation itself exceeded it
  assert.equal(over.code, 1);
  assert.ok(fails(over.out, "combined calls are within the overall ceiling"), over.out);
  assert.match(over.out, new RegExp(`${total} server \\+ 1 direct = ${total + 1} <= ${total - 1}`));
});
test("live-check: it refuses to start when the ceiling cannot cover the server budget plus the minimum direct calls", async () => {
  const base = await buildInvestigation();
  const r = await runScript(base, { flags: ["--server-budget=25", "--max-total-calls=27"] });
  assert.equal(r.code, 2);
  assert.match(r.out, /Refusing to start/);
  assert.equal(r.cgLog.length, 0);
  assert.equal(r.understoryHits, 0, "the investigation was not even started");
  const bad = await runScript(base, { flags: ["--max-total-calls=abc"] });
  assert.equal(bad.code, 2);
  assert.equal(bad.cgLog.length, 0);
});

test("live-check: inconsistent provider_calls are caught", async () => {
  const base = await buildInvestigation();
  const cases = [
    ["by_kind counts sum to the total", pc => { pc.by_kind.liquidity += 1; }],
    ["server calls do not exceed the server budget", pc => { pc.total = pc.max_calls + 1; pc.by_kind.liquidity += pc.total - Object.values(pc.by_kind).reduce((s, n) => s + n, 0); }],
    ["trade engine calls agree with by_kind.trades", pc => { pc.by_kind.trades += 1; pc.total += 1; }],
  ];
  for (const [name, edit] of cases) {
    const r = await runScript(base, { flags: ["--max-total-calls=60"], mutate: inv => { edit(inv.provider_calls); return inv; } });
    assert.equal(r.code, 1, name);
    assert.ok(fails(r.out, name), `${name}\n${r.out}`);
  }
  const wrongBudget = await runScript(base, { flags: ["--max-total-calls=60", "--server-budget=10"], mutate: inv => inv });
  assert.equal(wrongBudget.code, 1);
  assert.ok(fails(wrongBudget.out, "server is running with the expected budget"));
  const missing = await runScript(base, { flags: ["--max-total-calls=60"], mutate: inv => { delete inv.provider_calls; return inv; } });
  assert.equal(missing.code, 1);
  assert.ok(fails(missing.out, "provider_calls is present and complete"));
  assert.ok(fails(missing.out, "combined calls are within the overall ceiling"), "an unknown server total cannot be accepted as within the ceiling");
});

test("live-check: a failed direct request is still counted and reported, not hidden", async () => {
  const base = await buildInvestigation();
  const r = await runScript(base, { flags: ["--max-total-calls=40"], failTrades: true });
  assert.equal(r.code, 1);
  assert.ok(fails(r.out, "trade comparison request"));
  assert.equal(r.cgLog.length, 5, "the failed request was still a request");
  assert.match(r.out, /Live-check direct calls    : 5 \(key 2, trades-comparison 1, lp-comparison 2\)/);
});

test("live-check: the API key can only be sent to a local address", async () => {
  const base = await buildInvestigation();
  const r = await runScript(base, { env: { LIVE_CHECK_COINGECKO_BASE: "https://example.com/api" } });
  assert.equal(r.code, 2);
  assert.match(r.out, /must point to a local address/);
  assert.equal(r.cgLog.length, 0);
  assert.ok(!r.out.includes(FAKE_KEY));
});
