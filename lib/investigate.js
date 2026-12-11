// Understory exit-forensics pipeline:
// pool discovery -> LP events + swap trades -> normalisation -> deterministic statistics -> findings.
// Every figure comes from records returned by CoinGecko (GeckoTerminal on-chain data). Nothing is estimated.

import { compareEvents, describeTradeCoverage, fmtDuration, mergeTimeline, summarizeLpCoverage, sumUsd } from "../public/core.js";

export const LIMITS = Object.freeze({
  maxRangeMs: 30 * 24 * 3600 * 1000,   // documented max window for trade-history requests
  lpPageSize: 50,                      // documented max per_page for liquidity_events
  lpMaxPages: 6,
  lpMaxPools: 8,
  tradePageSize: 300,                  // documented max per_page for trades/range
  tradeMaxPages: 10,                   // => 3,000 records
  poolPagesFetched: 1,
  timeBudgetMs: null                   // optional wall-clock budget for trade pagination (set by the server)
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

export function parseRange(fromStr, toStr, now = Date.now()) {
  let to = toStr ? Date.parse(toStr) : now;
  let from = fromStr ? Date.parse(fromStr) : to - 7 * 24 * 3600 * 1000;
  if (!Number.isFinite(from) || !Number.isFinite(to)) {
    const e = new Error("Invalid date range."); e.statusCode = 400; throw e;
  }
  if (to > now) to = now;
  if (from >= to) {
    const e = new Error("The start of the period must be before its end."); e.statusCode = 400; throw e;
  }
  if (to - from > LIMITS.maxRangeMs) {
    const e = new Error("Trade history requests are limited to a 30-day range."); e.statusCode = 400; throw e;
  }
  return { from, to };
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

export async function fetchLiquidity(cg, snapshot, range, limits = LIMITS) {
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
    const dexSupported = lpSupported(p.dex);
    return {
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
  eligible.forEach((c, i) => { c.lp_lookup_rank = i + 1; if (i >= limits.lpMaxPools) c.status = "not_queried_limit"; });
  const toQuery = eligible.slice(0, limits.lpMaxPools);

  const events = [];
  await Promise.all(toQuery.map(async cov => {
    const seen = new Set();
    let cursor = null, ordered = true, prevTs = Infinity, count = 0, stoppedEarly = false, finished = false;
    try {
      for (let page = 0; page < limits.lpMaxPages; page++) {
        const qs = `per_page=${limits.lpPageSize}` + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : "");
        const res = await cg(`/onchain/networks/solana/pools/${encodeURIComponent(cov.pool_address)}/liquidity_events?${qs}`);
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
      cov.error = errInfo(e);
      if (e?.httpStatus === 400 && cov.pages_fetched === 0) cov.pool_supported = false;
      cov.events_in_period = count;
      if (cov.pages_fetched > 0 && count >= 0 && cov.queried) {
        cov.truncated = true;
        cov.status = "queried_partial";      // some pages succeeded before the failure
        cov.covered_from = cov.oldest_retrieved && Date.parse(cov.oldest_retrieved) > range.from ? cov.oldest_retrieved : iso(range.from);
      } else {
        cov.status = "query_failed";
        cov.events_in_period = null;
      }
    }
  }));

  events.sort(compareEvents);
  return { events, coverage, summary: summarizeLpCoverage(coverage) };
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

export async function fetchTrades(cg, mint, range, limits = LIMITS) {
  const byId = new Map();
  let cursor = null, pages = 0, hitCap = false, timedOut = false, error = null, rawCount = 0, duplicates = 0, outside = 0, flagged = 0;
  const startedAt = Date.now();
  const fromSec = Math.floor(range.from / 1000), toSec = Math.floor(range.to / 1000);   // UNIX seconds: exact boundaries
  try {
    for (let page = 0; page < limits.tradeMaxPages; page++) {
      if (page > 0 && limits.timeBudgetMs && Date.now() - startedAt > limits.timeBudgetMs) { timedOut = true; break; }
      let qs = `from=${fromSec}&to=${toSec}&per_page=${limits.tradePageSize}&include_anomalous=false`;
      if (cursor) qs += `&cursor=${encodeURIComponent(cursor)}`;
      const res = await cg(`/onchain/networks/solana/tokens/${encodeURIComponent(mint)}/trades/range?${qs}`);
      pages++;
      for (const r of Array.isArray(res.data) ? res.data : []) {
        rawCount++;
        const tr = normalizeTrade(r, mint);
        if (!tr) continue;
        if (byId.has(tr.id)) { duplicates++; continue; }
        const t = Date.parse(tr.timestamp);
        if (t < range.from || t > range.to) { outside++; continue; }
        if (tr.is_anomalous) { flagged++; continue; }
        byId.set(tr.id, tr);
      }
      cursor = res.meta?.next_cursor || null;
      if (!cursor) break;
      if (page === limits.tradeMaxPages - 1) hitCap = true;
    }
  } catch (e) {
    error = errInfo(e);
  }
  const trades = [...byId.values()].sort(compareEvents);
  const status = error ? (trades.length ? "partial_error" : "error")
    : timedOut ? "partial_time"
    : hitCap ? "partial_cap" : trades.length ? "complete" : "empty";
  const meta = {
    requested_period: { from: iso(range.from), to: iso(range.to) },
    status,
    is_partial: status === "partial_cap" || status === "partial_error" || status === "partial_time",
    partial_reasons: status === "partial_cap" ? [`retrieval cap of ${limits.tradeMaxPages * limits.tradePageSize} records reached`]
      : status === "partial_error" ? ["API error during pagination"]
      : status === "partial_time" ? [`time budget of ${limits.timeBudgetMs} ms reached`] : [],
    cap: limits.tradeMaxPages * limits.tradePageSize,
    pages, page_size: limits.tradePageSize,
    raw_records_received: rawCount,
    in_period_count: trades.length,
    outside_period_excluded: outside,
    duplicates_removed: duplicates,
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
    ordering: "newest first (verified against live responses)",
    error
  };
  meta.coverage_text = describeTradeCoverage(meta);
  return { trades, meta };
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
  for (let t = start; t <= win.to; t += step) {
    series.push({ t: iso(t), buys: 0, sells: 0, buy_usd: 0, sell_usd: 0, buy_valued: 0, sell_valued: 0, sellers: new Set() });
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
      const overlap = removes.some(e => { const t = Date.parse(e.timestamp); return t >= t0 && t <= t1; });
      if (tm.is_partial && !overlap) {
        f.push({ code: "LP_AND_TRADE_WINDOWS_DISJOINT", kind: "unknown", scope: "retrieved_records",
          text: `Liquidity removals and sell records were both retrieved, but the retrieved trades cover only ${fmtDuration(tm.observed.duration_ms)} (${tm.observed.earliest} to ${tm.observed.latest}) and no removal falls inside it. Their relationship in time cannot be assessed from this data.` });
      } else {
        f.push({ code: "MIXED_ACTIVITY_OBSERVED", kind: "observation", scope,
          text: `Mixed liquidity and selling activity observed: removals and sells both appear in the retrieved data${tm.is_partial ? " (within the observed trade interval)" : ""}. Proximity in time is not evidence of causation or coordination.` });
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
  L.push("Trade history requests are limited to a 30-day range and Understory retrieves at most " + (LIMITS.tradeMaxPages * LIMITS.tradePageSize).toLocaleString() + " trade records per investigation.");
  L.push(`Trade coverage: ${tm.coverage_text}`);
  if (tm.is_partial) L.push("All trade statistics, charts and trade-derived findings describe only the retrieved records. Narrowing the period may improve coverage but does not guarantee complete retrieval.");
  if (tm.error) L.push(`Trade retrieval error: ${tm.error.message}`);
  if (tm.outside_period_excluded) L.push(`${tm.outside_period_excluded} trade record(s) outside the requested period were excluded.`);
  if (tm.duplicates_removed) L.push(`${tm.duplicates_removed} duplicate trade record(s) were removed.`);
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
  L.push("Figures are provider-reported (CoinGecko API / GeckoTerminal on-chain data) and have not been independently verified on-chain.");
  L.push("A sender address (tx_from_address) is the transaction signer reported by the provider; it is not proof of beneficial ownership, and similar activity from several addresses is not proof of coordination.");
  L.push("The combined USD value of a liquidity event covers both pool assets, not only the investigated token.");
  return L;
}

/* ----------------------------------------------------------------- orchestration */

export async function runInvestigation({ cg, snapshot, range, limits = LIMITS, now = Date.now() }) {
  const [liquidity, tradeRes] = await Promise.all([
    fetchLiquidity(cg, snapshot, range, limits),
    fetchTrades(cg, snapshot.mint, range, limits)
  ]);
  const poolError = snapshot.data_gaps?.pools || null;
  if (poolError && !snapshot.pools.length) {
    liquidity.summary.text = `Pool discovery failed (${poolError.message}), so no pool could be checked for liquidity events. This is not evidence that the token has no pools. ` + liquidity.summary.text;
  }
  const stats = tradeRes.meta.status === "error" ? null : computeStats(tradeRes.trades, tradeRes.meta);
  const inv = {
    kind: "investigation",
    mint: snapshot.mint,
    network: "solana",
    generated_at: iso(now),
    period: { from: iso(range.from), to: iso(range.to), max_trade_range_days: 30 },
    token: snapshot.token,
    price: snapshot.price,
    pools: snapshot.pools,
    pool_discovery: { pages_fetched: limits.poolPagesFetched, returned: snapshot.pools.length, may_be_incomplete: true, error: poolError },
    data_gaps: snapshot.data_gaps,
    liquidity: { events: liquidity.events, coverage: liquidity.coverage, summary: liquidity.summary,
      limits: { max_pools_queried: limits.lpMaxPools, max_events_per_pool: limits.lpMaxPages * limits.lpPageSize } },
    trades: tradeRes.trades,
    trades_meta: tradeRes.meta,
    stats,
    attribution: ["On-chain data provided by GeckoTerminal (https://www.geckoterminal.com)", "Powered by CoinGecko API (https://www.coingecko.com/en/api/)"],
    sources: ["CoinGecko API /onchain/networks/solana/tokens/{mint}/info, /pools, /trades/range", "CoinGecko API /onchain/networks/solana/pools/{pool}/liquidity_events"]
  };
  inv.findings = buildFindings(inv);
  inv.limitations = buildLimitations(inv);
  inv.timeline_size = mergeTimeline(inv.liquidity.events, inv.trades).length;
  return inv;
}

/** Compact, honest evidence packet for the AI explainer (no raw 3,000-record dump). */
export function buildAiContext(inv) {
  return {
    kind: "investigation",
    instructions_for_reader: "Use ONLY this packet. Respect trades_meta.coverage_text and liquidity.summary.text in every answer.",
    mint: inv.mint, network: inv.network, generated_at: inv.generated_at,
    token: { name: inv.token?.name ?? null, symbol: inv.token?.symbol ?? null },
    requested_period: inv.period,
    trade_retrieval: {
      status: inv.trades_meta.status, is_partial: inv.trades_meta.is_partial,
      coverage_text: inv.trades_meta.coverage_text, observed: inv.trades_meta.observed,
      records_retrieved: inv.trades_meta.in_period_count, cap: inv.trades_meta.cap,
      error: inv.trades_meta.error, anomalous: inv.trades_meta.anomalous
    },
    trade_statistics_of_retrieved_records_only: inv.stats && {
      buy_count: inv.stats.buy_count, sell_count: inv.stats.sell_count,
      buy_volume: inv.stats.buy_volume, sell_volume: inv.stats.sell_volume,
      distinct_buyers: inv.stats.distinct_buyers, distinct_sellers: inv.stats.distinct_sellers,
      seller_concentration: { ...inv.stats.seller_concentration, top_sellers: inv.stats.seller_concentration.top_sellers.slice(0, 5) },
      size_distribution: inv.stats.size_distribution, size_distribution_unvalued: inv.stats.size_distribution_unvalued
    },
    liquidity_coverage_summary: inv.liquidity.summary.text,
    liquidity_pools: inv.liquidity.coverage.map(c => ({
      pool: c.pool_address, dex: c.dex, status: c.status, dex_supported: c.dex_supported, pool_supported: c.pool_supported,
      events_in_period: c.events_in_period, truncated: c.truncated, covered_from: c.covered_from,
      investigated_role: c.investigated_role, error: c.error?.message ?? null
    })),
    liquidity_events_most_recent_50: inv.liquidity.events.slice(0, 50).map(e => ({
      time: e.timestamp, kind: e.category, pool: e.pool_address, investigated_role: e.investigated_role,
      investigated_token_amount: e.investigated_amount, other_asset: e.other_symbol || e.other_token_address, other_amount: e.other_amount,
      combined_usd_value_of_both_assets: e.usd_value
    })),
    liquidity_events_total: inv.liquidity.events.length,
    findings: inv.findings, limitations: inv.limitations
  };
}
