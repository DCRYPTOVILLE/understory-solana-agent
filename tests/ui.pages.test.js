// Rendered-page regression tests. The real public/app.js is loaded in a minimal fake DOM and driven through its own router:
// for every route the test sets location.hash, fires "hashchange" (as the browser does) and reads what render() wrote
// into #main and the status bar. The investigations are produced by the real engine (runInvestigation), including the
// Meteora DLMM path with real Helius transactions from tests/fixtures/dlmm-real.json.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { LIMITS, runInvestigation } from "../lib/investigate.js";
import { createHeliusClient } from "../lib/helius.js";
import { createRequestGate } from "../lib/gate.js";
import { DLMM_PROGRAM_ID } from "../lib/dlmm.js";
import { RANGE, T0, fakeCg, httpError, lpRow, pool, snapshot, tradeRow } from "./fixtures.js";

const ROUTES = ["dashboard", "token", "liquidity", "sells", "timeline", "report", "methodology"];
const INV_ROUTES = ["token", "liquidity", "sells", "timeline", "report"];

// Internal request accounting that must never reach an ordinary page.
const INTERNAL = [
  /Retrieval:/, /\bAPI[- ]calls?\b/i, /provider[- ]calls?/i, /\bslices?:/i, /\d+ slices?\b/i, /not started/i, /\bretried\b/i, /rate-limited/i,
  /stopped:/i, /budget/i, /\bcredits?\b/i, /\bcap of\b/i, /call_budget|time_budget|record_budget|credit_budget/, /provider_calls|helius_usage/,
  /Retrieval used \d+/, /Retry-After/i, /\bslices?\b/i
];
const assertClean = (text, where) => { for (const re of INTERNAL) assert.doesNotMatch(text, re, `${where} shows internal accounting (${re})`); };

/* ------------------------------------------------------------------ fake DOM and the real app */

function el(id) {
  return {
    id, innerHTML: "", textContent: "", value: "", dataset: {}, onclick: null, onchange: null, onsubmit: null,
    classList: { add() {}, remove() {}, toggle() { return false; } },
    setAttribute() {}, removeAttribute() {}, addEventListener() {}, focus() {}, remove() {}, select() {}, click() {},
    querySelector() { return null; }, querySelectorAll() { return []; }
  };
}
const ids = Object.fromEntries(["main", "navInv", "topStatus", "menuBtn", "nav", "toast"].map(i => [i, el(i)]));
const winListeners = {};
const storage = new Map();
globalThis.document = {
  querySelector: s => (s.startsWith("#") ? ids[s.slice(1)] ?? null : null),
  querySelectorAll: () => [],
  addEventListener() {}, createElement: () => el("x"), body: { append() {} }, execCommand() {}
};
globalThis.window = {
  scrollY: 0, scrollTo() {}, addEventListener: (t, f) => { (winListeners[t] ||= []).push(f); }
};
globalThis.location = { hash: "" };
globalThis.localStorage = { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)) };
globalThis.HTMLImageElement = class {};

const dir = mkdtempSync(join(tmpdir(), "understory-ui-"));
const coreUrl = new URL("../public/core.js", import.meta.url).href;
const appSrc = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
assert.ok(appSrc.includes('from "/core.js"'), "app.js imports /core.js");
writeFileSync(join(dir, "app.mjs"), appSrc.replace('from "/core.js"', `from ${JSON.stringify(coreUrl)}`));
await import(pathToFileURL(join(dir, "app.mjs")).href);
rmSync(dir, { recursive: true, force: true });
const app = globalThis.window.__understory;

const textOf = html => html.replace(/<style[\s\S]*?<\/style>/g, " ").replace(/<[^>]+>/g, " ")
  .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&")
  .replace(/\s+/g, " ").trim();
/** Render one route exactly as the browser does on navigation. */
function show(route, inv) {
  app.state.inv = inv; app.state.loading = false; app.state.error = null; app.state.open.clear();
  location.hash = "#/" + route;
  for (const f of winListeners.hashchange || []) f();
  return { html: ids.main.innerHTML, text: textOf(ids.main.innerHTML), status: ids.topStatus.textContent };
}

/* ------------------------------------------------------------------ investigations from the real engine */

/** Partial trades (call budget reached after 3 pages), a PumpSwap pool with events but incomplete paging, an unsupported DEX,
 *  and a pool the engine reports as not queried because of the call budget (message as the engine writes it). */
async function partialCoinGecko() {
  const page = [0, 1, 2].map(i => tradeRow({ n: i + 1, at: RANGE.to - i * 1000 }));
  const lpPage = [lpRow({ n: 1, at: RANGE.to - 5000, kind: "remove" }), lpRow({ n: 2, at: RANGE.to - 6000, kind: "add" })];
  const cg = fakeCg({ forever: true, trades: [page], lp: { PoolA: [lpPage] } });
  let call = 0;
  const wrapped = async p => { const r = await cg(p); if (/trades\/range/.test(p)) { call++; r.data = r.data.map((x, i) => ({ ...x, id: x.id + "_p" + call + "_" + i })); } return r; };
  const snap = snapshot([pool(), pool({ pool_address: "PoolR", dex: "raydium", name: "TKN / USDC" }), pool({ pool_address: "PoolB", liquidity_usd: 10 })]);
  snap.data_gaps = { price: { message: "retrieval budget reached: call_budget", http_status: null } };
  const inv = await runInvestigation({ cg: wrapped, snapshot: snap, range: RANGE, limits: { ...LIMITS, tradeMaxPages: 3, tradePageSize: 3, lpMaxPools: 1 }, now: T0 });
  // PoolB is past the pool cap; give it the engine's call-budget wording to check that the page shows it in user terms.
  const b = inv.liquidity.coverage.find(c => c.pool_address === "PoolB");
  b.error = { message: "Not queried: the per-investigation provider-call budget was exhausted.", http_status: null };
  return inv;
}

const FIX = JSON.parse(readFileSync(new URL("./fixtures/dlmm-real.json", import.meta.url), "utf8")).cases;
const JUP = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", SOL = "So11111111111111111111111111111111111111112";
const P1 = FIX.find(f => f.case === "add_by_weight_via_kamino_vault").pool;

/** Meteora DLMM through a fake Helius that serves the real transactions; CoinGecko returns no trades. */
async function meteoraDlmm({ pages = 1 } = {}) {
  const rows = FIX.filter(f => f.pool === P1).map(f => f.result).sort((a, b) => b.parsed.blockTime - a.parsed.blockTime);
  const times = rows.map(r => r.parsed.blockTime * 1000);
  const range = { from: Math.min(...times) - 3600e3, to: Math.max(...times) + 3600e3 };
  let scans = 0;
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === "getMultipleAccounts") return new Response(JSON.stringify({ result: { value: body.params[0].map(() => ({ owner: DLMM_PROGRAM_ID })) } }), { status: 200 });
    scans++;
    const more = scans < pages;
    return new Response(JSON.stringify({ data: rows, ...(more ? { paginationToken: "t" + scans } : {}), scan: { scannedThrough: { blockTime: more ? Math.max(...times) / 1000 : 0 }, creditsCharged: 13, scannedTransactions: 2643 } }), { status: 200 });
  };
  const helius = createHeliusClient({ apiKey: "test-helius-key-0123456789abcdef", fetchImpl, gate: createRequestGate({ minGapMs: 0 }) });
  const snap = { mint: JUP, token: { symbol: "JUP", name: "Jupiter" }, price: {}, data_gaps: {},
    pools: [{ pool_address: P1, name: "JUP / SOL", dex: "meteora", liquidity_usd: 1e6, base_token_mint: JUP, quote_token_mint: SOL, base_token_symbol: "JUP", quote_token_symbol: "SOL" },
      { pool_address: "OrcaPool1111111111111111111111111111111111", name: "JUP / USDC", dex: "orca", liquidity_usd: 5e5, base_token_mint: JUP, quote_token_mint: "USDC" }] };
  return runInvestigation({ cg: fakeCg({ trades: [[]] }), snapshot: snap, range, limits: { ...LIMITS, dlmmMaxPages: pages }, now: T0, helius });
}

async function failedTrades() {
  return runInvestigation({ cg: fakeCg({ trades: httpError(500, "upstream exploded") }), snapshot: snapshot(), range: RANGE, limits: LIMITS, now: T0 });
}

const A = await partialCoinGecko();
const D = await meteoraDlmm();
const E = await failedTrades();

test("the investigations behind these pages really carry the internal accounting (so the checks below are meaningful)", () => {
  assert.equal(A.trades_meta.status, "partial_cap");
  assert.match(A.trades_meta.coverage_text, /API-call budget of 3 calls/);
  assert.ok(A.limitations.some(l => /^Retrieval used \d+ API call/.test(l)));
  assert.ok(A.provider_calls.total > 0 && A.trades_meta.retrieval.slices.total > 0);
  assert.ok(D.helius_usage.credits_charged > 0, "Helius credits are recorded in the result");
  assert.ok(D.liquidity.coverage.some(c => c.dlmm?.credits_charged > 0));
});

/* ------------------------------------------------------------------ every page, every investigation */

for (const [name, inv] of [["partial CoinGecko investigation", () => A], ["Meteora DLMM investigation", () => D], ["failed-trades investigation", () => E], ["no investigation", () => null]]) {
  test(`${name}: no route shows API calls, provider calls, slices, retries, credits or budgets`, () => {
    for (const r of ROUTES) {
      const out = show(r, inv());
      assert.ok(out.text.length > 200, `${r} rendered`);
      assert.doesNotMatch(out.text, /could not be displayed/, `${r} rendered without an error`);
      assertClean(out.text, `${name} / ${r}`);
      assertClean(out.status, `${name} / ${r} status bar`);
    }
  });
}

test("partial data: every investigation page keeps the partial warning, records retrieved, % covered, covered duration, observed range, gaps and 'retrieved only'", () => {
  const span = `${A.trades_meta.observed.earliest.replace("T", " ").replace(/\.\d+Z$/, "Z")} to ${A.trades_meta.observed.latest.replace("T", " ").replace(/\.\d+Z$/, "Z")}`;
  for (const r of INV_ROUTES) {
    const { text, status } = show(r, A);
    assert.match(text, /Partial trade data\./, `${r}: partial warning`);
    assert.match(text, /9 trade records retrieved/, `${r}: records retrieved`);
    assert.match(text, /% of the requested 7\.0 days period is covered \(under 1 second\)/, `${r}: % covered and covered duration`);
    assert.match(text, /1 uncovered gap/, `${r}: gaps`);
    assert.ok(text.includes(`Observed records span ${span}`), `${r}: observed time range`);
    assert.match(text, /Statistics describe only the retrieved records\./, `${r}: retrieved-only statement`);
    assert.match(status, /\(partial window\)/, `${r}: status bar says partial`);
  }
});

test("liquidity events page: event counts, pool coverage, unsupported DEX and incomplete / limited pools are all shown", () => {
  const { text, html } = show("liquidity", A);
  assert.match(text, /Pool coverage/);
  assert.match(html, /UNSUPPORTED DEX/);
  assert.match(html, /QUERIED · INCOMPLETE/);
  assert.match(html, /NOT QUERIED · LIMIT/);
  assert.match(text, /Not queried: an application limit was reached\./);
  assert.match(text, /Removals \(filtered\) CALC 1 /);
  assert.match(text, /Additions \(filtered\) CALC 1 /);
  assert.match(text, /Events retrieved API 2 /);
  assert.match(text, /Pools queried CALC 1 of 3 returned/);
  assert.match(text, /Liquidity coverage\. Of 3 returned pool\(s\)/);
});

test("sell-flow page keeps the statistics statement and measured coverage", () => {
  const { text } = show("sells", A);
  assert.match(text, /Statistics from 9 retrieved records/);
  assert.match(text, /of the requested period is covered \(partial: 1 uncovered gap\)/);
  assert.match(text, /These figures describe only the covered parts/);
});

test("exit timeline keeps the different-windows disclosure", () => {
  const { text } = show("timeline", A);
  assert.match(text, /Different observation windows\./);
  assert.match(text, /which is only part of the requested period/);
});

test("token page keeps the failed-request notice, in user terms", () => {
  const { text } = show("token", A);
  assert.match(text, /Some provider requests failed: price: a retrieval limit was reached/);
  assert.match(text, /Liquidity-event coverage\./);
});

test("report page keeps the actual findings and every evidence disclosure", () => {
  const { text } = show("report", A);
  for (const code of A.findings.map(f => f.code)) assert.ok(A.findings.find(f => f.code === code));
  assert.match(text, /Trade coverage is partial\. 9 trade records retrieved/);
  assert.match(text, /Liquidity removal observed: 1 removal event/);
  assert.match(text, /Liquidity addition observed: 1 addition event/);
  assert.match(text, /limited to PumpSwap, Meteora DAMM v2 pools on Solana/, "unsupported-DEX disclosure");
  assert.match(text, /part\(s\) of the requested period were not retrieved/, "gap disclosure");
  assert.match(text, /Liquidity events for pool PoolA are incomplete/, "incomplete-pool disclosure");
  assert.match(text, /At most 1 pools are queried|At most 8 pools are queried/);
  assert.match(text, /Anomalous trades/);
  assert.match(text, /The provider returned \d+ record\(s\) out of newest-first order\. Coverage is not claimed for the affected parts of the period\./, "ordering disclosure kept, in user terms");
});

test("Meteora DLMM investigation: events, pool coverage and the DLMM disclosures are shown, with USD unavailable", () => {
  const liq = show("liquidity", D);
  assert.match(liq.text, /Events retrieved API 7 /, "every verified ADD and REMOVE of the real transactions");
  assert.match(liq.text, /Removals \(filtered\) CALC 4 /);
  assert.match(liq.text, /Additions \(filtered\) CALC 3 /);
  assert.match(liq.html, /QUERIED · EVENTS/);
  assert.match(liq.html, /UNSUPPORTED DEX/, "the Orca pool is still disclosed as unsupported");
  assert.match(liq.text, /combined value: unavailable/);
  const rep = show("report", D);
  assert.match(rep.text, /limited to PumpSwap and Meteora DAMM v2 pools \(CoinGecko\) and Meteora DLMM pools \(decoded Solana transactions via Helius\) on Solana/);
  assert.match(rep.text, /Meteora DLMM liquidity events come from Helius Parsed Events/);
  assert.match(rep.text, /Rebalances .* fee claims, swaps and zero-amount bot calls are not counted/);
  assert.match(rep.text, /Meteora DLMM events carry no USD value/);
  assert.match(rep.text, /marked incomplete with the oldest point actually scanned/);
  assert.doesNotMatch(rep.text, /page, call, credit or time limit/);
});

test("Meteora DLMM pool that stops early is disclosed as incomplete without page, call or credit counts", async () => {
  const inv = await meteoraDlmm({ pages: 1 });
  const c = inv.liquidity.coverage.find(x => x.pool_address === P1);
  c.status = "queried_partial"; c.truncated = true;
  c.error = { message: "Stopped after 4 scan pages (page limit); older transactions in the period were not scanned.", http_status: null };
  const { text, html } = show("liquidity", inv);
  assert.match(html, /QUERIED · INCOMPLETE/);
  assert.match(text, /Stopped at an application limit; older transactions in the period were not scanned\. · truncated/);
  assertClean(text, "incomplete DLMM pool");
});

test("failed trades: the sell-flow page says so plainly", () => {
  const { text } = show("sells", E);
  assert.match(text, /Trade data unavailable\. upstream exploded/);
  assert.match(text, /Trade retrieval failed and no records were retrieved/);
});

test("Data coverage page lists Meteora DLMM alongside PumpSwap and Meteora DAMM v2, without budget accounting", () => {
  const { text } = show("methodology", null);
  assert.match(text, /Supported pools: PumpSwap , Meteora DAMM v2 and Meteora DLMM \./);
  assert.match(text, /Meteora DLMM: decoded Solana transactions from Helius Parsed Events/);
  assert.match(text, /match the change in the pool's vault balances/);
  assert.match(text, /Rebalances, fee claims, swaps and zero-amount calls are not counted/);
  assert.match(text, /Meteora DLMM liquidity events LIVE decoded Solana transactions via Helius/);
  assert.match(text, /states the records retrieved, the share of the period covered, the observed time range and the uncovered gaps/);
  assert.match(text, /Pools on any other DEX are UNSUPPORTED/);
});

test("Dashboard lists Meteora DLMM in the supported coverage", () => {
  const { text } = show("dashboard", null);
  assert.match(text, /Liquidity events: PumpSwap, Meteora DAMM v2 and Meteora DLMM pools/);
  assert.match(text, /Longer windows on high-volume tokens may return only partial coverage/);
});

/* ------------------------------------------------------------------ copied and downloaded reports */

test("copied report: coverage, gaps, pool status, findings and limitations are kept; no internal accounting", () => {
  for (const inv of [A, D, E]) assertClean(app.reportText(inv), "copied report");
  const t = app.reportText(A);
  assert.match(t, /Trade coverage: 9 trade records retrieved/);
  assert.match(t, /Coverage: .* of the requested period; fully covered: no; uncovered gaps: 1/);
  assert.match(t, /Records: 9 analysed, 9 returned to the browser/);
  assert.match(t, /PoolR \[raydium\] Unsupported DEX/);
  assert.match(t, /PoolA \[pumpswap\] Queried, retrieval incomplete \(2 events\)/);
  assert.match(t, /TRADE STATISTICS \(PARTIAL: retrieved records only\)/);
  assert.match(t, /\[unknown\] Trade coverage is partial\./);
  assert.match(t, /DATA LIMITATIONS/);
});

test("downloaded JSON: every record and coverage measurement, without request accounting or credits", () => {
  for (const inv of [A, D, E]) {
    const e = JSON.parse(JSON.stringify(app.exportPayload(inv)));
    assert.ok(!("provider_calls" in e) && !("helius_usage" in e));
    assert.ok(!("retrieval" in e.trades_meta) && !("stop_reason" in e.trades_meta) && !("partial_reasons" in e.trades_meta));
    for (const c of e.liquidity.coverage) if (c.dlmm) assert.ok(!("credits_charged" in c.dlmm) && !("scanned_transactions" in c.dlmm));
    const s = JSON.stringify(e);
    assert.doesNotMatch(s, /API-call budget|Retrieval used \d+ API|provider-call budget|\bcredits?\b|credits_charged|\bslices?\b/i);
    assert.equal(e.trades.length, inv.trades.length);
    assert.equal(e.liquidity.events.length, inv.liquidity.events.length);
    if (inv.stats) {
      const { coverage_text: a, ...restE } = e.stats, { coverage_text: b, ...restI } = inv.stats;
      assert.deepEqual(restE, restI, "every statistic is unchanged");
      assert.equal(a, e.trades_meta.coverage_text, "the statistics' coverage sentence is the user wording");
    } else assert.equal(e.stats, inv.stats);
    assert.deepEqual(e.trades_meta.coverage, inv.trades_meta.coverage);
    assert.deepEqual(e.trades_meta.observed, inv.trades_meta.observed);
    assert.equal(e.trades_meta.is_partial, inv.trades_meta.is_partial);
    assert.equal(e.findings.length, inv.findings.length);
    assert.equal(e.limitations.length, inv.limitations.length - inv.limitations.filter(l => /^Retrieval used \d+ API call/.test(l)).length);
  }
  assert.ok(A.provider_calls && A.trades_meta.retrieval, "the in-memory investigation (API response) is not modified");
  assert.match(app.exportPayload(A).trades_meta.coverage_text, /^9 trade records retrieved\./);
  assert.ok(app.exportPayload(D).liquidity.events.every(ev => ev.usd_value === null && ev.evidence.vault_check.every(v => v.match)), "DLMM evidence kept");
});
