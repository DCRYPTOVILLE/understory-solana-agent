import test from "node:test";
import assert from "node:assert/strict";
import { LIMITS, buildAiContext, runInvestigation } from "../lib/investigate.js";
import { describeTradeCoverage, mergeTimeline, pageSlice, reportEvidence, summarizeLpCoverage, sumUsd } from "../public/core.js";
import { MINT, OTHER, RANGE, T0, WSOL, fakeCg, httpError, lpRow, pool, snapshot, tradeRow } from "./fixtures.js";

const run = (cfg, opts = {}) => runInvestigation({
  cg: fakeCg(cfg), snapshot: opts.snapshot || snapshot(), range: opts.range || RANGE, limits: { ...LIMITS, ...(opts.limits || {}) }, now: T0 + 8 * 24 * 3600e3
});
const trades = (n, { start = RANGE.to - 1000, step = 1000, ...rest } = {}) =>
  Array.from({ length: n }, (_, i) => tradeRow({ n: i + 1, at: start - i * step, ...rest }));
const codes = inv => inv.findings.map(f => f.code);

/* ============================ Trade coverage ============================ */
test("1 complete retrieval across pages", async () => {
  const rows = trades(5, { kind: "sell" });
  const inv = await run({ trades: [rows.slice(0, 3), rows.slice(3)] });
  assert.equal(inv.trades_meta.status, "complete");
  assert.equal(inv.trades_meta.is_partial, false);
  assert.equal(inv.trades.length, 5);
  assert.match(inv.trades_meta.coverage_text, /full requested/);
  assert.ok(!codes(inv).includes("TRADE_COVERAGE_PARTIAL"));
});

test("2 capped retrieval covering only seconds is marked partial and states the real interval", async () => {
  // every page: 3 records inside a 3-second span; cursor never ends
  const page = [0, 1, 2].map(i => tradeRow({ n: i + 1, at: RANGE.to - i * 1000 }));
  const rows = [...page];
  const cg = fakeCg({ forever: true, trades: [page] });
  // distinct ids per page so they are not de-duplicated
  let call = 0;
  const wrapped = async p => { const r = await cg(p); if (/trades\/range/.test(p)) { call++; r.data = r.data.map((x, i) => ({ ...x, id: x.id + "_p" + call + "_" + i })); } return r; };
  const inv = await runInvestigation({ cg: wrapped, snapshot: snapshot([pool({ dex: "raydium" })]), range: RANGE, limits: { ...LIMITS, tradeMaxPages: 3, tradePageSize: 3 } });
  assert.equal(inv.trades_meta.status, "partial_cap");
  assert.equal(inv.trades_meta.is_partial, true);
  assert.equal(inv.trades_meta.pages, 3);
  assert.equal(inv.trades_meta.observed.duration_ms, 2000);
  // Wording updated for slice-based retrieval: it names the budget that stopped retrieval and states measured coverage.
  assert.match(inv.trades_meta.coverage_text, /9 trade records retrieved before the API-call budget of 3 calls was reached/);
  assert.match(inv.trades_meta.coverage_text, /uncovered gap/);
  assert.match(inv.trades_meta.coverage_text, /of the requested 7\.0 days period/);
  assert.equal(inv.stats.is_partial, true);
  assert.equal(inv.stats.basis, "retrieved_records");
  assert.equal(inv.stats.series_window.basis, "observed_interval");   // chart axis is not stretched to 7 days
  assert.ok(codes(inv).includes("TRADE_COVERAGE_PARTIAL"));
  assert.ok(inv.limitations.some(l => /only the retrieved records/.test(l)));
  assert.equal(rows.length, 3);
});

test("3 API failure after partial retrieval keeps records and marks partial_error", async () => {
  const rows = trades(4);
  const inv = await run({ trades: [rows.slice(0, 2), httpError(500, "upstream exploded")] });
  assert.equal(inv.trades_meta.status, "partial_error");
  assert.equal(inv.trades_meta.is_partial, true);
  assert.equal(inv.trades.length, 2);
  assert.equal(inv.trades_meta.error.message, "upstream exploded");
  assert.match(inv.trades_meta.coverage_text, /before an API error/);
});

test("3b failure on the first page yields status error and no statistics", async () => {
  const inv = await run({ trades: httpError(429, "rate limited") });
  assert.equal(inv.trades_meta.status, "error");
  assert.equal(inv.stats, null);
  assert.ok(codes(inv).includes("TRADES_UNAVAILABLE"));
});

test("4 empty retrieval", async () => {
  const inv = await run({ trades: [[]] });
  assert.equal(inv.trades_meta.status, "empty");
  assert.equal(inv.stats.trade_count, 0);
  assert.equal(inv.stats.buy_volume.status, "none");
  assert.equal(inv.stats.buy_volume.sum, null);
  assert.ok(codes(inv).includes("NO_TRADES_RETURNED"));
});

test("5 records outside the requested boundaries and duplicate ids are excluded and counted", async () => {
  const inside = tradeRow({ n: 1, at: RANGE.to });                    // inclusive upper boundary
  const lower = tradeRow({ n: 2, at: RANGE.from });                   // inclusive lower boundary
  const after = tradeRow({ n: 3, at: RANGE.to + 1000 });
  const before = tradeRow({ n: 4, at: RANGE.from - 1000 });
  const inv = await run({ trades: [[inside, after, inside], [before, lower]] });
  assert.deepEqual(inv.trades.map(t => t.id).sort(), [inside.id, lower.id].sort());
  assert.equal(inv.trades_meta.outside_period_excluded, 2);
  assert.equal(inv.trades_meta.duplicates_removed, 1);
  assert.equal(inv.stats.trade_count, 2);                             // metrics recomputed after filtering
});

test("5b requested boundaries are sent as UNIX seconds", async () => {
  const cg = fakeCg({ trades: [[]] });
  await runInvestigation({ cg, snapshot: snapshot([pool({ dex: "raydium" })]), range: RANGE, limits: LIMITS });
  const q = cg.calls.find(c => c.includes("/trades/range"));
  assert.match(q, new RegExp(`from=${RANGE.from / 1000}&to=${RANGE.to / 1000}`));
  assert.match(q, /include_anomalous=false/);
});

test("8b anomalous records that are returned anyway are excluded and counted separately from provider exclusions", async () => {
  const inv = await run({ trades: [[tradeRow({ n: 1, at: RANGE.to - 10 }), tradeRow({ n: 2, at: RANGE.to - 20, anomalous: true })]] });
  assert.equal(inv.trades.length, 1);
  assert.equal(inv.trades_meta.anomalous.returned_flagged_and_excluded_by_app, 1);
  assert.equal(inv.trades_meta.anomalous.excluded_by_provider_count, null);   // unknown, never invented
});

test("direction is relative to the investigated mint, not the provider kind", async () => {
  const sellRow = tradeRow({ n: 1, at: RANGE.to - 10, kind: "sell", poolKind: "buy" });   // provider says buy, mint is sent
  const buyRow = tradeRow({ n: 2, at: RANGE.to - 20, kind: "buy", poolKind: "sell" });
  const inv = await run({ trades: [[sellRow, buyRow]] });
  assert.equal(inv.stats.sell_count, 1);
  assert.equal(inv.stats.buy_count, 1);
  assert.equal(inv.trades.find(t => t.id === sellRow.id).kind, "sell");
});

/* ============================== USD valuation ============================== */
test("6 all USD values available", async () => {
  const inv = await run({ trades: [trades(3, { usd: "10" })] });
  assert.equal(inv.stats.sell_volume.status, "complete");
  assert.equal(inv.stats.sell_volume.sum, 30);
  assert.equal(inv.stats.seller_concentration.status, "complete");
});

test("7 some USD values missing: partial total, counts unaffected, no zero substitution", async () => {
  const rows = [tradeRow({ n: 1, at: RANGE.to - 1, usd: "40" }), tradeRow({ n: 2, at: RANGE.to - 2, usd: null }), tradeRow({ n: 3, at: RANGE.to - 3, usd: "60" })];
  const inv = await run({ trades: [rows] });
  const v = inv.stats.sell_volume;
  assert.equal(v.status, "partial");
  assert.equal(v.sum, 100);
  assert.equal(v.valued, 2); assert.equal(v.missing, 1);
  assert.equal(inv.stats.sell_count, 3);
  assert.equal(inv.stats.seller_concentration.status, "partial");
  assert.equal(inv.stats.size_distribution_unvalued, 1);
  assert.ok(codes(inv).includes("USD_VALUATION_INCOMPLETE"));
  assert.ok(!codes(inv).includes("SELL_VOLUME_EXCEEDS_BUY_VOLUME"));
});

test("8 all USD values missing: total unavailable, never zero", async () => {
  const inv = await run({ trades: [trades(3, { usd: null })] });
  assert.equal(inv.stats.sell_volume.status, "unavailable");
  assert.equal(inv.stats.sell_volume.sum, null);
  assert.equal(inv.stats.sell_volume_usd, null);
  assert.equal(inv.stats.seller_concentration.status, "unavailable");
  assert.equal(inv.stats.seller_concentration.largest_seller, null);
  assert.equal(inv.stats.seller_concentration.top5_share, null);
  assert.ok(codes(inv).includes("USD_VALUATION_INCOMPLETE"));
});

test("9 genuine zero values are valuations, not missing", async () => {
  const inv = await run({ trades: [trades(2, { usd: "0" })] });
  assert.equal(inv.stats.sell_volume.status, "complete");
  assert.equal(inv.stats.sell_volume.sum, 0);
  assert.equal(inv.stats.sell_volume.valued, 2);
  assert.equal(sumUsd([]).status, "none");
  assert.equal(sumUsd([{ usd_value: null }]).sum, null);
  assert.equal(sumUsd([{ usd_value: 0 }]).sum, 0);
});

/* =============================== Liquidity =============================== */
const lpCfg = rows => ({ PoolA: [rows] });
const at = h => RANGE.to - h * 3600e3;

test("10 investigated mint is the base token", async () => {
  const inv = await run({ trades: [[]], lp: lpCfg([lpRow({ n: 1, at: at(1), baseAmt: "777", quoteAmt: "3.5" })]) });
  const e = inv.liquidity.events[0];
  assert.equal(e.investigated_role, "base");
  assert.equal(e.investigated_amount, 777);
  assert.equal(e.other_amount, 3.5);
  assert.equal(e.other_token_address, WSOL);
  assert.equal(e.base_symbol, "TKN"); assert.equal(e.quote_symbol, "SOL");
  assert.equal(e.usd_value_scope, "combined_value_of_both_assets");
});

test("11 investigated mint is the quote token (pool is not excluded)", async () => {
  const p = pool({ base_token_mint: OTHER, quote_token_mint: MINT, base_token_symbol: "OTH", quote_token_symbol: "TKN" });
  const row = lpRow({ n: 1, at: at(1), base: OTHER, quote: MINT, baseAmt: "50", quoteAmt: "900" });
  const inv = await run({ trades: [[]], lp: lpCfg([row]) }, { snapshot: snapshot([p]) });
  const e = inv.liquidity.events[0];
  assert.equal(inv.liquidity.coverage[0].status, "queried_complete");
  assert.equal(e.investigated_role, "quote");
  assert.equal(e.investigated_amount, 900);
  assert.equal(e.other_amount, 50);
  assert.equal(e.other_symbol, "OTH");
});

test("12 pool that does not contain the investigated mint is not queried; stray events are excluded", async () => {
  const mismatch = pool({ pool_address: "PoolX", base_token_mint: OTHER, quote_token_mint: WSOL });
  const cg = fakeCg({ trades: [[]], lp: { PoolX: [[]], PoolA: [[lpRow({ n: 1, at: at(1), base: OTHER, quote: WSOL })]] } });
  const inv = await runInvestigation({ cg, snapshot: snapshot([mismatch, pool()]), range: RANGE, limits: LIMITS });
  assert.equal(inv.liquidity.coverage.find(c => c.pool_address === "PoolX").status, "not_queried_pool_mismatch");
  assert.ok(!cg.calls.some(c => c.includes("PoolX")));
  const a = inv.liquidity.coverage.find(c => c.pool_address === "PoolA");
  assert.equal(a.events_not_involving_mint, 1);            // event whose assets do not include the mint is dropped
  assert.equal(inv.liquidity.events.length, 0);
});

test("13 successful query with zero events is queried_empty, not unavailable", async () => {
  const inv = await run({ trades: [[]], lp: lpCfg([]) });
  const c = inv.liquidity.coverage[0];
  assert.equal(c.status, "queried_empty");
  assert.equal(c.queried, true); assert.equal(c.pool_supported, true);
  assert.equal(c.events_in_period, 0);
  assert.ok(codes(inv).includes("NO_REMOVAL_IN_QUERIED_POOLS"));
  assert.ok(!codes(inv).includes("LP_COVERAGE_UNAVAILABLE"));
  assert.equal(inv.liquidity.summary.queried, 1);
});

test("14 failed LP query", async () => {
  const inv = await run({ trades: [[]], lp: { PoolA: httpError(500, "lp down") } });
  const c = inv.liquidity.coverage[0];
  assert.equal(c.status, "query_failed");
  assert.equal(c.events_in_period, null);
  assert.equal(c.error.message, "lp down");
  assert.ok(codes(inv).includes("LP_QUERY_FAILED"));
  assert.ok(codes(inv).includes("LP_COVERAGE_UNAVAILABLE"));
  assert.ok(!codes(inv).includes("NO_REMOVAL_IN_QUERIED_POOLS"));
});

test("14b HTTP 400 on a supported DEX marks the pool as not supported by the endpoint", async () => {
  const inv = await run({ trades: [[]], lp: { PoolA: httpError(400, "unsupported pool") } });
  assert.equal(inv.liquidity.coverage[0].pool_supported, false);
  assert.equal(inv.liquidity.coverage[0].status, "query_failed");
});

test("15 supported but unqueried pool (application limit) is not described as investigated", async () => {
  const pools = [pool({ pool_address: "PoolA", liquidity_usd: 900 }), pool({ pool_address: "PoolB", liquidity_usd: 100 })];
  const cg = fakeCg({ trades: [[]], lp: { PoolA: [[]], PoolB: [[]] } });
  const inv = await runInvestigation({ cg, snapshot: snapshot(pools), range: RANGE, limits: { ...LIMITS, lpMaxPools: 1 } });
  const b = inv.liquidity.coverage.find(c => c.pool_address === "PoolB");
  assert.equal(b.status, "not_queried_limit");
  assert.equal(b.dex_supported, true); assert.equal(b.queried, false);
  assert.ok(!cg.calls.some(c => c.includes("PoolB")));
  assert.match(inv.liquidity.summary.text, /not queried \(application limit\)/);
  assert.match(inv.liquidity.summary.text, /not evidence of absence/);
  assert.ok(inv.limitations.some(l => /PoolB.*not queried/.test(l)));
});

test("15b unsupported DEX is distinct from every queried state", async () => {
  const inv = await run({ trades: [[]] }, { snapshot: snapshot([pool({ dex: "raydium-clmm" })]) });
  assert.equal(inv.liquidity.coverage[0].status, "unsupported_dex");
  assert.equal(inv.liquidity.coverage[0].dex_supported, false);
  assert.equal(inv.liquidity.summary.queried, 0);
});

test("16 additions and removals are both retained, deduplicated and time-filtered", async () => {
  const rem = lpRow({ n: 1, at: at(1), kind: "remove" });
  const add = lpRow({ n: 2, at: at(2), kind: "add" });
  const old = lpRow({ n: 3, at: RANGE.from - 3600e3, kind: "remove" });
  const inv = await run({ trades: [[]], lp: { PoolA: [[rem, add, rem], [old]] } });
  assert.deepEqual(inv.liquidity.events.map(e => e.category), ["LP_REMOVE", "LP_ADD"]);
  const c = inv.liquidity.coverage[0];
  assert.equal(c.duplicates_removed, 1);
  assert.equal(c.outside_period_excluded, 1);
  assert.equal(c.status, "queried_complete");
  const ev = reportEvidence(inv);
  assert.equal(ev.removals.length, 1); assert.equal(ev.additions.length, 1);
  assert.ok(ev.reconciles);
});

test("16b LP pagination reaching the page cap is queried_partial, not complete", async () => {
  const mk = i => [lpRow({ n: i, at: at(i) })];
  const inv = await run({ trades: [[]], lp: { PoolA: [mk(1), mk(2), mk(3)] } }, { limits: { lpMaxPages: 2 } });
  const c = inv.liquidity.coverage[0];
  assert.equal(c.status, "queried_partial");
  assert.equal(c.truncated, true);
  assert.ok(Date.parse(c.covered_from) > RANGE.from);          // covers only back to the oldest retrieved event
  assert.equal(summarizeLpCoverage(inv.liquidity.coverage).any_gap, true);
});

test("16c early stop is only taken while ordering stays newest-first", async () => {
  const sorted = [[lpRow({ n: 1, at: at(1) })], [lpRow({ n: 2, at: RANGE.from - 3600e3 })], [lpRow({ n: 3, at: at(5) })]];
  const cg1 = fakeCg({ trades: [[]], lp: { PoolA: sorted } });
  await runInvestigation({ cg: cg1, snapshot: snapshot(), range: RANGE, limits: LIMITS });
  assert.equal(cg1.calls.filter(c => c.includes("liquidity_events")).length, 2);   // stopped after reaching before the period
  const unordered = [[lpRow({ n: 1, at: at(5) }), lpRow({ n: 4, at: at(1) })], [lpRow({ n: 2, at: RANGE.from - 3600e3 })], [lpRow({ n: 3, at: at(2) })]];
  const cg2 = fakeCg({ trades: [[]], lp: { PoolA: unordered } });
  const inv = await runInvestigation({ cg: cg2, snapshot: snapshot(), range: RANGE, limits: LIMITS });
  assert.equal(cg2.calls.filter(c => c.includes("liquidity_events")).length, 3);   // ordering violated: kept paging
  assert.equal(inv.liquidity.events.length, 3);
});

/* ============================ Findings and reports ============================ */
test("17 complete trade coverage produces unqualified trade findings", async () => {
  const sells = trades(20, { kind: "sell", usd: "20" }); const buys = trades(2, { kind: "buy", usd: "5", start: RANGE.to - 500 });
  const inv = await run({ trades: [[...sells, ...buys].map((r, i) => ({ ...r, id: r.id + "_" + i }))] }, { snapshot: snapshot([pool({ dex: "raydium" })]) });
  assert.ok(codes(inv).includes("SELL_PRESSURE_OBSERVED"));
  assert.ok(codes(inv).includes("SELL_VOLUME_EXCEEDS_BUY_VOLUME"));
  assert.ok(codes(inv).includes("SELLING_DISTRIBUTED"));
  assert.ok(!codes(inv).includes("TRADE_COVERAGE_PARTIAL"));
  const sp = inv.findings.find(f => f.code === "SELL_PRESSURE_OBSERVED");
  assert.equal(sp.scope, "requested_period");
});

test("18 partial trade coverage qualifies every trade-derived finding", async () => {
  const page = trades(6, { kind: "sell", usd: "20" });
  const inv = await run({ trades: [page, page.map(r => ({ ...r, id: r.id + "b" }))] }, { limits: { tradeMaxPages: 1, tradePageSize: 6 } , snapshot: snapshot([pool({ dex: "raydium" })]) });
  assert.equal(inv.trades_meta.status, "partial_cap");
  const tradeFindings = inv.findings.filter(f => ["SELLING_DISTRIBUTED", "SELL_PRESSURE_OBSERVED", "SELLING_CONCENTRATED"].includes(f.code));
  for (const f of tradeFindings) { assert.equal(f.scope, "retrieved_records"); assert.match(f.text, /retrieved trade records only|retrieved/); }
  assert.ok(inv.findings.find(f => f.code === "TRADE_COVERAGE_PARTIAL").text.includes("must not be read as activity for the whole period"));
  assert.ok(codes(inv).includes("INSUFFICIENT_EVIDENCE"));    // a partial window cannot support a whole-period statement
});

test("19 LP coverage unavailable does not become a 'no removals' finding", async () => {
  const inv = await run({ trades: [trades(2)] }, { snapshot: snapshot([pool({ dex: "orca" })]) });
  assert.ok(codes(inv).includes("LP_COVERAGE_UNAVAILABLE"));
  assert.ok(!codes(inv).includes("NO_REMOVAL_IN_QUERIED_POOLS"));
  assert.match(inv.liquidity.summary.text, /not evidence that no liquidity was withdrawn/);
});

test("20 API failures are reflected in findings and limitations", async () => {
  const inv = await run({ trades: httpError(500, "trade api down"), lp: { PoolA: httpError(503, "lp api down") } });
  assert.ok(codes(inv).includes("TRADES_UNAVAILABLE"));
  assert.ok(codes(inv).includes("LP_QUERY_FAILED"));
  assert.ok(inv.limitations.some(l => /trade api down/.test(l)));
  assert.ok(inv.limitations.some(l => /lp api down/.test(l)));
});

test("21 missing USD values never produce a zero-volume or comparison finding", async () => {
  const inv = await run({ trades: [[...trades(6, { usd: null }), ...trades(2, { kind: "buy", usd: null, start: RANGE.to - 500 }).map(r => ({ ...r, id: r.id + "k" }))]] }, { snapshot: snapshot([pool({ dex: "raydium" })]) });
  assert.ok(!codes(inv).includes("SELL_VOLUME_EXCEEDS_BUY_VOLUME"));
  assert.ok(codes(inv).includes("USD_VALUATION_INCOMPLETE"));
  assert.ok(!inv.findings.some(f => /\$0\b/.test(f.text)));
});

test("22 report evidence includes additions and removals and reconciles with the underlying records", async () => {
  const inv = await run({ trades: [trades(3)], lp: lpCfg([lpRow({ n: 1, at: at(1), kind: "remove", usd: "100" }), lpRow({ n: 2, at: at(2), kind: "add", usd: null })]) });
  const ev = reportEvidence(inv);
  assert.equal(ev.removals.length, 1); assert.equal(ev.additions.length, 1);
  assert.equal(ev.removal_usd.sum, 100);
  assert.equal(ev.addition_usd.status, "unavailable");      // missing valuation, not zero
  assert.equal(ev.timeline_total, inv.liquidity.events.length + inv.trades.length);
  assert.ok(ev.reconciles);
  assert.equal(inv.timeline_size, ev.timeline_total);
});

test("22b findings never assert wallet relationships or causation", async () => {
  const inv = await run({ trades: [trades(10, { usd: "20" })], lp: lpCfg([lpRow({ n: 1, at: at(0.001) })]) });
  const text = [...inv.findings.map(f => f.text), ...inv.limitations].join(" ").toLowerCase();
  assert.ok(!/coordinat(ed|ing) (selling|exit)|rug pull|malicious|scam/.test(text));
  assert.ok(/not evidence of causation|does not establish|not proof/.test(text));
});

test("22c mixed activity wording is withheld when partial trades do not overlap the removal", async () => {
  const removalAt = RANGE.from + 3600e3;                     // far from the retrieved trade interval
  const page = trades(5, { kind: "sell" });
  const inv = await run({ trades: [page, page.map(r => ({ ...r, id: r.id + "z" }))], lp: lpCfg([lpRow({ n: 1, at: removalAt })]) }, { limits: { tradeMaxPages: 1, tradePageSize: 5 } });
  assert.ok(codes(inv).includes("LP_AND_TRADE_WINDOWS_DISJOINT"));
  assert.ok(!codes(inv).includes("MIXED_ACTIVITY_OBSERVED"));
});

test("23 timeline ordering, tie-breaking, de-duplication and pagination", () => {
  const t = Date.parse("2026-12-02T10:00:00Z");
  const evs = [
    { id: "s1", category: "SWAP_SELL", timestamp: new Date(t).toISOString(), block_number: 10 },
    { id: "a1", category: "LP_ADD", timestamp: new Date(t).toISOString(), block_number: 10 },
    { id: "r1", category: "LP_REMOVE", timestamp: new Date(t).toISOString(), block_number: 10 },
    { id: "hi", category: "SWAP_BUY", timestamp: new Date(t).toISOString(), block_number: 11 },
    { id: "new", category: "SWAP_SELL", timestamp: new Date(t + 1000).toISOString(), block_number: 1 },
    { id: "old", category: "SWAP_SELL", timestamp: new Date(t - 1000).toISOString(), block_number: 99 }
  ];
  const merged = mergeTimeline(evs.slice(0, 3), [...evs.slice(3), evs[0]]);        // evs[0] duplicated on purpose
  assert.deepEqual(merged.map(e => e.id), ["new", "hi", "r1", "a1", "s1", "old"]);
  const shuffled = mergeTimeline([...evs].reverse(), []);
  assert.deepEqual(shuffled.map(e => e.id), merged.map(e => e.id));               // order is input-independent
  const p1 = pageSlice(merged, 4), p2 = pageSlice(merged, 8);
  assert.equal(p1.items.length, 4); assert.equal(p1.hasMore, true);
  assert.equal(p2.items.length, 6); assert.equal(p2.hasMore, false);
  assert.deepEqual(p2.items.slice(0, 4), p1.items);                                // growing the page never skips or repeats
});

/* ================================ AI context ================================ */
test("AI context carries period, observed window, coverage, errors and missing valuations", async () => {
  const page = trades(4, { usd: null });
  const inv = await run({ trades: [page, page.map(r => ({ ...r, id: r.id + "q" }))], lp: { PoolA: httpError(500, "lp err") } }, { limits: { tradeMaxPages: 1, tradePageSize: 4 } });
  const ctx = buildAiContext(inv);
  assert.deepEqual(ctx.requested_period, inv.period);
  assert.equal(ctx.trade_retrieval.is_partial, true);
  assert.match(ctx.trade_retrieval.coverage_text, /trade records retrieved before the API-call budget/);
  assert.ok(ctx.trade_retrieval.observed.earliest);
  assert.equal(ctx.trade_statistics_of_retrieved_records_only.sell_volume.status, "unavailable");
  assert.equal(ctx.liquidity_pools[0].status, "query_failed");
  assert.equal(ctx.liquidity_pools[0].error, "lp err");
  assert.ok(ctx.findings.length && ctx.limitations.length);
  assert.ok(JSON.stringify(ctx).length < 40000);                                   // compact: not a raw dump of thousands of trades
});

test("describeTradeCoverage uses actual values", () => {
  const txt = describeTradeCoverage({
    status: "partial_cap", cap: 3000, in_period_count: 3000,
    requested_period: { from: "2026-12-01T00:00:00Z", to: "2026-12-08T00:00:00Z" },
    observed: { earliest: "2026-12-07T23:59:47Z", latest: "2026-12-08T00:00:00Z" }
  });
  assert.match(txt, /3,000 trade records retrieved/);
  assert.match(txt, /covering 13 seconds/);
  assert.match(txt, /requested 7\.0 days period/);
});
