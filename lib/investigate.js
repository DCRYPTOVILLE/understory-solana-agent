// Understory exit-forensics pipeline:
// pool discovery -> LP events + swap trades -> normalisation -> deterministic statistics -> findings.
// Every figure comes from records returned by CoinGecko (GeckoTerminal on-chain data). Nothing is estimated.

import { compareEvents, coverageOfWindow, describeTradeCoverage, fmtDuration, formatCoveragePercent, isCoveredAtSec, mergeTimeline, summarizeLpCoverage, sumUsd } from "../public/core.js";
import { BudgetStop, RETRIEVAL_DEFAULTS, callWithRetry, retrieveTrades } from "./retrieval.js";
import { createCallBudget } from "./callbudget.js";
import { DLMM_PROGRAM_ID, DLMM_SOURCE_LABEL, dlmmCandidateDex } from "./dlmm.js";
import { DLMM_SCAN_DEFAULTS, queryDlmmPools } from "./dlmmscan.js";

export const LIMITS = Object.freeze({
  maxRangeMs: 30 * 24 * 3600 * 1000,   // documented max window for trade-history requests
  lpPageSize: 50,                      // documented max per_page for liquidity_events
  lpMaxPages: 6,
  lpMaxPools: 8,
  poolPagesFetched: 1,
  // Budgets (see lib/retrieval.js and lib/callbudget.js).
  // maxCalls is the per-investigation TOTAL of CoinGecko calls (token snapshot + trades + liquidity events, retries included).
  // `tradeMaxPages` is accepted as a legacy cap on the trade calls alone.
  tradePageSize: RETRIEVAL_DEFAULTS.pageSize,
  maxCalls: RETRIEVAL_DEFAULTS.maxCalls,
  maxRecords: RETRIEVAL_DEFAULTS.maxRecords,
  timeBudgetMs: RETRIEVAL_DEFAULTS.timeBudgetMs,
  concurrency: RETRIEVAL_DEFAULTS.concurrency,
  // Records returned to the browser (statistics always use every analysed record).
  browserMaxTrades: 3000
});

export const SUPPORTED_LP_DEXES = "PumpSwap, Meteora DAMM v2";

const num = v => {
  if (v === null || v === undefined || v === "" || typeof v === "boolean") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const iso = ms => new Date(ms).toISOString();
const errInfo = e => ({ message: e?.message || "Unknown error", http_status: e?.httpStatus ?? null });

// Documented LP-event coverage: PumpSwap and Meteora DAMM v2 on Solana.
export function lpSupported(dex) {
  const d = String(dex || "").toLowerCase();
  return d.includes("pumpswap") || /meteora.*damm.*v2|damm-?v2/.test(d);
}

// The provider rejects a window whose end is later than ITS clock. Our clock may be a little ahead, so an end that is
// "now" (or in the last few seconds) is moved back by this margin. Windows that end earlier are never changed.
export const CLOCK_SKEW_MS = 5000;

export function parseRange(fromStr, toStr, now = Date.now(), skewMs = CLOCK_SKEW_MS) {
  let to = toStr ? Date.parse(toStr) : now;
  let from = fromStr ? Date.parse(fromStr) : to - 7 * 24 * 3600 * 1000;
  if (!Number.isFinite(from) || !Number.isFinite(to)) {
    const e = new Error("Invalid date range."); e.statusCode = 400; throw e;
  }
  const latest = now - skewMs;
  const requestedTo = to;
  let clamped = false;
  if (to > latest) { to = latest; clamped = true; }
  if (from >= to) {
    const e = new Error("The start of the period must be before its end."); e.statusCode = 400; throw e;
  }
  if (to - from > LIMITS.maxRangeMs) {
    const e = new Error("Trade history requests are limited to a 30-day range."); e.statusCode = 400; throw e;
  }
  // end_moved_back_ms is the ACTUAL adjustment (requested end minus the end used); the allowance is the configured skew.
  return { from, to, clamped_for_clock_skew: clamped, ...(clamped ? { end_moved_back_ms: requestedTo - to, clock_skew_allowance_ms: skewMs } : {}) };
}

/* ------------------------------------------------------------------ liquidity */

export function normalizeLpEvent(row, pool, mint, symbolFor) {
  const a = row?.attributes || {};
  const t = Date.parse(a.block_timestamp);
  if (!Number.isFinite(t)) return null;
  const baseMint = a.base_token_address || null;
  const quoteMint = a.quote_token_address || null;
  const role = baseMint === mint ? "base" : quoteMint === mint ? "quote" : "neither";
  const baseAmount = num(a.base_token_amount);
  const quoteAmount = num(a.quote_token_amount);
  return {
    id: row.id,
    category: a.kind === "remove" ? "LP_REMOVE" : a.kind === "add" ? "LP_ADD" : "LP_UNKNOWN",
    timestamp: iso(t),
    wallet: a.tx_from_address || null,
    pool_address: pool.pool_address,
    pool_name: pool.name ?? null,
    dex: pool.dex ?? null,
    base_token_address: baseMint,
    base_symbol: symbolFor(baseMint),
    base_amount: baseAmount,
    quote_token_address: quoteMint,
    quote_symbol: symbolFor(quoteMint),
    quote_amount: quoteAmount,
    investigated_role: role,
    investigated_amount: role === "base" ? baseAmount : role === "quote" ? quoteAmount : null,
    other_token_address: role === "base" ? quoteMint : role === "quote" ? baseMint : null,
    other_symbol: role === "base" ? symbolFor(quoteMint) : role === "quote" ? symbolFor(baseMint) : null,
    other_amount: role === "base" ? quoteAmount : role === "quote" ? baseAmount : null,
    usd_value: num(a.volume_in_usd),
    usd_value_scope: "combined_value_of_both_assets",
    tx_hash: a.tx_hash || null,
    block_number: a.block_number ?? null,
    source: "CoinGecko /liquidity_events"
  };
}

/**
 * `dlmm` (optional) = { session, deadline }: a Helius session (lib/helius.js) that is used for Meteora DLMM pools.
 * Without it every DLMM pool stays "unsupported_dex" exactly as before. Helius calls never touch the CoinGecko `budget`.
 */
export async function fetchLiquidity(cg, snapshot, range, limits = LIMITS, budget = null, dlmm = null) {
  const mint = snapshot.mint;
  const symbols = new Map();
  for (const p of snapshot.pools) {
    if (p.base_token_mint && p.base_token_symbol) symbols.set(p.base_token_mint, p.base_token_symbol);
    if (p.quote_token_mint && p.quote_token_symbol) symbols.set(p.quote_token_mint, p.quote_token_symbol);
  }
  if (snapshot.token?.symbol) symbols.set(mint, snapshot.token.symbol);
  const symbolFor = m => (m && symbols.get(m)) || null;

  const pools = snapshot.pools.filter(p => p.pool_address);
  const coverage = pools.map(p => {
    const mismatch = !!(p.base_token_mint && p.quote_token_mint && p.base_token_mint !== mint && p.quote_token_mint !== mint);
    const dlmmCandidate = Boolean(dlmm?.session) && dlmmCandidateDex(p.dex);   // confirmed on-chain before any event is trusted
    const dexSupported = lpSupported(p.dex) || dlmmCandidate;
    return {
      lp_source: dlmmCandidate ? "helius_dlmm" : "coingecko",
      pool_address: p.pool_address, pool_name: p.name ?? null, dex: p.dex ?? null,
      liquidity_usd: p.liquidity_usd ?? null,
      base_token_mint: p.base_token_mint ?? null, quote_token_mint: p.quote_token_mint ?? null,
      base_symbol: p.base_token_symbol ?? null, quote_symbol: p.quote_token_symbol ?? null,
      investigated_role: p.base_token_mint === mint ? "base" : p.quote_token_mint === mint ? "quote" : null,
      dex_supported: dexSupported,
      pool_supported: null,            // true after a successful query, false after HTTP 400, otherwise unknown
      queried: false,
      status: !dexSupported ? "unsupported_dex" : mismatch ? "not_queried_pool_mismatch" : "pending",
      events_in_period: null, pages_fetched: 0, truncated: false,
      covered_from: null,              // earliest instant of the period the retrieved pages are known to cover
      oldest_retrieved: null, duplicates_removed: 0, outside_period_excluded: 0, events_not_involving_mint: 0,
      error: null,
      lp_lookup_rank: null
    };
  });

  // Deterministic selection: highest reported liquidity first (unknown last), then address.
  const eligible = coverage.filter(c => c.status === "pending")
    .sort((a, b) => (b.liquidity_usd ?? -1) - (a.liquidity_usd ?? -1) || a.pool_address.localeCompare(b.pool_address));
  // CoinGecko pools and Meteora DLMM (Helius) pools have separate caps: they draw on different providers and budgets.
  const cgEligible = eligible.filter(c => c.lp_source === "coingecko");
  const dlmmEligible = eligible.filter(c => c.lp_source === "helius_dlmm");
  cgEligible.forEach((c, i) => { c.lp_lookup_rank = i + 1; if (i >= limits.lpMaxPools) c.status = "not_queried_limit"; });
  const dlmmMax = limits.dlmmMaxPools ?? DLMM_SCAN_DEFAULTS.dlmmMaxPools;
  dlmmEligible.forEach((c, i) => { c.lp_lookup_rank = i + 1; if (i >= dlmmMax) c.status = "not_queried_limit"; });
  const toQuery = cgEligible.slice(0, limits.lpMaxPools);
  const dlmmToQuery = dlmmEligible.slice(0, dlmmMax);

  // Hold back calls for the liquidity queries so trade retrieval cannot starve them. The hold is capped at half of the
  // unspent budget (so trades keep a fair share when the budget is small) and is given back pool by pool as queries
  // finish. This runs synchronously, before any trade call can start.
  const call = budget
    ? p => budget.call(p, { kind: "liquidity" })
    : p => callWithRetry(cg, p, { maxRetries: limits.maxRetries ?? RETRIEVAL_DEFAULTS.maxRetries, baseMs: limits.retryBaseMs ?? RETRIEVAL_DEFAULTS.retryBaseMs });
  budget?.reserve("liquidity", toQuery.length * limits.lpMaxPages);

  const events = [];
  // Meteora DLMM pools run in parallel with the CoinGecko queries, on their own provider, gate and budget.
  const dlmmWork = dlmmToQuery.length
    ? queryDlmmPools({ session: dlmm.session, covs: dlmmToQuery, range, mint, symbolFor, limits, deadline: dlmm.deadline ?? null })
      .catch(e => {
        for (const c of dlmmToQuery) { c.status = "query_failed"; c.events_in_period = null; c.error = { message: e?.message || "Unknown error", http_status: null }; }
        return { events: [], nonEvents: [], nonEventsTruncated: 0 };
      })
    : Promise.resolve({ events: [], nonEvents: [], nonEventsTruncated: 0 });
  await Promise.all(toQuery.map(async cov => {
    const seen = new Set();
    let cursor = null, ordered = true, prevTs = Infinity, count = 0, stoppedEarly = false, finished = false;
    try {
      for (let page = 0; page < limits.lpMaxPages; page++) {
        const qs = `per_page=${limits.lpPageSize}` + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : "");
        const res = await call(`/onchain/networks/solana/pools/${encodeURIComponent(cov.pool_address)}/liquidity_events?${qs}`);
        cov.pool_supported = true; cov.queried = true; cov.pages_fetched++;
        const rows = Array.isArray(res.data) ? res.data : [];
        let pageOldest = Infinity;
        for (const r of rows) {
          const t = Date.parse(r?.attributes?.block_timestamp);
          if (!Number.isFinite(t)) continue;
          if (t > prevTs) ordered = false;          // runtime check of the newest-first assumption
          prevTs = t; pageOldest = Math.min(pageOldest, t);
          if (!cov.oldest_retrieved || t < Date.parse(cov.oldest_retrieved)) cov.oldest_retrieved = iso(t);
          if (seen.has(r.id)) { cov.duplicates_removed++; continue; }
          seen.add(r.id);
          if (t < range.from || t > range.to) { cov.outside_period_excluded++; continue; }
          const ev = normalizeLpEvent(r, cov, mint, symbolFor);
          if (!ev) continue;
          if (ev.investigated_role === "neither") { cov.events_not_involving_mint++; continue; }
          count++; events.push(ev);
        }
        cursor = res.meta?.next_cursor || null;
        if (!cursor) { finished = true; break; }
        // Early stop only when every record seen so far has been newest-first AND this page already reached before the period.
        if (ordered && pageOldest < range.from) { stoppedEarly = true; break; }
      }
      cov.events_in_period = count;
      if (finished || stoppedEarly) {
        cov.covered_from = iso(range.from);
        cov.status = count > 0 ? "queried_complete" : "queried_empty";
      } else {
        cov.truncated = true;
        cov.covered_from = cov.oldest_retrieved && Date.parse(cov.oldest_retrieved) > range.from ? cov.oldest_retrieved : iso(range.from);
        cov.status = "queried_partial";
      }
    } catch (e) {
      const cancelled = (e instanceof BudgetStop && e.reason === "cancelled") || (budget?.signal?.aborted && e?.name === "AbortError");
      const exhausted = e instanceof BudgetStop && !cancelled;
      cov.error = cancelled ? { message: "Cancelled at the investigation time limit; this pool's liquidity events are incomplete.", http_status: null }
        : exhausted ? { message: "Not queried: the per-investigation provider-call budget was exhausted.", http_status: null }
        : errInfo(e);
      if (e?.httpStatus === 400 && cov.pages_fetched === 0) cov.pool_supported = false;
      cov.events_in_period = count;
      if (exhausted && cov.pages_fetched === 0) {
        cov.status = "not_queried_limit";                                 // an application limit, not evidence of absence
        cov.events_in_period = null;
      } else if (cov.pages_fetched > 0 && count >= 0 && cov.queried) {
        cov.truncated = true;
        cov.status = "queried_partial";      // some pages succeeded before the failure
        cov.covered_from = cov.oldest_retrieved && Date.parse(cov.oldest_retrieved) > range.from ? cov.oldest_retrieved : iso(range.from);
      } else {
        cov.status = "query_failed";
        cov.events_in_period = null;
      }
    }
    budget?.release("liquidity", Math.max(0, limits.lpMaxPages - cov.pages_fetched));   // this pool's unused share
  }));

  budget?.release("liquidity");
  const dlmmResult = await dlmmWork;
  events.push(...dlmmResult.events);
  events.sort(compareEvents);
  return {
    events, coverage, summary: summarizeLpCoverage(coverage),
    // Meteora DLMM transactions that were classified but are NOT liquidity events (rebalances, fee claims, swaps, zero-amount
    // calls, unverified). Kept so that every exclusion can be traced to a signature.
    dlmm: dlmm?.session ? {
      program_id: DLMM_PROGRAM_ID, source: DLMM_SOURCE_LABEL,
      pools_queried: dlmmToQuery.length,
      not_counted_as_liquidity: dlmmResult.nonEvents, not_counted_truncated: dlmmResult.nonEventsTruncated
    } : null
  };
}

/* --------------------------------------------------------------------- trades */

export function normalizeTrade(row, mint) {
  const a = row?.attributes || {};
  const t = Date.parse(a.block_timestamp);
  if (!Number.isFinite(t)) return null;
  // Direction relative to the investigated mint. The provider `kind` is relative to each pool's base token.
  const kind = a.from_token_address === mint ? "sell" : a.to_token_address === mint ? "buy" : null;
  let tokenAmount = null;
  if (a.from_token_address === mint) tokenAmount = num(a.from_token_amount);
  else if (a.to_token_address === mint) tokenAmount = num(a.to_token_amount);
  return {
    id: row.id,
    category: kind === "sell" ? "SWAP_SELL" : kind === "buy" ? "SWAP_BUY" : "SWAP_UNKNOWN",
    kind,
    provider_kind: a.kind || null,
    timestamp: iso(t),
    wallet: a.tx_from_address || null,
    pool_address: a.pool_address || null,
    dex: a.pool_dex || null,
    from_token_address: a.from_token_address || null,
    from_amount: num(a.from_token_amount),
    to_token_address: a.to_token_address || null,
    to_amount: num(a.to_token_amount),
    token_amount: tokenAmount,
    usd_value: num(a.volume_in_usd),
    tx_hash: a.tx_hash || null,
    block_number: a.block_number ?? null,
    is_anomalous: a.is_anomalous === true,
    source: "CoinGecko /trades/range"
  };
}

/** Legacy limit names stay valid: `tradeMaxPages` is an alias for the API-call budget. */
function retrievalLimits(limits) {
  return {
    pageSize: limits.tradePageSize ?? RETRIEVAL_DEFAULTS.pageSize,
    maxCalls: limits.tradeMaxPages ?? limits.maxCalls ?? RETRIEVAL_DEFAULTS.maxCalls,
    maxRecords: limits.maxRecords ?? RETRIEVAL_DEFAULTS.maxRecords,
    timeBudgetMs: limits.timeBudgetMs === undefined ? RETRIEVAL_DEFAULTS.timeBudgetMs : limits.timeBudgetMs,
    concurrency: limits.concurrency ?? RETRIEVAL_DEFAULTS.concurrency,
    ...Object.fromEntries(["graceMs", "splitAfterPages", "targetPagesPerSlice", "maxSlices", "minCallGapMs", "maxRetries", "retryBaseMs", "retryMaxMs", "maxRetryAfterMs", "maxStalePages", "maxConsecutive400"]
      .filter(k => limits[k] !== undefined).map(k => [k, limits[k]]))
  };
}

export async function fetchTrades(cg, mint, range, limits = LIMITS, hooks = {}) {
  const L = retrievalLimits(limits);
  const fromSec = Math.floor(range.from / 1000), toSec = Math.floor(range.to / 1000);   // UNIX seconds: exact boundaries
  const { budget = null, signal } = hooks;
  const r = await retrieveTrades({
    cg, basePath: `/onchain/networks/solana/tokens/${encodeURIComponent(mint)}/trades/range`, fromSec, toSec, limits: L,
    signal, budget, ...(hooks.now ? { now: hooks.now } : {}), ...(hooks.sleep ? { sleep: hooks.sleep } : {})
  });

  // Every raw record ends in exactly one bucket below, so the accounting reconciles with what the provider sent.
  const byId = new Map();
  let outsideMs = 0, flagged = 0, rejectedByNormalizer = 0;
  for (const row of r.rows) {
    const tr = normalizeTrade(row, mint);
    if (!tr) { rejectedByNormalizer++; continue; }
    const t = Date.parse(tr.timestamp);
    if (t < range.from || t > range.to) { outsideMs++; continue; }     // inside the requested seconds but outside the exact milliseconds
    if (tr.is_anomalous) { flagged++; continue; }
    byId.set(tr.id, tr);
  }
  const trades = [...byId.values()].sort(compareEvents);
  const a = r.accounting;
  const accounting = {
    raw_records_received: a.raw_records,
    invalid_id: a.invalid_id,
    malformed_timestamp: a.malformed_timestamp + rejectedByNormalizer,
    outside_requested_window: a.outside_requested_window,
    outside_period_milliseconds: outsideMs,
    provider_duplicates: a.provider_duplicates,
    boundary_refetch: a.boundary_refetch,
    provider_flagged_anomalous: flagged,
    unique_in_window: a.unique_records,
    analysed: trades.length
  };
  accounting.unexplained = accounting.raw_records_received
    - (accounting.invalid_id + accounting.malformed_timestamp + accounting.outside_requested_window + accounting.provider_duplicates
      + accounting.boundary_refetch + accounting.outside_period_milliseconds + accounting.provider_flagged_anomalous + accounting.analysed);
  accounting.reconciles = accounting.unexplained === 0;

  const failedAll = !r.rows.length && (r.first_error || r.stop_reason === "error");
  const status = failedAll ? "error"
    : r.stop_reason === "complete" ? (trades.length ? "complete" : "empty")
    : r.stop_reason === "time_budget" ? "partial_time"
    : r.stop_reason === "call_budget" || r.stop_reason === "record_budget" ? "partial_cap"
    : "partial_error";
  const isPartial = status.startsWith("partial_");
  // Name the budget that actually stopped retrieval: the trade-call cap, or the investigation-wide total.
  const stoppedOnTradeCap = r.stop_reason === "call_budget" && r.calls >= L.maxCalls;
  const totalBudget = stoppedOnTradeCap || !budget ? L.maxCalls : budget.maxCalls;
  const meta = {
    requested_period: { from: iso(range.from), to: iso(range.to) },
    status,
    is_partial: isPartial,
    stop_reason: r.stop_reason,
    partial_reasons: !isPartial ? [] : [
      r.stop_reason === "call_budget" ? `API-call budget of ${totalBudget} calls reached`
        : r.stop_reason === "record_budget" ? `record cap of ${L.maxRecords} reached`
        : r.stop_reason === "time_budget" ? `time limit of ${L.timeBudgetMs} ms reached`
        : r.stop_reason === "provider_bounds_violation" ? "provider returned records outside the requested bounds"
        : "API error during retrieval"
    ],
    cap: Math.min(L.maxRecords, L.maxCalls * L.pageSize),
    pages: r.ok_calls, page_size: L.pageSize,
    raw_records_received: a.raw_records,
    in_period_count: trades.length,
    records_analysed: trades.length,
    outside_period_excluded: a.outside_requested_window + outsideMs,
    duplicates_removed: a.provider_duplicates,                          // provider duplicates only
    boundary_refetched: a.boundary_refetch,                             // our own re-fetch at slice boundaries
    invalid_records: accounting.invalid_id + accounting.malformed_timestamp,
    accounting,
    anomalous: {
      requested_from_provider: "include_anomalous=false (documented default: anomalous trades excluded)",
      excluded_by_provider_count: null,           // the provider does not report how many it excluded
      returned_flagged_and_excluded_by_app: flagged
    },
    observed: trades.length ? {
      earliest: trades[trades.length - 1].timestamp,
      latest: trades[0].timestamp,
      duration_ms: Date.parse(trades[0].timestamp) - Date.parse(trades[trades.length - 1].timestamp)
    } : { earliest: null, latest: null, duration_ms: null },
    coverage: r.coverage,
    retrieval: {
      strategy: "adaptive time slices over cursor pagination",
      concurrency: L.concurrency,
      calls: r.calls, ok_calls: r.ok_calls, retries: r.retries, rate_limited: r.rate_limited, waited_ms: r.waited_ms,
      elapsed_ms: r.elapsed_ms, stop_reason: r.stop_reason,
      slices: r.slices,
      ordering_violations: r.ordering_violations,
      bounds_violations: r.bounds_violations,
      cursor_anomalies: r.cursor_anomalies,
      budget: { time_ms: L.timeBudgetMs, calls: totalBudget, trade_calls: L.maxCalls, records: L.maxRecords }
    },
    ordering: "newest first within each slice (checked at runtime)",
    error: r.first_error
  };
  meta.coverage_text = describeTradeCoverage(meta);
  return { trades, meta, slice_details: r.slice_details };
}

/**
 * Choose the records sent to the browser. Statistics are computed BEFORE this on every analysed record.
 * Priority: the largest sellers' transactions, then the largest trades, then the newest trades.
 */
export function boundTrades(trades, stats, max = LIMITS.browserMaxTrades) {
  if (trades.length <= max) {
    return { records: trades, bounded: false, rule: "every analysed record is returned" };
  }
  const chosen = new Map();
  const add = t => { if (chosen.size < max && !chosen.has(t.id)) chosen.set(t.id, t); };
  const topWallets = (stats?.seller_concentration?.top_sellers || []).slice(0, 10).map(s => s.wallet);
  const perSeller = Math.max(1, Math.min(100, Math.floor((max * 0.3) / Math.max(1, topWallets.length))));
  for (const w of topWallets) {
    trades.filter(t => t.kind === "sell" && t.wallet === w && typeof t.usd_value === "number")
      .sort((a, b) => b.usd_value - a.usd_value).slice(0, perSeller).forEach(add);
  }
  const largest = Math.max(1, Math.min(500, Math.floor(max * 0.2)));
  trades.filter(t => typeof t.usd_value === "number").sort((a, b) => b.usd_value - a.usd_value).slice(0, largest).forEach(add);
  for (const t of trades) { if (chosen.size >= max) break; add(t); }                // `trades` is newest first
  const records = [...chosen.values()].sort(compareEvents);
  return {
    records, bounded: true,
    rule: `the ${perSeller} largest sells of each of the top ${topWallets.length} sellers, the ${largest} largest trades, and the newest trades up to ${max} records`
  };
}

const STEPS = [1e3, 10e3, 60e3, 5 * 60e3, 15 * 60e3, 3600e3, 6 * 3600e3, 24 * 3600e3];
export function pickStep(spanMs) {
  return STEPS.find(s => spanMs / s <= 60) ?? STEPS[STEPS.length - 1];
}

export function computeStats(trades, meta) {
  const buys = trades.filter(t => t.kind === "buy");
  const sells = trades.filter(t => t.kind === "sell");
  const distinct = arr => new Set(arr.map(t => t.wallet).filter(Boolean));
  const buyVol = sumUsd(buys), sellVol = sumUsd(sells);

  // Seller concentration uses only sells that carry a USD value.
  const valuedSells = sells.filter(t => t.wallet && typeof t.usd_value === "number");
  const bySeller = new Map(), countBySeller = new Map();
  for (const t of valuedSells) {
    bySeller.set(t.wallet, (bySeller.get(t.wallet) || 0) + t.usd_value);
    countBySeller.set(t.wallet, (countBySeller.get(t.wallet) || 0) + 1);
  }
  const denom = [...bySeller.values()].reduce((a, b) => a + b, 0);
  const ranked = [...bySeller.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const share = n => (denom > 0 ? ranked.slice(0, n).reduce((s, [, v]) => s + v, 0) / denom : null);
  const concStatus = sells.length === 0 ? "none" : valuedSells.length === 0 ? "unavailable"
    : valuedSells.length < sells.length ? "partial" : "complete";
  const seller_concentration = {
    basis: "sell records that carry a USD value and a sender address",
    status: concStatus, valued_sell_count: valuedSells.length, sell_count: sells.length,
    unvalued_or_unattributed_sells: sells.length - valuedSells.length,
    observed_sell_volume_usd: valuedSells.length ? denom : null,
    largest_seller: ranked.length ? {
      wallet: ranked[0][0], usd_volume: ranked[0][1], sell_count: countBySeller.get(ranked[0][0]),
      share_of_observed_sell_volume: denom > 0 ? ranked[0][1] / denom : null
    } : null,
    top3_share: share(3), top5_share: share(5),
    top_sellers: ranked.slice(0, 10).map(([wallet, usd]) => ({
      wallet, usd_volume: usd, sell_count: countBySeller.get(wallet),
      share_of_observed_sell_volume: denom > 0 ? usd / denom : null
    }))
  };

  const bins = [
    { label: "< $100", min: 0, max: 100 }, { label: "$100 – $1k", min: 100, max: 1e3 },
    { label: "$1k – $10k", min: 1e3, max: 1e4 }, { label: "$10k – $100k", min: 1e4, max: 1e5 },
    { label: "≥ $100k", min: 1e5, max: null }
  ].map(b => ({ ...b, buys: 0, sells: 0 }));
  let unvalued = 0;
  for (const t of trades) {
    if (!t.kind) { continue; }
    if (typeof t.usd_value !== "number") { unvalued++; continue; }
    const b = bins.find(b => t.usd_value >= b.min && (b.max === null || t.usd_value < b.max));
    if (b) b[t.kind === "buy" ? "buys" : "sells"]++;
  }

  // Chart window = the interval actually observed (when partial) or the whole requested period (when complete).
  const req = meta.requested_period;
  const win = meta.is_partial && meta.observed.earliest
    ? { from: Date.parse(meta.observed.earliest), to: Date.parse(meta.observed.latest), basis: "observed_interval" }
    : { from: Date.parse(req.from), to: Date.parse(req.to), basis: "requested_period" };
  const step = pickStep(Math.max(win.to - win.from, 1));
  const start = Math.floor(win.from / step) * step;
  const series = [];
  const intervals = meta.coverage && meta.coverage.interval_count <= (meta.coverage.intervals || []).length ? meta.coverage.intervals : null;
  for (let t = start; t <= win.to; t += step) {
    series.push({ t: iso(t), coverage: intervals ? coverageOfWindow(intervals, t, t + step) : "full", buys: 0, sells: 0, buy_usd: 0, sell_usd: 0, buy_valued: 0, sell_valued: 0, sellers: new Set() });
  }
  for (const tr of trades) {
    if (!tr.kind) continue;
    const b = series[Math.floor((Date.parse(tr.timestamp) - start) / step)];
    if (!b) continue;
    if (tr.kind === "buy") { b.buys++; if (typeof tr.usd_value === "number") { b.buy_usd += tr.usd_value; b.buy_valued++; } }
    else { b.sells++; if (typeof tr.usd_value === "number") { b.sell_usd += tr.usd_value; b.sell_valued++; } if (tr.wallet) b.sellers.add(tr.wallet); }
  }

  return {
    basis: "retrieved_records",
    method: "Calculated from the retrieved swap records only. A swap is a sell when the investigated mint is the token sent and a buy when it is the token received. The provider `kind` field is relative to each pool's base token and is not used.",
    evidence_window: { from: meta.observed.earliest, to: meta.observed.latest, duration_ms: meta.observed.duration_ms },
    sell_window: sells.length ? {
      earliest: sells.reduce((m, t) => (t.timestamp < m ? t.timestamp : m), sells[0].timestamp),
      latest: sells.reduce((m, t) => (t.timestamp > m ? t.timestamp : m), sells[0].timestamp)
    } : null,
    coverage_fraction: meta.coverage ? meta.coverage.fraction : null,
    is_partial: meta.is_partial,
    coverage_text: meta.coverage_text,
    trade_count: trades.length,
    buy_count: buys.length, sell_count: sells.length,
    unclassified_count: trades.length - buys.length - sells.length,
    buy_volume: buyVol, sell_volume: sellVol,
    buy_volume_usd: buyVol.sum, sell_volume_usd: sellVol.sum,
    distinct_buyers: distinct(buys).size, distinct_sellers: distinct(sells).size,
    missing_wallet_count: trades.filter(t => !t.wallet).length,
    seller_concentration,
    size_distribution: bins,
    size_distribution_unvalued: unvalued,
    series_window: { from: iso(win.from), to: iso(win.to), basis: win.basis },
    time_bucket_ms: step,
    series: series.map(b => ({ ...b, sellers: b.sellers.size }))
  };
}

/* ------------------------------------------------------------------- findings */

const usdText = v => "$" + Number(v).toLocaleString("en-US", { maximumFractionDigits: 0 });

export function buildFindings(inv) {
  const f = [];
  const { liquidity, stats, trades_meta: tm } = inv;
  const lp = liquidity.summary;
  const removes = liquidity.events.filter(e => e.category === "LP_REMOVE");
  const adds = liquidity.events.filter(e => e.category === "LP_ADD");
  const lpGap = lp.any_gap;

  // ---- liquidity
  if (!lp.queried) {
    f.push({ code: "LP_COVERAGE_UNAVAILABLE", kind: "unknown", scope: "none",
      text: `No pool was successfully queried for liquidity events. ${lp.text} Nothing can be concluded about liquidity withdrawals.` });
  } else {
    const gapNote = lpGap ? " Pools that failed, were incomplete, were not queried or are on unsupported DEXs are not covered by this statement." : "";
    if (removes.length) {
      const v = sumUsd(removes);
      f.push({ code: "LIQUIDITY_REMOVAL_OBSERVED", kind: "observation", scope: "queried_pools",
        text: `Liquidity removal observed: ${removes.length} removal event(s) in ${new Set(removes.map(e => e.pool_address)).size} queried pool(s). Combined reported USD value of both assets: ${v.sum === null ? "unavailable" : usdText(v.sum)}${v.status === "partial" ? ` (partial: ${v.missing} of ${v.total} event(s) without a valuation)` : ""}.${gapNote}` });
    } else {
      f.push({ code: "NO_REMOVAL_IN_QUERIED_POOLS", kind: "observation", scope: "queried_pools",
        text: `No liquidity removal events were returned for the ${lp.queried} queried pool(s) in the retrieved period.${gapNote}` });
    }
    if (adds.length) {
      const v = sumUsd(adds);
      f.push({ code: "LIQUIDITY_ADDITION_OBSERVED", kind: "observation", scope: "queried_pools",
        text: `Liquidity addition observed: ${adds.length} addition event(s). Combined reported USD value: ${v.sum === null ? "unavailable" : usdText(v.sum)}${v.status === "partial" ? ` (partial: ${v.missing} without a valuation)` : ""}.` });
    }
  }
  for (const c of liquidity.coverage.filter(c => c.status === "query_failed")) {
    f.push({ code: "LP_QUERY_FAILED", kind: "unknown", scope: "pool",
      text: `Liquidity events for pool ${c.pool_address} could not be retrieved (${c.error?.message || "unknown error"}). Its LP activity is unknown.` });
  }

  // ---- trades
  if (tm.status === "error") {
    f.push({ code: "TRADES_UNAVAILABLE", kind: "unknown", scope: "none", text: `Trade data could not be retrieved: ${tm.error?.message || "unknown error"}.` });
  } else if (tm.status === "empty") {
    f.push({ code: "NO_TRADES_RETURNED", kind: "observation", scope: "requested_period", text: "The provider returned no swap records for this token in the requested period." });
  } else if (stats) {
    const scope = tm.is_partial ? "retrieved_records" : "requested_period";
    const lead = tm.is_partial ? "In the retrieved trade records only" : "In the retrieved trade records";
    if (tm.is_partial) {
      f.push({ code: "TRADE_COVERAGE_PARTIAL", kind: "unknown", scope: "retrieved_records",
        text: `Trade coverage is partial. ${tm.coverage_text} Findings below describe only the retrieved records and must not be read as activity for the whole period.` });
    }
    if (stats.sell_count > stats.buy_count && stats.buy_count > 0) {
      f.push({ code: "SELL_PRESSURE_OBSERVED", kind: "calculation", scope,
        text: `${lead}, sell transactions (${stats.sell_count.toLocaleString()}) outnumber buy transactions (${stats.buy_count.toLocaleString()}).` });
    }
    const sv = stats.sell_volume, bv = stats.buy_volume;
    if (sv.status === "complete" && bv.status === "complete") {
      if (sv.sum > bv.sum) f.push({ code: "SELL_VOLUME_EXCEEDS_BUY_VOLUME", kind: "calculation", scope,
        text: `${lead}, USD sell volume (${usdText(sv.sum)}) exceeds USD buy volume (${usdText(bv.sum)}).` });
    } else if ((sv.status === "partial" || sv.status === "unavailable" || bv.status === "partial" || bv.status === "unavailable") && stats.trade_count) {
      f.push({ code: "USD_VALUATION_INCOMPLETE", kind: "unknown", scope,
        text: `USD volumes are incomplete: sells ${sv.valued}/${sv.total} valued, buys ${bv.valued}/${bv.total} valued. Transaction counts are unaffected; USD comparisons are not made.` });
    }
    const sc = stats.seller_concentration;
    if (sc.status !== "none" && sc.status !== "unavailable") {
      const q = sc.status === "partial" ? ` (based on ${sc.valued_sell_count} of ${sc.sell_count} sells that carry a USD value)` : "";
      if (stats.distinct_sellers >= 5 && sc.top5_share !== null && sc.top5_share < 0.5) {
        f.push({ code: "SELLING_DISTRIBUTED", kind: "calculation", scope,
          text: `${lead}, selling is spread across ${stats.distinct_sellers.toLocaleString()} distinct sender addresses; the five largest account for ${(sc.top5_share * 100).toFixed(1)}% of observed sell volume${q}. This describes distribution only and does not establish any relationship between the addresses.` });
      } else if (sc.largest_seller?.share_of_observed_sell_volume > 0.5) {
        f.push({ code: "SELLING_CONCENTRATED", kind: "calculation", scope,
          text: `${lead}, one sender address accounts for ${(sc.largest_seller.share_of_observed_sell_volume * 100).toFixed(1)}% of observed sell volume${q}. A sender address is not a verified owner.` });
      }
    }
    if (removes.length && stats.sell_count > 0) {
      const t0 = Date.parse(tm.observed.earliest), t1 = Date.parse(tm.observed.latest);
      const cov = tm.coverage && tm.coverage.interval_count <= (tm.coverage.intervals || []).length ? tm.coverage.intervals : null;
      const overlap = removes.some(e => {
        const t = Date.parse(e.timestamp);
        return cov ? isCoveredAtSec(cov, Math.floor(t / 1000)) : (t >= t0 && t <= t1);
      });
      if (tm.is_partial && !overlap) {
        f.push({ code: "LP_AND_TRADE_WINDOWS_DISJOINT", kind: "unknown", scope: "retrieved_records",
          text: `Liquidity removals and sell records were both retrieved, but ${cov ? `the retrieved trades cover ${formatCoveragePercent(tm.coverage.fraction, tm.coverage.fully_covered)} of the requested period and no removal falls inside a covered part` : `the retrieved trades cover only ${fmtDuration(tm.observed.duration_ms)} (${tm.observed.earliest} to ${tm.observed.latest}) and no removal falls inside it`}. Their relationship in time cannot be assessed from this data.` });
      } else {
        f.push({ code: "MIXED_ACTIVITY_OBSERVED", kind: "observation", scope,
          text: `Mixed liquidity and selling activity observed: removals and sells both appear in the retrieved data${tm.is_partial ? " (within the covered part of the period)" : ""}. Proximity in time is not evidence of causation or coordination.` });
      }
    }
  }

  if (!removes.length && !(stats && stats.sell_count > 0 && !tm.is_partial)) {
    f.push({ code: "INSUFFICIENT_EVIDENCE", kind: "unknown", scope: "none",
      text: "Insufficient evidence from the available data to describe exit-related activity for the whole requested period." });
  }
  return f;
}

export function buildLimitations(inv) {
  const tm = inv.trades_meta, cov = inv.liquidity.coverage, L = [];
  L.push(`Liquidity-event coverage through this integration is limited to ${SUPPORTED_LP_DEXES} pools on Solana. Pools on other DEXs have unavailable LP-event data, which is not evidence that nothing happened.`);
  L.push("Liquidity-event history is documented as available from May 2026 onwards.");
  if (inv.pool_discovery.error) L.push(`Pool discovery failed: ${inv.pool_discovery.error.message}. No pool-level liquidity coverage exists for this investigation.`);
  L.push(`Pool discovery reads the first page of pools returned by the provider (${inv.pool_discovery.returned} returned); further pools may exist.`);
  L.push(`At most ${LIMITS.lpMaxPools} pools are queried for liquidity events (highest reported liquidity first), up to ${LIMITS.lpMaxPages * LIMITS.lpPageSize} events each.`);
  const b = tm.retrieval?.budget;
  L.push("Trade history requests are limited to a 30-day range. Retrieval is budgeted" + (b ? ` (up to ${b.calls} API calls, ${Number(b.records).toLocaleString("en-US")} records and ${Math.round(b.time_ms / 1000)} s per investigation, in parallel time slices)` : "") + "; when a budget is reached the dataset is marked partial.");
  L.push(`Trade coverage: ${tm.coverage_text}`);
  if (tm.retrieval) {
    const sl = tm.retrieval.slices;
    L.push(`Retrieval used ${tm.retrieval.calls} API call(s) in ${(tm.retrieval.elapsed_ms / 1000).toFixed(1)} s (${tm.retrieval.retries} retried, ${tm.retrieval.rate_limited} rate-limited). Time slices: ${sl.total} created, ${sl.completed} completed, ${sl.split} split further, ${sl.partial} partial, ${sl.failed} failed, ${sl.not_started} not started. Stopped because: ${tm.retrieval.stop_reason}.`);
  }
  if (tm.coverage && tm.coverage.gap_count) L.push(`${tm.coverage.gap_count} part(s) of the requested period were not retrieved. Absence of records in those parts is not evidence of no trading.`);
  if (inv.payload?.bounded) L.push(`The browser received ${inv.payload.records_returned.toLocaleString("en-US")} of ${inv.payload.records_analysed.toLocaleString("en-US")} analysed trade records (${inv.payload.bound_rule}). Statistics, seller shares and findings use all analysed records; the timeline and transaction tables show only the returned subset.`);
  if (tm.is_partial) L.push("All trade statistics, charts and trade-derived findings describe only the retrieved records. Narrowing the period may improve coverage but does not guarantee complete retrieval.");
  if (tm.error) L.push(`Trade retrieval error: ${tm.error.message}`);
  if (tm.outside_period_excluded) L.push(`${tm.outside_period_excluded} trade record(s) outside the requested period were excluded.`);
  if (tm.duplicates_removed) L.push(`${tm.duplicates_removed} duplicate trade record(s) returned by the provider were removed.`);
  if (tm.accounting && (tm.accounting.invalid_id || tm.accounting.malformed_timestamp)) L.push(`${tm.accounting.invalid_id + tm.accounting.malformed_timestamp} trade record(s) were discarded as malformed (${tm.accounting.invalid_id} without an id, ${tm.accounting.malformed_timestamp} with an unreadable timestamp).`);
  if (tm.accounting && tm.accounting.provider_flagged_anomalous) L.push(`${tm.accounting.provider_flagged_anomalous} record(s) flagged anomalous by the provider were excluded.`);
  if (tm.retrieval?.ordering_violations) L.push(`The provider returned ${tm.retrieval.ordering_violations} record(s) out of newest-first order. Coverage is never credited to a partly retrieved slice whose order was violated.`);
  if (tm.retrieval?.bounds_violations) L.push(`The provider returned ${tm.retrieval.bounds_violations} record(s) outside the bounds that were requested. Coverage is not claimed for the slices involved.`);
  if (tm.retrieval?.cursor_anomalies) L.push(`${tm.retrieval.cursor_anomalies} time slice(s) stopped because the provider's pagination made no progress (repeated cursor or empty page with a cursor).`);
  L.push("Anomalous trades: the request sets include_anomalous=false (the documented default). The provider does not report how many it withheld, so that count is unknown" + (tm.anomalous.returned_flagged_and_excluded_by_app ? `; ${tm.anomalous.returned_flagged_and_excluded_by_app} flagged record(s) that were returned anyway were excluded by Understory.` : "."));
  if (inv.stats) {
    const { sell_volume: sv, buy_volume: bv } = inv.stats;
    if (sv.missing) L.push(`${sv.missing} of ${sv.total} sell record(s) carry no USD value; sell USD totals and seller shares are ${sv.status === "unavailable" ? "unavailable" : "partial"}.`);
    if (bv.missing) L.push(`${bv.missing} of ${bv.total} buy record(s) carry no USD value; buy USD totals are ${bv.status === "unavailable" ? "unavailable" : "partial"}.`);
  }
  for (const c of cov) {
    if (c.status === "query_failed") L.push(`Liquidity events failed for pool ${c.pool_address}: ${c.error?.message}`);
    if (c.status === "queried_partial") L.push(`Liquidity events for pool ${c.pool_address} are incomplete${c.error ? ` (${c.error.message})` : ""}; the retrieved pages cover from ${c.covered_from}.`);
    if (c.status === "not_queried_limit") L.push(`Pool ${c.pool_address} has LP-event coverage but was not queried (pool limit of ${LIMITS.lpMaxPools}).`);
    if (c.status === "not_queried_pool_mismatch") L.push(`Pool ${c.pool_address} was not queried because its token mints do not include the investigated mint.`);
  }
  const dl = cov.filter(c => c.lp_source === "helius_dlmm" && (c.queried || c.status === "unsupported_dex" && c.dlmm));
  if (dl.length) {
    L.push("Meteora DLMM liquidity events come from Helius Parsed Events (decoded Solana transactions), not from CoinGecko. Each pool account is confirmed to be owned by the DLMM program, and an event is counted only when the tokens moved by its liquidity instructions equal the change in the pool vault balances.");
    L.push("Meteora DLMM: only transactions that add or remove liquidity are retrieved. Rebalances (liquidity both removed and added in one transaction), fee claims, swaps and zero-amount bot calls are not counted as additions or removals; the ones that were retrieved are listed under liquidity.dlmm with their signatures. A removal can include the fees paid out with it.");
    L.push("Meteora DLMM events carry no USD value because no reliable valuation exists for them; USD totals of liquidity events cover only events from other sources.");
    L.push("The Helius scan has no time filter. It is paged newest first, and a pool that stops early (page, call, credit or time limit) is marked incomplete with the oldest point actually scanned.");
    const uv = dl.reduce((n, c) => n + (c.dlmm?.unverified_transactions || 0), 0);
    if (uv) L.push(`${uv} Meteora DLMM transaction(s) could not be verified against the pool vault balances and were not counted.`);
  }
  L.push("Figures are provider-reported (CoinGecko API / GeckoTerminal on-chain data" + (dl.length ? " and Helius decoded Solana transactions" : "") + ") and have not been independently verified on-chain" + (dl.length ? ", except that Meteora DLMM amounts are reconciled with on-chain vault balances" : "") + ".");
  L.push("A sender address (tx_from_address) is the transaction signer reported by the provider; it is not proof of beneficial ownership, and similar activity from several addresses is not proof of coordination.");
  L.push("The combined USD value of a liquidity event covers both pool assets, not only the investigated token.");
  return L;
}

/* ----------------------------------------------------------------- orchestration */

export async function runInvestigation({ cg, snapshot, range, limits = LIMITS, now = Date.now(), budget: sharedBudget = null, signal, helius = null }) {
  // One call budget and one cancellation signal cover every CoinGecko request of this investigation.
  const budget = sharedBudget || createCallBudget({
    cg, maxCalls: limits.maxCalls ?? LIMITS.maxCalls, signal,
    retry: { maxRetries: limits.maxRetries, baseMs: limits.retryBaseMs, maxMs: limits.retryMaxMs, maxRetryAfterMs: limits.maxRetryAfterMs }
  });
  // Liquidity events and trades run together and draw on the same ceiling. Each is protected a fair share (about half of
  // the unspent budget) while the other runs; the trade share is handed back as soon as trade retrieval ends, and the
  // liquidity share as soon as the liquidity queries end. The total can never exceed the ceiling.
  budget.reserve("trades", Infinity);
  // Meteora DLMM events come from Helius, with their own session (call, credit and time ceilings) and their own ledger.
  const heliusSession = helius?.configured ? helius.newSession({ signal }) : null;
  const dlmm = heliusSession ? { session: heliusSession, deadline: Number.isFinite(limits.timeBudgetMs) ? Date.now() + limits.timeBudgetMs : null } : null;
  const [liquidity, tradeRes] = await Promise.all([
    fetchLiquidity(cg, snapshot, range, limits, budget, dlmm),
    fetchTrades(cg, snapshot.mint, range, limits, { budget, signal: signal || budget.signal }).finally(() => budget.release("trades"))
  ]);
  const poolError = snapshot.data_gaps?.pools || null;
  if (poolError && !snapshot.pools.length) {
    liquidity.summary.text = `Pool discovery failed (${poolError.message}), so no pool could be checked for liquidity events. This is not evidence that the token has no pools. ` + liquidity.summary.text;
  }
  // Statistics and findings are computed on EVERY analysed record. Only the browser payload is bounded afterwards.
  const stats = tradeRes.meta.status === "error" ? null : computeStats(tradeRes.trades, tradeRes.meta);
  const bound = boundTrades(tradeRes.trades, stats, limits.browserMaxTrades ?? LIMITS.browserMaxTrades);
  tradeRes.meta.records_returned = bound.records.length;
  const inv = {
    kind: "investigation",
    mint: snapshot.mint,
    network: "solana",
    generated_at: iso(now),
    period: { from: iso(range.from), to: iso(range.to), max_trade_range_days: 30, ...(range.clamped_for_clock_skew ? { end_moved_back_for_clock_skew_ms: range.end_moved_back_ms, clock_skew_allowance_ms: range.clock_skew_allowance_ms } : {}) },
    token: snapshot.token,
    price: snapshot.price,
    pools: snapshot.pools,
    pool_discovery: { pages_fetched: limits.poolPagesFetched, returned: snapshot.pools.length, may_be_incomplete: true, error: poolError },
    data_gaps: snapshot.data_gaps,
    liquidity: { events: liquidity.events, coverage: liquidity.coverage, summary: liquidity.summary,
      limits: { max_pools_queried: limits.lpMaxPools, max_events_per_pool: limits.lpMaxPages * limits.lpPageSize,
        ...(heliusSession ? { dlmm_max_pools_queried: limits.dlmmMaxPools ?? DLMM_SCAN_DEFAULTS.dlmmMaxPools, dlmm_max_scan_pages_per_pool: limits.dlmmMaxPages ?? DLMM_SCAN_DEFAULTS.dlmmMaxPages } : {}) },
      ...(liquidity.dlmm ? { dlmm: liquidity.dlmm } : {}) },
    trades: bound.records,
    trades_meta: tradeRes.meta,
    payload: {
      records_analysed: tradeRes.trades.length,
      records_returned: bound.records.length,
      bounded: bound.bounded,
      bound_rule: bound.rule,
      note: bound.bounded
        ? "Statistics and findings use every analysed record. The trades array and the timeline contain only the returned subset."
        : "Every analysed record is included."
    },
    provider_calls: budget.usage(),
    // Helius is metered separately from CoinGecko: its own calls, credits and cap. The API key is never part of this object.
    helius_usage: heliusSession ? { configured: true, ...heliusSession.usage() } : { configured: Boolean(helius?.configured) },
    stats,
    attribution: ["On-chain data provided by GeckoTerminal (https://www.geckoterminal.com)", "Powered by CoinGecko API (https://www.coingecko.com/en/api/)"],
    sources: ["CoinGecko API /onchain/networks/solana/tokens/{mint}/info, /pools, /trades/range", "CoinGecko API /onchain/networks/solana/pools/{pool}/liquidity_events",
      ...(heliusSession && liquidity.coverage.some(c => c.lp_source === "helius_dlmm" && c.queried) ? ["Helius Parsed Events /v1/parsed-events/scan (Meteora DLMM liquidity events, decoded Solana transactions)"] : [])]
  };
  inv.findings = buildFindings(inv);
  inv.limitations = buildLimitations(inv);
  inv.timeline_size = mergeTimeline(inv.liquidity.events, inv.trades).length;
  inv.timeline_total_analysed = inv.liquidity.events.length + tradeRes.trades.length;
  return inv;
}
