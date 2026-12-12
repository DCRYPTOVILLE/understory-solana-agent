import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { LIMITS, buildAiContext, runInvestigation } from "../lib/investigate.js";
import { mergeTimeline } from "../public/core.js";
import { MINT, OTHER, RANGE, T0, WSOL, fakeCg, httpError, lpRow, pool, snapshot, tradeRow } from "./fixtures.js";

const NOW = T0 + 8 * 24 * 3600e3;
const inv = (cfg, snap, limits = {}) => runInvestigation({ cg: fakeCg(cfg), snapshot: snap, range: RANGE, limits: { ...LIMITS, ...limits }, now: NOW });

/* ---------- timeline accounting (the "1,713 events" question) ---------- */
test("every retrieved trade, buys and sells, is one timeline entry; the default filter only hides buys", async () => {
  const rows = Array.from({ length: 3000 }, (_, i) => tradeRow({ n: i + 1, at: RANGE.to - i * 100, kind: i % 5 < 2 ? "buy" : "sell" }));
  const pages = []; for (let i = 0; i < rows.length; i += 300) pages.push(rows.slice(i, i + 300));
  const r = await inv({ trades: pages, lp: { PoolA: [[lpRow({ n: 1, at: RANGE.to - 5 }), lpRow({ n: 2, at: RANGE.to - 6, kind: "add" }), lpRow({ n: 3, at: RANGE.to - 7 })]] } }, snapshot(), { tradeMaxPages: 10, splitAfterPages: 1000 });   // this fixture ignores time windows, so keep one cursor chain
  assert.equal(r.trades.length, 3000);
  assert.equal(r.stats.buy_count + r.stats.sell_count, 3000);
  const tl = mergeTimeline(r.liquidity.events, r.trades);
  assert.equal(tl.length, 3003);
  assert.equal(r.timeline_size, 3003);
  const n = c => tl.filter(e => e.category === c).length;
  assert.equal(n("SWAP_BUY"), r.stats.buy_count);
  assert.equal(n("SWAP_SELL"), r.stats.sell_count);
  // The UI's default filter (LP add/remove + sells, buys hidden) therefore shows sells + LP events only.
  assert.equal(n("SWAP_SELL") + n("LP_ADD") + n("LP_REMOVE"), r.stats.sell_count + 3);
  assert.ok(n("SWAP_SELL") + 3 < 3003);
});

/* ---------- pool selection ---------- */
test("unsupported-DEX pools never consume the supported-pool query allowance", async () => {
  const unsupported = [1, 2, 3].map(i => pool({ pool_address: `Raydium${i}`, dex: "raydium-clmm", liquidity_usd: 9e6 - i }));
  const supported = [["S1", 100], ["S2", 500], ["S3", 300]].map(([a, l]) => pool({ pool_address: a, dex: "pumpswap", liquidity_usd: l }));
  const cg = fakeCg({ trades: [[]], lp: { S1: [[]], S2: [[]], S3: [[]] } });
  const r = await runInvestigation({ cg, snapshot: snapshot([...unsupported, ...supported]), range: RANGE, limits: { ...LIMITS, lpMaxPools: 2 }, now: NOW });
  const st = a => r.liquidity.coverage.find(c => c.pool_address === a).status;
  assert.equal(st("S2"), "queried_empty");            // highest liquidity first
  assert.equal(st("S3"), "queried_empty");
  assert.equal(st("S1"), "not_queried_limit");        // only the third supported pool is dropped
  assert.ok(["Raydium1", "Raydium2", "Raydium3"].every(a => st(a) === "unsupported_dex"));
  assert.ok(!cg.calls.some(c => c.includes("Raydium")));
  assert.equal(cg.calls.filter(c => c.includes("liquidity_events")).length, 2);
});

test("a supported pool whose mints exclude the investigated token does not use an allowance slot", async () => {
  const mismatch = pool({ pool_address: "Mismatch", dex: "pumpswap", liquidity_usd: 9e9, base_token_mint: OTHER, quote_token_mint: WSOL });
  const ok = pool({ pool_address: "Good", dex: "pumpswap", liquidity_usd: 1 });
  const r = await runInvestigation({ cg: fakeCg({ trades: [[]], lp: { Good: [[]] } }), snapshot: snapshot([mismatch, ok]), range: RANGE, limits: { ...LIMITS, lpMaxPools: 1 }, now: NOW });
  assert.equal(r.liquidity.coverage.find(c => c.pool_address === "Good").status, "queried_empty");
  assert.equal(r.liquidity.coverage.find(c => c.pool_address === "Mismatch").status, "not_queried_pool_mismatch");
});

/* ---------- LP pagination ---------- */
test("LP failure on a later page keeps earlier events and reports the pool as incomplete", async () => {
  const at = h => RANGE.to - h * 3600e3;
  const r = await inv({ trades: [[]], lp: { PoolA: [[lpRow({ n: 1, at: at(1) })], httpError(502, "bad gateway")] } }, snapshot());
  const c = r.liquidity.coverage[0];
  assert.equal(c.status, "queried_partial");
  assert.equal(c.truncated, true);
  assert.equal(c.error.message, "bad gateway");
  assert.equal(r.liquidity.events.length, 1);
  assert.ok(r.limitations.some(l => /incomplete/.test(l)));
});

test("LP events after the period end are excluded and the cursor is passed back unchanged", async () => {
  const late = lpRow({ n: 1, at: RANGE.to + 3600e3 });
  const inside = lpRow({ n: 2, at: RANGE.to - 3600e3 });
  const cg = fakeCg({ trades: [[]], lp: { PoolA: [[late], [inside]] } });
  const r = await runInvestigation({ cg, snapshot: snapshot(), range: RANGE, limits: LIMITS, now: NOW });
  assert.deepEqual(r.liquidity.events.map(e => e.id), [inside.id]);
  assert.equal(r.liquidity.coverage[0].outside_period_excluded, 1);
  const second = cg.calls.filter(c => c.includes("liquidity_events"))[1];
  assert.match(second, /cursor=c1/);
});

/* ---------- time budget / pool discovery failure ---------- */
test("a trade-pagination time budget marks the dataset partial instead of hanging", async () => {
  const cg = fakeCg({ trades: [Array.from({ length: 2 }, (_, i) => tradeRow({ n: i + 1, at: RANGE.to - i * 1000 }))], forever: true });
  let n = 0;
  const slow = async p => { await new Promise(r => setTimeout(r, 30)); const res = await cg(p); if (/trades\/range/.test(p)) { n++; res.data = res.data.map((x, i) => ({ ...x, id: x.id + "_" + n + "_" + i })); } return res; };
  const r = await runInvestigation({ cg: slow, snapshot: snapshot([pool({ dex: "raydium" })]), range: RANGE, limits: { ...LIMITS, timeBudgetMs: 50 }, now: NOW });
  assert.equal(r.trades_meta.status, "partial_time");
  assert.equal(r.trades_meta.is_partial, true);
  assert.ok(r.trades_meta.pages >= 1 && r.trades_meta.pages < LIMITS.maxCalls);
  assert.match(r.trades_meta.coverage_text, /time budget/);
  assert.equal(r.stats.is_partial, true);
  assert.ok(r.findings.some(f => f.code === "TRADE_COVERAGE_PARTIAL"));
});

test("a failed pool lookup is reported as discovery failure, not as 'no pools'", async () => {
  const snap = { ...snapshot([]), data_gaps: { pools: { message: "rate limited", code: null } } };
  const r = await inv({ trades: [[]] }, snap);
  assert.match(r.liquidity.summary.text, /Pool discovery failed \(rate limited\)/);
  assert.ok(r.limitations.some(l => /Pool discovery failed/.test(l)));
  assert.equal(r.liquidity.summary.queried, 0);
});

/* ---------- memory: only the compact packet is retained for the AI ---------- */
test("the AI evidence packet stays small however many trades were retrieved", async () => {
  const rows = Array.from({ length: 3000 }, (_, i) => tradeRow({ n: i + 1, at: RANGE.to - i * 100 }));
  const pages = []; for (let i = 0; i < rows.length; i += 300) pages.push(rows.slice(i, i + 300));
  const r = await inv({ trades: pages, lp: { PoolA: [[]] } }, snapshot(), { splitAfterPages: 1000 });   // fixture ignores time windows: keep one cursor chain
  const full = JSON.stringify(r).length, packet = JSON.stringify(buildAiContext(r)).length;
  assert.ok(full > 1_000_000, "full investigation is large");
  assert.ok(packet < 40_000, `packet is ${packet} bytes`);
  assert.equal(buildAiContext(r).kind, "investigation");
  assert.ok(!("trades" in buildAiContext(r)));
});

/* ---------- deployment: boots without .env, honours PORT, never serves secrets ---------- */
test("server starts with plain `node server.js`, no .env file, binds PORT, and leaks no secrets", async () => {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const SECRET = "test-secret-key-value-9f3a1c";
  const cwd = mkdtempSync(`${tmpdir()}/understory-`);                       // no .env here
  const server = fileURLToPath(new URL("../server.js", import.meta.url));
  const child = spawn(process.execPath, [server], { cwd, env: { PATH: process.env.PATH, PORT: String(port), COINGECKO_API_KEY: SECRET, OPENAI_API_KEY: SECRET + "-ai" }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", d => (out += d)); child.stderr.on("data", d => (out += d));
  try {
    let up = false;
    for (let i = 0; i < 60 && !up; i++) { try { await fetch(`http://127.0.0.1:${port}/api/health`); up = true; } catch { await new Promise(r => setTimeout(r, 100)); } }
    assert.ok(up, "server did not start: " + out);
    const get = async p => { const r = await fetch(`http://127.0.0.1:${port}${p}`); return { status: r.status, text: await r.text(), type: r.headers.get("content-type") }; };
    const health = await get("/api/health");
    assert.equal(health.status, 200);
    assert.deepEqual(JSON.parse(health.text), { status: "ok", service: "Understory", ai_configured: true, coingecko_configured: true });
    const served = [];
    for (const p of ["/", "/app.js", "/core.js", "/styles.css"]) { const r = await get(p); assert.equal(r.status, 200, p); served.push(r.text); }
    assert.match((await get("/core.js")).type, /javascript/);
    for (const p of ["/.env", "/server.js", "/package.json", "/lib/investigate.js", "/..%2Fserver.js", "/%2e%2e/server.js", "/api/nope"]) {
      const r = await get(p); assert.equal(r.status, 404, p); served.push(r.text);
    }
    const bad = await get("/api/token?address=not-a-mint"); assert.equal(bad.status, 400); served.push(bad.text);
    const badRange = await get(`/api/investigate?address=${MINT}&from=2026-01-01T00:00:00Z&to=2026-03-01T00:00:00Z`); assert.equal(badRange.status, 400); served.push(badRange.text);
    for (const t of served) { assert.ok(!t.includes(SECRET), "secret leaked in a response"); }
    assert.ok(!out.includes(SECRET), "secret printed to the server log");
  } finally { child.kill(); }
});
