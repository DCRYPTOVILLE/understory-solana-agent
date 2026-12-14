// Pure helpers shared by the server (lib/investigate.js), the browser (app.js) and the tests.
// No DOM, no network, no secrets.

export const CATEGORY_RANK = { LP_REMOVE: 0, LP_ADD: 1, SWAP_SELL: 2, SWAP_BUY: 3 };

export function fmtDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "an unknown duration";
  const s = ms / 1000;
  if (s < 1) return "under 1 second";
  if (s < 120) return `${Math.round(s)} second${Math.round(s) === 1 ? "" : "s"}`;
  const m = s / 60;
  if (m < 120) return `${Math.round(m)} minutes`;
  const h = m / 60;
  if (h < 48) return `${h.toFixed(1)} hours`;
  return `${(h / 24).toFixed(1)} days`;
}

const fmtIso = iso => (iso ? String(iso).replace("T", " ").replace(/\.\d+Z$/, "Z") : "unknown");

/** Deterministic newest-first ordering. Ties: block number (desc), category rank, id. */
export function compareEvents(a, b) {
  const ta = Date.parse(a.timestamp), tb = Date.parse(b.timestamp);
  if (ta !== tb) return tb - ta;
  const ba = Number.isFinite(a.block_number) ? a.block_number : -Infinity;
  const bb = Number.isFinite(b.block_number) ? b.block_number : -Infinity;
  if (ba !== bb) return bb - ba;
  const ra = CATEGORY_RANK[a.category] ?? 99, rb = CATEGORY_RANK[b.category] ?? 99;
  if (ra !== rb) return ra - rb;
  return String(a.id).localeCompare(String(b.id));
}

/** Merge LP events and swaps into one newest-first list. Duplicate ids are dropped. */
export function mergeTimeline(lpEvents = [], trades = []) {
  const seen = new Set();
  const out = [];
  for (const e of [...lpEvents, ...trades]) {
    if (!e || seen.has(e.id)) continue;
    seen.add(e.id);
    out.push(e);
  }
  return out.sort(compareEvents);
}

/** Cursor-free "show more" slice. */
export function pageSlice(items, limit) {
  const n = Math.max(0, Math.min(limit, items.length));
  return { items: items.slice(0, n), shown: n, total: items.length, hasMore: n < items.length };
}

/**
 * Sum a numeric USD field without turning missing values into zero.
 * status: none (no records) | unavailable (records, no valuations) | partial | complete
 * A genuine 0 is a valuation.
 */
export function sumUsd(records, field = "usd_value") {
  let sum = 0, valued = 0;
  for (const r of records) {
    const v = r?.[field];
    if (typeof v === "number" && Number.isFinite(v)) { sum += v; valued++; }
  }
  const total = records.length;
  const missing = total - valued;
  const status = total === 0 ? "none" : valued === 0 ? "unavailable" : missing > 0 ? "partial" : "complete";
  return { sum: valued > 0 ? sum : null, valued, missing, total, status };
}

/** Evidence lists for the report, plus a reconciliation of totals against the underlying records. */
export function reportEvidence(inv) {
  const lp = inv?.liquidity?.events || [];
  const trades = inv?.trades || [];
  const removals = lp.filter(e => e.category === "LP_REMOVE");
  const additions = lp.filter(e => e.category === "LP_ADD");
  const timeline = mergeTimeline(lp, trades);
  return {
    removals, additions,
    other_lp: lp.length - removals.length - additions.length,
    removal_usd: sumUsd(removals), addition_usd: sumUsd(additions),
    timeline_total: timeline.length,
    reconciles: timeline.length === lp.length + trades.length
      && removals.length + additions.length <= lp.length
  };
}

export const LP_STATUS_LABEL = {
  unsupported_dex: "Unsupported DEX",
  not_queried_limit: "Not queried (application limit)",
  not_queried_pool_mismatch: "Not queried (pool does not contain the investigated mint)",
  query_failed: "Query failed",
  queried_empty: "Queried, no events in period",
  queried_complete: "Queried, events found",
  queried_partial: "Queried, retrieval incomplete"
};

/** One definition of LP coverage used by the API, pool table, liquidity page, timeline and report. */
export function summarizeLpCoverage(coverage = []) {
  const c = {};
  for (const k of Object.keys(LP_STATUS_LABEL)) c[k] = 0;
  for (const p of coverage) c[p.status] = (c[p.status] || 0) + 1;
  const total = coverage.length;
  const queried = c.queried_empty + c.queried_complete + c.queried_partial;
  const partialOrGap = c.queried_partial + c.query_failed + c.not_queried_limit + c.unsupported_dex + c.not_queried_pool_mismatch;
  let text;
  if (!total) {
    text = "No pools were returned for this token, so no liquidity-event coverage exists.";
  } else if (!queried && c.unsupported_dex === total) {
    text = `None of the ${total} returned pool(s) is on a DEX with documented liquidity-event coverage (PumpSwap, Meteora DAMM v2). LP-event data is unavailable for all of them. This is a coverage gap, not evidence that no liquidity was withdrawn.`;
  } else {
    const parts = [];
    if (c.queried_complete) parts.push(`${c.queried_complete} queried with events`);
    if (c.queried_empty) parts.push(`${c.queried_empty} queried with no events in the period`);
    if (c.queried_partial) parts.push(`${c.queried_partial} queried but incomplete`);
    if (c.query_failed) parts.push(`${c.query_failed} query failed`);
    if (c.not_queried_limit) parts.push(`${c.not_queried_limit} not queried (application limit)`);
    if (c.not_queried_pool_mismatch) parts.push(`${c.not_queried_pool_mismatch} not queried (pool does not contain the mint)`);
    if (c.unsupported_dex) parts.push(`${c.unsupported_dex} on unsupported DEXs`);
    text = `Of ${total} returned pool(s): ${parts.join("; ")}.` +
      (partialOrGap ? " Pools that were not successfully and fully queried are not evidence of absence." : "");
  }
  const severity = !total || !queried ? "warn" : partialOrGap ? "warn" : "ok";
  return { total, counts: c, queried, text, severity, any_gap: partialOrGap > 0 };
}

/** Is the UNIX-second instant covered by any of the merged [from,to] second-intervals? */
export function isCoveredAtSec(intervals, sec) {
  return Array.isArray(intervals) && intervals.some(([a, b]) => sec >= a && sec <= b);
}

/** 'full' | 'partial' | 'none': how much of [fromMs, toMs) the covered second-intervals cover. */
export function coverageOfWindow(intervals, fromMs, toMs) {
  if (!Array.isArray(intervals)) return "full";
  const a = Math.floor(fromMs / 1000), b = Math.ceil(toMs / 1000) - 1;
  if (b < a) return "full";
  let covered = 0;
  for (const [x, y] of intervals) { const lo = Math.max(a, x), hi = Math.min(b, y); if (hi >= lo) covered += hi - lo + 1; }
  return covered >= b - a + 1 ? "full" : covered > 0 ? "partial" : "none";
}

/**
 * Coverage percentage for display. A partial dataset is never rounded up to 100%: 99.96% shows as 99.9%,
 * and "100%" appears only when the dataset is fully covered.
 */
export function formatCoveragePercent(fraction, fullyCovered) {
  if (fullyCovered === true) return "100%";
  if (!(fraction > 0)) return "0%";
  const p = Math.min(fraction, 0.9999) * 100;
  if (p < 0.1) return "<0.1%";
  return `${(Math.floor(p * 10) / 10).toFixed(1)}%`;
}

/* ------------------------------------------------------------------------------------------------------------------
 * User-facing wording (browser only). The investigation result keeps its full operational detail (API calls, retries,
 * time slices, budgets, credits) in trades_meta.retrieval, provider_calls and helius_usage for debugging and the JSON
 * export. The pages show data coverage instead: records retrieved, share of the period covered, observed span and gaps.
 * Nothing here changes what is reported as covered or partial.
 * ---------------------------------------------------------------------------------------------------------------- */

const LIMIT_PHRASES = [
  [/retrieval budget reached: \w+/g, "a retrieval limit was reached"],
  [/Not queried: the per-investigation provider-call budget was exhausted\./g, "Not queried: an application limit was reached."],
  [/The Helius (?:call|credit) budget of this investigation was reached\./g, "An application limit was reached."],
  [/The daily Helius credit cap of this server was reached\./g, "A daily application limit was reached."],
  [/The investigation time budget was reached\./g, "The investigation time limit was reached."],
  [/Stopped after \d+ scan pages \(page limit\);/g, "Stopped at an application limit;"],
  [/ \(page, call, credit or time limit\)/g, " (an application limit)"],
  [/Retrieval is budgeted \([^)]*\); when a budget is reached/g, "Retrieval runs within fixed per-investigation limits; when a limit is reached"],
  [/\d+ time slice\(s\) stopped because the provider's pagination made no progress \(repeated cursor or empty page with a cursor\)\./g,
    "Part of the period stopped early because the provider's pagination made no progress."],
  [/Coverage is never credited to a partly retrieved slice whose order was violated\./g, "Coverage is not claimed for the affected parts of the period."],
  [/Coverage is not claimed for the slices involved\./g, "Coverage is not claimed for the affected parts of the period."]
];

/** Coverage of the trade dataset in user terms: no API-call, slice or budget counts. */
export function userCoverageText(meta) {
  if (!meta) return "Trade coverage unknown.";
  const req = meta.requested_period;
  const reqDur = req ? fmtDuration(Date.parse(req.to) - Date.parse(req.from)) : "the requested";
  const n = (meta.in_period_count ?? 0).toLocaleString("en-US");
  const obs = meta.observed;
  const span = obs?.earliest ? `${fmtIso(obs.earliest)} to ${fmtIso(obs.latest)}` : null;
  const c = meta.coverage;
  // Never claim completeness unless the coverage record itself says fully covered.
  const status = meta.status === "complete" && c && !c.fully_covered ? "partial_error" : meta.status;
  if (status === "complete") return `${n} trade records retrieved; the full requested ${reqDur} period is covered.`;
  if (status === "empty") return `No trade records were returned for the requested ${reqDur} period.`;
  if (status === "error") {
    const msg = meta.error?.message ? userText(meta.error.message) : "";
    return `Trade retrieval failed and no records were retrieved${msg ? ` (${msg})` : ""}.`;
  }
  if (!String(status || "").startsWith("partial_")) return "Trade coverage unknown.";
  const why = status === "partial_error"
    ? (meta.stop_reason === "provider_bounds_violation" ? ", because the provider returned records outside the requested bounds" : " because of a provider error")
    : " at a retrieval limit";
  if (c) {
    const pct = formatCoveragePercent(c.fraction, c.fully_covered);
    const gaps = c.gap_count ? `${c.gap_count} uncovered gap${c.gap_count === 1 ? "" : "s"}` : "part of the period not retrieved";
    return `${n} trade records retrieved. Retrieval stopped${why} before the whole period was covered: ${pct} of the requested ${reqDur} period is covered (${fmtDuration(c.covered_seconds * 1000)}), with ${gaps}. ` +
      (span ? `Observed records span ${span}. ` : "") + "Statistics describe only the retrieved records.";
  }
  const dur = obs?.earliest ? fmtDuration(Date.parse(obs.latest) - Date.parse(obs.earliest)) : "an unknown duration";
  return `${n} trade records retrieved. Retrieval stopped${why} before the whole period was covered; the records cover ${dur}${span ? ` (${span})` : ""} of the requested ${reqDur} period. Statistics describe only these records.`;
}

// When the investigation queried Meteora DLMM pools (Helius), the server's fixed DEX list understates coverage.
const DLMM_PHRASES = [
  [/limited to PumpSwap, Meteora DAMM v2 pools on Solana/g, "limited to PumpSwap and Meteora DAMM v2 pools (CoinGecko) and Meteora DLMM pools (decoded Solana transactions via Helius) on Solana"],
  [/\(PumpSwap, Meteora DAMM v2\)/g, "(PumpSwap, Meteora DAMM v2, Meteora DLMM)"]
];

/** Did this investigation use the Meteora DLMM source? (The browser only needs to know that, never the usage figures.) */
export const usedDlmm = inv => Boolean(inv?.liquidity?.dlmm);

/**
 * Server text (findings, errors, limitations, LP summary) for display: the coverage sentence and budget phrases in user
 * terms. `opts.dlmm` adds Meteora DLMM to the supported-DEX wording when that source was used.
 */
export function userText(text, meta = null, opts = {}) {
  let s = String(text ?? "");
  if (meta?.coverage_text && s.includes(meta.coverage_text)) s = s.split(meta.coverage_text).join(userCoverageText(meta));
  for (const [re, to] of LIMIT_PHRASES) s = s.replace(re, to);
  if (opts.dlmm) for (const [re, to] of DLMM_PHRASES) s = s.replace(re, to);
  return s;
}

/** Limitations for display: the retrieval-accounting line is left out; every other disclosure is kept, in user terms. */
export function userLimitations(list = [], meta = null, opts = {}) {
  return (list || []).filter(l => !/^Retrieval used \d+ API call/.test(String(l))).map(l => userText(l, meta, opts));
}

/**
 * The investigation as a user downloads it: every record, statistic, coverage measurement, finding and disclosure, without
 * the internal request accounting (API calls, retries, slices, budgets, credits, stop reasons). The full object stays in the
 * /api/investigate response for debugging. The input is not modified.
 */
export function userInvestigation(inv) {
  if (!inv || typeof inv !== "object") return inv;
  const meta = inv.trades_meta || null;
  const opts = { dlmm: usedDlmm(inv) };
  const out = JSON.parse(JSON.stringify(inv));
  delete out.provider_calls;
  delete out.helius_usage;
  if (out.trades_meta) {
    const tm = out.trades_meta;
    tm.coverage_text = userCoverageText(meta);
    for (const k of ["retrieval", "stop_reason", "partial_reasons", "cap", "pages", "page_size", "ordering"]) delete tm[k];
    if (tm.error?.message) tm.error = { ...tm.error, message: userText(tm.error.message, null, opts) };
  }
  if (out.stats && typeof out.stats.coverage_text === "string") out.stats.coverage_text = userCoverageText(meta);
  out.findings = (inv.findings || []).map(f => ({ ...f, text: userText(f.text, meta, opts) }));
  out.limitations = userLimitations(inv.limitations, meta, opts);
  if (out.liquidity) {
    if (out.liquidity.summary?.text) out.liquidity.summary.text = userText(out.liquidity.summary.text, meta, opts);
    out.liquidity.coverage = (out.liquidity.coverage || []).map(c => {
      const r = { ...c };
      if (r.error?.message) r.error = { ...r.error, message: userText(r.error.message, meta, opts) };
      if (r.dlmm) { r.dlmm = { ...r.dlmm }; for (const k of ["credits_charged", "scanned_transactions", "stop_reason"]) delete r.dlmm[k]; }
      return r;
    });
  }
  if (out.data_gaps) {
    for (const [k, v] of Object.entries(out.data_gaps)) if (v?.message) out.data_gaps[k] = { ...v, message: userText(v.message, null, opts) };
  }
  if (out.pool_discovery?.error?.message) out.pool_discovery.error = { ...out.pool_discovery.error, message: userText(out.pool_discovery.error.message, null, opts) };
  return out;
}

/** Human-readable statement of what the trade dataset actually covers. */
export function describeTradeCoverage(meta) {
  if (!meta) return "Trade coverage unknown.";
  const req = meta.requested_period;
  const reqDur = req ? fmtDuration(Date.parse(req.to) - Date.parse(req.from)) : "the requested";
  const n = (meta.in_period_count ?? 0).toLocaleString("en-US");
  const obs = meta.observed;
  const dur = obs?.earliest ? fmtDuration(Date.parse(obs.latest) - Date.parse(obs.earliest)) : null;
  const span = obs?.earliest ? `${fmtIso(obs.earliest)} to ${fmtIso(obs.latest)}` : null;

  // Slice-based retrieval reports measured coverage instead of a single observed interval.
  if (meta.coverage) {
    const c = meta.coverage;
    const pct = formatCoveragePercent(c.fraction, c.fully_covered);
    const coveredDur = fmtDuration(c.covered_seconds * 1000);
    const gaps = c.gap_count ? `${c.gap_count} uncovered gap${c.gap_count === 1 ? "" : "s"}` : "retrieval not completed";
    const tail = `${pct} of the requested ${reqDur} period is covered (${coveredDur}), with ${gaps}. ` +
      (obs?.earliest ? `Observed records span ${span}. ` : "") + "Statistics describe only the covered parts.";
    const r = meta.retrieval || {};
    // Defensive: never print the "complete" wording unless the coverage record itself says fully covered.
    const status = meta.status === "complete" && !c.fully_covered ? "partial_error" : meta.status;
    switch (status) {
      case "complete":
        return `${n} trade records retrieved; the full requested ${reqDur} period is covered${r.calls ? ` (${r.calls} API call${r.calls === 1 ? "" : "s"})` : ""}.`;
      case "empty":
        return `No trade records were returned for the requested ${reqDur} period.`;
      case "error":
        return `Trade retrieval failed and no records were retrieved${meta.error?.message ? ` (${meta.error.message})` : ""}.`;
      case "partial_time":
        return `${n} trade records retrieved before the time budget${r.budget?.time_ms ? ` of ${Math.round(r.budget.time_ms / 1000)} s` : ""} was reached. ${tail}`;
      case "partial_error":
        return meta.stop_reason === "provider_bounds_violation"
          ? `${n} trade records retrieved, but the provider returned records outside the requested bounds, so coverage is not claimed for those parts. ${tail}`
          : `${n} trade records retrieved before an API error stopped retrieval of ${meta.retrieval?.slices?.failed || 0} time slice(s)${meta.error?.message ? ` (${meta.error.message})` : ""}. ${tail}`;
      case "partial_cap":
        return meta.stop_reason === "call_budget"
          ? `${n} trade records retrieved before the API-call budget${r.budget?.calls ? ` of ${r.budget.calls} calls` : ""} was reached. ${tail}`
          : `${n} trade records retrieved before the record cap${r.budget?.records ? ` of ${r.budget.records.toLocaleString("en-US")}` : ""} was reached. ${tail}`;
      default:
        return "Trade coverage unknown.";
    }
  }

  switch (meta.status) {
    case "complete":
      return `${n} trade records retrieved. Retrieval finished within limits for the full requested ${reqDur} period.`;
    case "partial_cap":
      return `${n} trade records retrieved (retrieval cap of ${(meta.cap ?? 0).toLocaleString("en-US")} reached), covering ${dur} (${span}) of the requested ${reqDur} period. Statistics describe only these records.`;
    case "partial_error":
      return `${n} trade records retrieved before an API error stopped retrieval, covering ${dur} (${span}) of the requested ${reqDur} period. Statistics describe only these records.`;
    case "partial_time":
      return `${n} trade records retrieved before the time budget was reached, covering ${dur} (${span}) of the requested ${reqDur} period. Statistics describe only these records.`;
    case "empty":
      return `No trade records were returned for the requested ${reqDur} period.`;
    case "error":
      return `Trade retrieval failed and no records were retrieved${meta.error?.message ? ` (${meta.error.message})` : ""}.`;
    default:
      return "Trade coverage unknown.";
  }
}
