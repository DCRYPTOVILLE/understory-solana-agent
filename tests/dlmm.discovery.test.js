// Helius client, Meteora DLMM discovery (pagination, budgets, coverage) and the integration into runInvestigation.
// Helius is replaced by a fake fetch that serves REAL transactions from tests/fixtures/dlmm-real.json.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { LIMITS, fetchLiquidity, runInvestigation } from "../lib/investigate.js";
import { createHeliusClient, createHeliusUsage } from "../lib/helius.js";
import { createRequestGate } from "../lib/gate.js";
import { BudgetStop } from "../lib/retrieval.js";
import { DLMM_PROGRAM_ID } from "../lib/dlmm.js";
import { fakeCg, httpError, lpRow, pool as cgPool, snapshot as cgSnapshot, T0 } from "./fixtures.js";

const FIX = JSON.parse(readFileSync(new URL("./fixtures/dlmm-real.json", import.meta.url), "utf8")).cases;
const byName = Object.fromEntries(FIX.map(f => [f.case, f]));
const JUP = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", SOL = "So11111111111111111111111111111111111111112", JITO = "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn";
const P1 = byName.add_by_weight_via_kamino_vault.pool;          // JUP/SOL
const P2 = byName.add_jup_jitosol.pool;                          // JUP/JitoSOL
const KEY = "test-helius-key-0123456789abcdef";
const clone = x => JSON.parse(JSON.stringify(x));
const timeOf = f => f.result.parsed.blockTime * 1000;
const rowsOf = poolAddr => FIX.filter(f => f.pool === poolAddr).map(f => f.result).sort((a, b) => b.parsed.blockTime - a.parsed.blockTime);
const ALL = FIX.map(timeOf);
const RANGE = { from: Math.min(...ALL) - 3600e3, to: Math.max(...ALL) + 3600e3 };
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/**
 * Fake Helius. `pages[pool]` = array of row arrays (newest first). A page's token is "t<index of the next page>".
 * `owners[address]` defaults to the DLMM program for every pool in `pages`. `hook(call)` may return a Response or throw.
 */
function fakeHelius({ pages = {}, owners = {}, credits = 13, hook = null, scannedThrough = null } = {}) {
  const calls = [];
  async function fetchImpl(url, init) {
    const body = JSON.parse(init.body);
    const call = { n: calls.length + 1, url: String(url), headers: init.headers, body, kind: body.method === "getMultipleAccounts" ? "rpc" : "scan" };
    calls.push(call);
    const injected = hook?.(call);
    if (injected) return injected;
    if (call.kind === "rpc") {
      const addrs = body.params[0];
      return json({ jsonrpc: "2.0", id: 1, result: { context: { slot: 1 }, value: addrs.map(a => { const o = a in owners ? owners[a] : (a in pages ? DLMM_PROGRAM_ID : null); return o ? { owner: o, lamports: 1, data: ["", "base64"] } : null; }) } });
    }
    const list = pages[body.address] || [];
    const idx = body.paginationToken ? Number(body.paginationToken.slice(1)) : 0;
    const rows = list[idx] || [];
    const more = idx < list.length - 1;
    const oldest = rows.length ? Math.min(...rows.map(r => r.parsed.blockTime)) : 0;
    return json({
      data: rows, ...(more ? { paginationToken: "t" + (idx + 1) } : {}),
      scan: { stoppedOn: more ? "limit" : "end", scannedTransactions: 500, matchedTransactions: rows.length, scannedThrough: { slot: 1, blockTime: scannedThrough?.(idx, oldest) ?? oldest }, creditsCharged: credits }
    });
  }
  fetchImpl.calls = calls;
  return fetchImpl;
}
const client = (fetchImpl, o = {}) => createHeliusClient({
  apiKey: KEY, fetchImpl, gate: createRequestGate({ minGapMs: 0 }), retry: { maxRetries: 2, baseMs: 1 }, ...o
});
const meteoraPool = (address, over = {}) => ({
  pool_address: address, name: "JUP / SOL", dex: "meteora", liquidity_usd: 1_000_000,
  base_token_mint: JUP, quote_token_mint: SOL, base_token_symbol: "JUP", quote_token_symbol: "SOL", ...over
});
const snap = (...pools) => ({ mint: JUP, token: { symbol: "JUP", name: "Jupiter" }, price: { price: null, price_24h_change: null }, pools, data_gaps: {} });
const liquidity = async (helius, pools, { range = RANGE, limits = {}, signal, deadline = null } = {}) => {
  const session = helius.newSession({ signal });
  const r = await fetchLiquidity(fakeCg(), snap(...pools), range, { ...LIMITS, ...limits }, null, { session, deadline });
  return { ...r, session };
};
const cov = (r, address) => r.coverage.find(c => c.pool_address === address);

/* ------------------------------------------------------------------------------- client, key and accounting */

test("the Helius key is sent only in a header: never in the URL, the request body or any result", async () => {
  const f = fakeHelius({ pages: { [P1]: [rowsOf(P1)] } });
  const h = client(f);
  const r = await liquidity(h, [meteoraPool(P1)]);
  assert.ok(f.calls.length >= 2);
  for (const c of f.calls) {
    assert.ok(!c.url.includes(KEY), "key must not be in the URL");
    assert.ok(!JSON.stringify(c.body).includes(KEY), "key must not be in the body");
    assert.equal(c.headers["x-api-key"], KEY);
    assert.ok(c.url.startsWith("https://mainnet.helius-rpc.com"));
  }
  assert.ok(!JSON.stringify(r).includes(KEY));
  assert.ok(!JSON.stringify(h.usage.snapshot()).includes(KEY));
});

test("errors never contain the key (401, and a provider message that echoes it)", async () => {
  const h401 = client(fakeHelius({ hook: () => json({ error: "bad key " + KEY }, 401) }));
  const s1 = h401.newSession();
  await assert.rejects(() => s1.call("rpc", "/", { jsonrpc: "2.0", id: 1, method: "getMultipleAccounts", params: [[P1]] }), e => {
    assert.equal(e.httpStatus, 401);
    assert.equal(e.message, "Helius rejected the API key.");
    return true;
  });
  const h500 = client(fakeHelius({ hook: () => json({ error: "upstream said " + KEY + " is bad" }, 500) }), { retry: { maxRetries: 0, baseMs: 1 } });
  await assert.rejects(() => h500.newSession().call("scan", "/v1/parsed-events/scan", {}), e => { assert.ok(!e.message.includes(KEY)); assert.match(e.message, /500/); return true; });
  assert.equal(h401.configured, true);
  assert.equal(createHeliusClient({ apiKey: "", fetchImpl: () => { throw new Error("must not be called"); } }).configured, false);
});

test("an unconfigured client refuses to send and nothing leaves the process", async () => {
  const f = fakeHelius();
  const h = createHeliusClient({ apiKey: "  ", fetchImpl: f });
  await assert.rejects(() => h.newSession().call("scan", "/x", {}), /not configured/);
  assert.equal(f.calls.length, 0);
});

test("Helius usage is its own ledger: calls and credits are counted apart from CoinGecko", async () => {
  const f = fakeHelius({ pages: { [P1]: [rowsOf(P1)] }, credits: 13 });
  const h = client(f);
  const cg = fakeCg({ lp: {} });
  const session = h.newSession();
  const r = await fetchLiquidity(cg, snap(meteoraPool(P1)), RANGE, { ...LIMITS }, null, { session });
  const u = session.usage();
  assert.equal(u.provider, "Helius");
  assert.equal(u.total, 2);                                   // one owner check, one scan page
  assert.deepEqual(u.by_kind, { rpc: 1, scan: 1 });
  assert.equal(u.credits_charged, 13);                        // reported by the scan
  assert.equal(u.credits_estimated, 1);                       // RPC call: estimated, not reported
  assert.equal(cg.calls.length, 0, "no CoinGecko call was needed for a DLMM pool");
  const day = h.usage.snapshot();
  assert.equal(day.calls, 2);
  assert.equal(day.credits_charged, 13);
  assert.equal(day.credits_estimated, 1);
  assert.equal(cov(r, P1).dlmm.credits_charged, 13);
});

test("the session call ceiling stops further calls and reports it", async () => {
  const f = fakeHelius({ pages: { [P1]: [rowsOf(P1), rowsOf(P1), rowsOf(P1)] } });
  const h = client(f);
  const session = h.newSession({ maxCalls: 2 });
  const r = await fetchLiquidity(fakeCg(), snap(meteoraPool(P1)), RANGE, { ...LIMITS }, null, { session });
  assert.equal(f.calls.length, 2, "owner check + one scan, then the ceiling");
  const c = cov(r, P1);
  assert.equal(c.status, "queried_partial");
  assert.match(c.error.message, /call budget/);
  assert.equal(session.usage().total, 2);
});

test("the session credit ceiling stops further scans", async () => {
  const f = fakeHelius({ pages: { [P1]: [rowsOf(P1), rowsOf(P1)] }, credits: 13 });
  const session = client(f).newSession({ maxCredits: 14 });
  const r = await fetchLiquidity(fakeCg(), snap(meteoraPool(P1)), RANGE, { ...LIMITS }, null, { session });
  assert.equal(f.calls.length, 2);                               // rpc (1 credit) + scan (13 credits) = 14, then no more
  assert.equal(cov(r, P1).status, "queried_partial");
  assert.match(cov(r, P1).error.message, /credit budget/);
  assert.equal(session.usage().credits_charged + session.usage().credits_estimated, 14);
});

test("the daily credit cap is enforced before sending and is reported", async () => {
  const f = fakeHelius({ pages: { [P1]: [rowsOf(P1)] }, credits: 13 });
  const usage = createHeliusUsage({ dailyCreditCap: 10 });
  const h = client(f, { usage });
  const session = h.newSession();
  const r1 = await fetchLiquidity(fakeCg(), snap(meteoraPool(P1)), RANGE, { ...LIMITS }, null, { session });
  assert.equal(cov(r1, P1).status, "queried_complete");        // the cap is checked before each send; 1 credit used so far
  const before = f.calls.length;
  const s2 = h.newSession();
  const r2 = await fetchLiquidity(fakeCg(), snap(meteoraPool(P1)), RANGE, { ...LIMITS }, null, { session: s2 });
  assert.equal(f.calls.length, before, "nothing is sent once the cap is reached");
  assert.equal(cov(r2, P1).status, "not_queried_limit");
  assert.match(cov(r2, P1).error.message, /daily Helius credit cap/);
  assert.equal(s2.usage().daily_cap_reached, true);
  assert.equal(s2.usage().total, 0);
});

test("a 429 is retried and counted once; the ledger records it", async () => {
  let first = true;
  const f = fakeHelius({ pages: { [P1]: [rowsOf(P1)] }, hook: c => { if (c.kind === "scan" && first) { first = false; return json({ error: "slow down" }, 429); } return null; } });
  const h = client(f);
  const r = await liquidity(h, [meteoraPool(P1)]);
  const u = r.session.usage();
  assert.equal(u.rate_limited, 1);
  assert.equal(u.retries, 1);
  assert.equal(cov(r, P1).status, "queried_complete");
  assert.equal(h.usage.snapshot().rate_limited, 1);
});

/* ------------------------------------------------------------------------------- pool identity */

test("a pool whose account is not owned by the DLMM program is not scanned and is reported unsupported", async () => {
  const f = fakeHelius({ pages: { [P1]: [rowsOf(P1)] }, owners: { [P1]: "SomeOtherProgram1111111111111111111111111111" } });
  const r = await liquidity(client(f), [meteoraPool(P1)]);
  assert.equal(f.calls.filter(c => c.kind === "scan").length, 0);
  const c = cov(r, P1);
  assert.equal(c.status, "unsupported_dex");
  assert.equal(c.dex_supported, false);
  assert.match(c.note, /not by the Meteora DLMM program/);
  assert.equal(r.events.length, 0);
});

test("a pool account that does not exist is reported, not queried", async () => {
  const f = fakeHelius({ pages: { [P1]: [rowsOf(P1)] }, owners: { [P1]: null } });
  const r = await liquidity(client(f), [meteoraPool(P1)]);
  assert.equal(cov(r, P1).status, "unsupported_dex");
  assert.match(cov(r, P1).note, /not found/);
});

test("the owner check is one call for all candidate pools, and a verified pool records its owner", async () => {
  const f = fakeHelius({ pages: { [P1]: [rowsOf(P1)], [P2]: [rowsOf(P2)] } });
  const r = await liquidity(client(f), [meteoraPool(P1), meteoraPool(P2, { name: "JUP / JitoSOL", quote_token_mint: JITO, quote_token_symbol: "JitoSOL", liquidity_usd: 500_000 })]);
  assert.equal(f.calls.filter(c => c.kind === "rpc").length, 1);
  assert.deepEqual(f.calls[0].body.params[0].sort(), [P1, P2].sort());
  assert.equal(cov(r, P1).dlmm.verified_pool_owner, DLMM_PROGRAM_ID);
  assert.equal(cov(r, P1).dex_verified, "meteora_dlmm");
});

test("the owner check failing leaves every DLMM pool unverified and unqueried (query_failed), and CoinGecko pools still work", async () => {
  const f = fakeHelius({ pages: { [P1]: [rowsOf(P1)] }, hook: c => (c.kind === "rpc" ? json({ error: "boom" }, 503) : null) });
  const h = client(f, { retry: { maxRetries: 0, baseMs: 1 } });
  const session = h.newSession();
  const pump = cgPool({ pool_address: "PoolA", dex: "pumpswap", base_token_mint: JUP, quote_token_mint: SOL });
  const cg = fakeCg({ lp: { PoolA: [[lpRow({ n: 1, at: RANGE.from + 1000, kind: "remove", base: JUP, quote: SOL })]] } });
  const r = await fetchLiquidity(cg, snap(pump, meteoraPool(P1)), RANGE, { ...LIMITS }, null, { session });
  assert.equal(cov(r, P1).status, "query_failed");
  assert.equal(f.calls.filter(c => c.kind === "scan").length, 0);
  assert.equal(r.events.length, 1);
  assert.equal(r.events[0].source, "CoinGecko /liquidity_events");
});

/* ------------------------------------------------------------------------------- discovery and pagination */

test("pagination follows the token, de-duplicates by signature and ends complete when the history ends", async () => {
  const rows = rowsOf(P1);
  const half = Math.ceil(rows.length / 2);
  const dup = rows[half - 1];                                         // the same transaction on both pages
  const f = fakeHelius({ pages: { [P1]: [rows.slice(0, half), [dup, ...rows.slice(half)]] } });
  const r = await liquidity(client(f), [meteoraPool(P1)]);
  const scans = f.calls.filter(c => c.kind === "scan");
  assert.equal(scans.length, 2);
  assert.equal(scans[0].body.paginationToken, undefined);
  assert.equal(scans[1].body.paginationToken, "t1");
  const c = cov(r, P1);
  assert.equal(c.status, "queried_complete");
  assert.equal(c.pages_fetched, 2);
  assert.equal(c.duplicates_removed, 1);
  const sigs = r.events.map(e => e.tx_hash);
  assert.equal(new Set(sigs).size, sigs.length, "no signature appears twice");
  assert.equal(c.covered_from, new Date(RANGE.from).toISOString());
});

test("the scan request filters on the DLMM program, its liquidity instructions and this pool, and asks for balances", async () => {
  const f = fakeHelius({ pages: { [P1]: [rowsOf(P1)] } });
  await liquidity(client(f), [meteoraPool(P1)]);
  const b = f.calls.find(c => c.kind === "scan").body;
  assert.equal(b.address, P1);
  assert.equal(b.match.programs[0].programId, DLMM_PROGRAM_ID);
  assert.ok(b.match.programs[0].instructions.includes("remove_liquidity_by_range2"));
  assert.ok(b.match.programs[0].instructions.includes("add_liquidity_one_side"));
  assert.ok(b.match.programs[0].instructions.includes("rebalance_liquidity"));
  assert.ok(!b.match.programs[0].instructions.some(n => /^swap|^claim/.test(n)), "swaps and fee claims are not discovery targets");
  assert.equal(b.rawTransaction, "jsonParsed");
  assert.equal(b.returnShape, "transactions");
  assert.equal(b.sortOrder, "desc");
  assert.ok(b.limit <= 100);
  assert.ok(b.budget.maxScannedTransactions <= 10000);
});

test("only events inside the requested period are returned; the others are counted as excluded", async () => {
  const rows = rowsOf(P1);
  const mid = rows[Math.floor(rows.length / 2)].parsed.blockTime * 1000;
  const f = fakeHelius({ pages: { [P1]: [rows] } });
  const r = await liquidity(client(f), [meteoraPool(P1)], { range: { from: mid, to: RANGE.to } });
  const c = cov(r, P1);
  assert.ok(r.events.length > 0);
  for (const e of r.events) assert.ok(Date.parse(e.timestamp) >= mid && Date.parse(e.timestamp) <= RANGE.to);
  assert.ok(c.outside_period_excluded > 0);
  assert.equal(c.events_in_period, r.events.length);
});

test("pagination stops as soon as a page has scanned past the start of the period", async () => {
  const rows = rowsOf(P1);
  const f = fakeHelius({ pages: { [P1]: [rows, rows, rows] }, scannedThrough: () => Math.floor(RANGE.from / 1000) - 10 });
  const r = await liquidity(client(f), [meteoraPool(P1)]);
  assert.equal(f.calls.filter(c => c.kind === "scan").length, 1);
  assert.equal(cov(r, P1).status, "queried_complete");
  assert.equal(cov(r, P1).dlmm.stop_reason, "complete");
});

test("a page limit leaves the pool partial and states the oldest point actually scanned", async () => {
  const rows = rowsOf(P1);
  const oldest = Math.min(...rows.map(r => r.parsed.blockTime));
  const f = fakeHelius({ pages: { [P1]: [rows, rows, rows] } });
  const r = await liquidity(client(f), [meteoraPool(P1)], { limits: { dlmmMaxPages: 2 } });
  const c = cov(r, P1);
  assert.equal(f.calls.filter(x => x.kind === "scan").length, 2);
  assert.equal(c.status, "queried_partial");
  assert.equal(c.truncated, true);
  assert.equal(c.covered_from, new Date(oldest * 1000).toISOString());
  assert.match(c.error.message, /page limit/);
  assert.equal(c.dlmm.stop_reason, "page_limit");
  assert.ok(r.summary.any_gap);
});

test("a repeated pagination token ends retrieval as partial instead of looping", async () => {
  const rows = rowsOf(P1);
  const f = fakeHelius({
    pages: { [P1]: [rows] },
    hook: c => (c.kind === "scan" ? json({ data: rows, paginationToken: "same", scan: { scannedThrough: { blockTime: rows.at(-1).parsed.blockTime }, creditsCharged: 11, scannedTransactions: 10 } }) : null)
  });
  const r = await liquidity(client(f), [meteoraPool(P1)], { limits: { dlmmMaxPages: 4 } });
  assert.equal(f.calls.filter(c => c.kind === "scan").length, 2);
  assert.equal(cov(r, P1).status, "queried_partial");
  assert.match(cov(r, P1).error.message, /no progress/);
});

test("a failure on a later page keeps the events already retrieved and marks the pool partial", async () => {
  const rows = rowsOf(P1);
  let scans = 0;
  const f = fakeHelius({ pages: { [P1]: [rows, rows] }, hook: c => (c.kind === "scan" && ++scans === 2 ? json({ error: "unavailable" }, 400) : null) });
  const r = await liquidity(client(f), [meteoraPool(P1)]);
  const c = cov(r, P1);
  assert.equal(c.status, "queried_partial");
  assert.ok(r.events.length > 0);
  assert.equal(c.error.http_status, 400);
});

test("a failure on the first page is query_failed and returns no events", async () => {
  const f = fakeHelius({ pages: { [P1]: [rowsOf(P1)] }, hook: c => (c.kind === "scan" ? json({ error: "nope" }, 400) : null) });
  const r = await liquidity(client(f), [meteoraPool(P1)]);
  assert.equal(cov(r, P1).status, "query_failed");
  assert.equal(cov(r, P1).events_in_period, null);
  assert.equal(r.events.length, 0);
});

test("the investigation deadline stops Helius work: nothing is sent after it and the pool is reported as not queried", async () => {
  const f = fakeHelius({ pages: { [P1]: [rowsOf(P1)] } });
  const r = await liquidity(client(f), [meteoraPool(P1)], { deadline: Date.now() - 1 });
  assert.equal(f.calls.length, 0);
  assert.equal(cov(r, P1).status, "not_queried_limit");
  assert.match(cov(r, P1).error.message, /time budget/);
});

test("cancellation (the investigation hard timeout) stops Helius work and says so", async () => {
  const ac = new AbortController();
  ac.abort();
  const f = fakeHelius({ pages: { [P1]: [rowsOf(P1)] } });
  const r = await liquidity(client(f), [meteoraPool(P1)], { signal: ac.signal });
  assert.equal(f.calls.length, 0);
  assert.equal(cov(r, P1).status, "not_queried_limit");
  assert.match(cov(r, P1).error.message, /Cancelled/);
});

test("DLMM pools are capped separately (highest reported liquidity first) and the rest are labelled", async () => {
  const f = fakeHelius({ pages: { [P1]: [rowsOf(P1)], [P2]: [rowsOf(P2)] } });
  const small = meteoraPool(P2, { liquidity_usd: 10, name: "JUP / JitoSOL", quote_token_mint: JITO });
  const r = await liquidity(client(f), [small, meteoraPool(P1)], { limits: { dlmmMaxPools: 1 } });
  assert.equal(cov(r, P1).status, "queried_complete");
  assert.equal(cov(r, P2).status, "not_queried_limit");
  assert.equal(cov(r, P1).lp_lookup_rank, 1);
  assert.deepEqual(f.calls[0].body.params[0], [P1]);
});

/* ------------------------------------------------------------------------------- what is and is not counted */

test("real transactions through discovery: only ADD and REMOVE are events; the rest are listed with signatures", async () => {
  const f = fakeHelius({ pages: { [P1]: [rowsOf(P1)] } });
  const r = await liquidity(client(f), [meteoraPool(P1)]);
  const expectedP1 = FIX.filter(x => x.pool === P1);
  const classes = Object.fromEntries(Object.entries(cov(r, P1).dlmm.classification));
  assert.equal(cov(r, P1).dlmm.matched_transactions, expectedP1.length);
  assert.equal(classes.ADD + classes.REMOVE, r.events.length);
  assert.equal(classes.REBALANCE, 2);
  assert.equal(classes.ZERO_AMOUNT, 1);
  assert.equal(classes.FEE_CLAIM, 1);
  assert.equal(classes.SWAP, 1);
  const excluded = r.dlmm.not_counted_as_liquidity;
  const eventSigs = new Set(r.events.map(e => e.tx_hash));
  for (const x of excluded) assert.ok(!eventSigs.has(x.signature), "an excluded transaction is never also an event");
  assert.deepEqual(excluded.map(x => x.class).sort(), ["FEE_CLAIM", "REBALANCE", "REBALANCE", "SWAP", "ZERO_AMOUNT"]);
  const rebalance = excluded.find(x => x.signature === byName.rebalance_remove_then_add2.signature);
  assert.equal(rebalance.class, "REBALANCE");
  assert.deepEqual(rebalance.added, { [JUP]: "3125545194", [SOL]: "62411940296" });
  const fee = excluded.find(x => x.signature === byName.fee_claim_only.signature);
  assert.equal(fee.class, "FEE_CLAIM");
  // the removal that carried a fee claim is one REMOVE event with the exact removed amounts
  const rem = r.events.find(e => e.tx_hash === byName.remove_range2_with_fee_claim.signature);
  assert.equal(rem.category, "LP_REMOVE");
  assert.equal(rem.base_amount_raw, "178415980");
  assert.equal(rem.usd_value, null);
});

test("a transaction that cannot be verified is not an event, is counted, and is listed with its class UNVERIFIED", async () => {
  const bad = clone(byName.remove_liquidity_plain.result);
  const post = bad.rawTransaction.meta.postTokenBalances.find(b => b.owner === P1 && b.mint === SOL);
  post.uiTokenAmount.amount = String(BigInt(post.uiTokenAmount.amount) + 7n);
  const f = fakeHelius({ pages: { [P1]: [[bad]] } });
  const r = await liquidity(client(f), [meteoraPool(P1)]);
  assert.equal(r.events.length, 0);
  assert.equal(cov(r, P1).dlmm.unverified_transactions, 1);
  assert.equal(r.dlmm.not_counted_as_liquidity[0].class, "UNVERIFIED");
  assert.equal(r.dlmm.not_counted_as_liquidity[0].signature, byName.remove_liquidity_plain.signature);
  assert.equal(cov(r, P1).status, "queried_empty");
});

test("non-liquidity evidence is bounded and the overflow is counted", async () => {
  const z = byName.zero_amount_rebalance_call;
  const rows = Array.from({ length: 5 }, (_, i) => ({ ...clone(z.result), signature: "zero" + i }));
  const f = fakeHelius({ pages: { [z.pool]: [rows] } });
  const r = await liquidity(client(f), [meteoraPool(z.pool)], { limits: { dlmmMaxNonEvents: 3 } });
  assert.equal(r.dlmm.not_counted_as_liquidity.length, 3);
  assert.equal(r.dlmm.not_counted_truncated, 2);
});

test("without a Helius session every DLMM pool stays unsupported exactly as before", async () => {
  const cg = fakeCg();
  const r = await fetchLiquidity(cg, snap(meteoraPool(P1)), RANGE, { ...LIMITS }, null, null);
  assert.equal(cov(r, P1).status, "unsupported_dex");
  assert.equal(cov(r, P1).dex_supported, false);
  assert.equal(r.dlmm, null);
  assert.equal(cg.calls.length, 0);
});

test("other DEXs and Meteora DAMM v2 are not sent to Helius", async () => {
  const f = fakeHelius({ pages: { [P1]: [rowsOf(P1)] } });
  const cg = fakeCg({ lp: { Damm: [[]] } });
  const session = client(f).newSession();
  const damm = cgPool({ pool_address: "Damm", dex: "meteora-damm-v2", base_token_mint: JUP, quote_token_mint: SOL });
  const orca = cgPool({ pool_address: "Orca", dex: "orca", base_token_mint: JUP, quote_token_mint: SOL });
  const r = await fetchLiquidity(cg, snap(damm, orca, meteoraPool(P1)), RANGE, { ...LIMITS }, null, { session });
  assert.equal(cov(r, "Orca").status, "unsupported_dex");
  assert.equal(cov(r, "Damm").lp_source, "coingecko");
  assert.ok(cg.calls.some(p => /pools\/Damm\/liquidity_events/.test(p)));
  assert.ok(!cg.calls.some(p => p.includes(P1) || /Orca/.test(p)));
  assert.deepEqual(f.calls[0].body.params[0], [P1], "only the DLMM candidate is checked on-chain");
});

test("a DLMM pool that does not contain the investigated mint is not queried", async () => {
  const f = fakeHelius({ pages: { [P1]: [rowsOf(P1)] } });
  const r = await liquidity(client(f), [meteoraPool(P1, { base_token_mint: "Other1", quote_token_mint: "Other2" })]);
  assert.equal(cov(r, P1).status, "not_queried_pool_mismatch");
  assert.equal(f.calls.length, 0);
});

/* ------------------------------------------------------------------------------- whole investigation */

const RANGE_SPAN = { ...RANGE };
const investigate = async (helius, { pools, cg = fakeCg({ trades: [[]] }), range = RANGE_SPAN, limits = {} } = {}) =>
  runInvestigation({ cg, snapshot: snap(...pools), range, limits: { ...LIMITS, ...limits }, now: T0, helius });

test("runInvestigation: DLMM events join the liquidity events, findings count them, USD is unavailable, usage is separate", async () => {
  const f = fakeHelius({ pages: { [P1]: [rowsOf(P1)] } });
  const h = client(f);
  const pump = cgPool({ pool_address: "PoolA", dex: "pumpswap", base_token_mint: JUP, quote_token_mint: SOL });
  const cg = fakeCg({ trades: [[]], lp: { PoolA: [[lpRow({ n: 1, at: RANGE.from + 5000, kind: "remove", base: JUP, quote: SOL, usd: "123.5" })]] } });
  const inv = await investigate(h, { pools: [pump, meteoraPool(P1)], cg });
  const dl = inv.liquidity.events.filter(e => e.source.includes("Helius"));
  const cgEv = inv.liquidity.events.filter(e => e.source.startsWith("CoinGecko"));
  assert.equal(cgEv.length, 1);
  assert.equal(cgEv[0].usd_value, 123.5, "CoinGecko event keeps its provider USD value");
  assert.equal(dl.length, 7, "every verified ADD (3) and REMOVE (4) of the real JUP/SOL transactions");
  assert.ok(dl.every(e => e.usd_value === null && e.usd_value_status === "unavailable"));
  assert.ok(dl.every(e => e.category === "LP_ADD" || e.category === "LP_REMOVE"));
  assert.equal(dl.filter(e => e.category === "LP_REMOVE").length, 4);
  assert.equal(dl.filter(e => e.category === "LP_ADD").length, 3);
  // sorted newest first, ids unique
  const ts = inv.liquidity.events.map(e => Date.parse(e.timestamp));
  assert.deepEqual([...ts].sort((a, b) => b - a), ts);
  assert.equal(new Set(inv.liquidity.events.map(e => e.id)).size, inv.liquidity.events.length);
  // findings use the events
  const removalFinding = inv.findings.find(x => x.code === "LIQUIDITY_REMOVAL_OBSERVED");
  assert.ok(removalFinding);
  assert.match(removalFinding.text, /partial: \d+ of \d+ event\(s\) without a valuation/);
  assert.ok(inv.limitations.some(l => /Helius Parsed Events/.test(l)));
  assert.ok(inv.limitations.some(l => /carry no USD value/.test(l)));
  assert.ok(inv.sources.some(s => /Helius Parsed Events/.test(s)));
  // separate ledgers
  assert.equal(inv.helius_usage.provider, "Helius");
  assert.equal(inv.helius_usage.configured, true);
  assert.equal(inv.helius_usage.total, 2);
  assert.equal(inv.provider_calls.by_kind.liquidity, 1, "CoinGecko ledger counts only the CoinGecko pool");
  assert.ok(!("rpc" in inv.provider_calls.by_kind) && !("scan" in inv.provider_calls.by_kind));
  assert.equal(inv.liquidity.dlmm.program_id, DLMM_PROGRAM_ID);
  assert.ok(inv.liquidity.dlmm.not_counted_as_liquidity.length > 0);
  assert.ok(!JSON.stringify(inv).includes(KEY));
});

test("runInvestigation: coverage counts the verified DLMM pool as queried and the result is traceable to signatures", async () => {
  const f = fakeHelius({ pages: { [P1]: [rowsOf(P1)] } });
  const inv = await investigate(client(f), { pools: [meteoraPool(P1)] });
  const c = inv.liquidity.coverage[0];
  assert.equal(c.status, "queried_complete");
  assert.equal(c.lp_source, "helius_dlmm");
  assert.equal(c.dex_supported, true);
  assert.equal(inv.liquidity.summary.queried, 1);
  for (const e of inv.liquidity.events) {
    assert.ok(FIX.some(x => x.signature === e.tx_hash && x.pool === e.pool_address), "every event is one of the real signatures");
    assert.ok(e.evidence.vault_check.every(v => v.match));
  }
});

test("runInvestigation without Helius behaves exactly as before for a Meteora DLMM pool", async () => {
  const inv = await investigate(null, { pools: [meteoraPool(P1)] });
  assert.equal(inv.liquidity.coverage[0].status, "unsupported_dex");
  assert.equal(inv.liquidity.events.length, 0);
  assert.deepEqual(inv.helius_usage, { configured: false });
  assert.ok(!inv.sources.some(s => /Helius/.test(s)));
  assert.ok(!inv.limitations.some(l => /Helius/.test(l)));
  const unconfigured = await investigate(createHeliusClient({ apiKey: "" }), { pools: [meteoraPool(P1)] });
  assert.equal(unconfigured.liquidity.coverage[0].status, "unsupported_dex");
  assert.deepEqual(unconfigured.helius_usage, { configured: false });
});

test("runInvestigation: a Helius outage does not break CoinGecko retrieval", async () => {
  const f = fakeHelius({ hook: () => json({ error: "down" }, 503) });
  const h = client(f, { retry: { maxRetries: 0, baseMs: 1 } });
  const pump = cgPool({ pool_address: "PoolA", dex: "pumpswap", base_token_mint: JUP, quote_token_mint: SOL });
  const cg = fakeCg({ trades: [[]], lp: { PoolA: [[lpRow({ n: 1, at: RANGE.from + 5000, kind: "remove", base: JUP, quote: SOL })]] } });
  const inv = await investigate(h, { pools: [pump, meteoraPool(P1)], cg });
  assert.equal(inv.liquidity.coverage.find(c => c.pool_address === P1).status, "query_failed");
  assert.equal(inv.liquidity.events.length, 1);
  assert.equal(inv.trades_meta.status, "empty");
  assert.ok(inv.limitations.some(l => /Liquidity events failed for pool/.test(l)));
});

test("runInvestigation: the Helius call count never touches the CoinGecko call budget", async () => {
  const f = fakeHelius({ pages: { [P1]: [rowsOf(P1), rowsOf(P1)] } });
  const inv = await investigate(client(f), { pools: [meteoraPool(P1)], limits: { maxCalls: 3 } });
  assert.equal(inv.helius_usage.total, 3);                       // owner check + two scan pages
  assert.ok(inv.provider_calls.total <= 3);
  assert.equal(inv.provider_calls.max_calls, 3);
});

test("cgSnapshot helper still builds the original shape (CoinGecko tests unaffected)", () => {
  assert.equal(cgSnapshot().pools[0].dex, "pumpswap");
  assert.ok(httpError(500).httpStatus === 500 && new BudgetStop("x").reason === "x");
});
