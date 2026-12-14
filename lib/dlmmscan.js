// Meteora DLMM liquidity-event discovery with Helius Parsed Events.
//
//   1. Pool identity: one getMultipleAccounts call confirms that each candidate pool ACCOUNT is owned by the DLMM program.
//      A CoinGecko dex id alone is never trusted (it also covers other Meteora products).
//   2. Discovery: POST /v1/parsed-events/scan filters server-side on the DLMM program and its liquidity instructions and
//      returns the decoded transactions with token balances. Pages are followed with the paginationToken, newest first,
//      until the requested period is passed, the history ends, or a budget (calls, credits, time) is reached.
//   3. Every transaction is classified and verified by lib/dlmm.js. Only verified ADD and REMOVE become events.
//
// Coverage is stated honestly. The scan has no time filter, so `covered_from` is the oldest point the scan has actually
// passed (scan.scannedThrough.blockTime), and a pool that stops early is marked partial.
import { BudgetStop } from "./retrieval.js";
import { DLMM_LIQUIDITY_INSTRUCTIONS, DLMM_PROGRAM_ID, DLMM_SOURCE_LABEL, analyseDlmmTransaction, normalizeDlmmEvent, summariseNonEvent } from "./dlmm.js";

export const DLMM_SCAN_DEFAULTS = Object.freeze({
  dlmmMaxPools: 6,           // pools queried through Helius per investigation (highest reported liquidity first)
  dlmmPageSize: 100,         // matches per scan call (documented maximum 100)
  dlmmMaxPages: 4,           // scan calls per pool
  dlmmScanBudget: 10000,     // transactions one scan call may examine (documented maximum 10,000; costs 10 + 1 credit per 1,000)
  dlmmConcurrency: 3,
  dlmmMaxNonEvents: 200      // classified transactions that are NOT liquidity events, kept as compact evidence
});

const iso = ms => new Date(ms).toISOString();

/** getMultipleAccounts without account data: only the owner is needed. Returns Map(address -> owner | null). */
async function fetchOwners(session, addresses, deadline) {
  const res = await session.call("rpc", "/", {
    jsonrpc: "2.0", id: 1, method: "getMultipleAccounts",
    params: [addresses, { encoding: "base64", dataSlice: { offset: 0, length: 0 }, commitment: "confirmed" }]
  }, { deadline });
  const values = res?.result?.value;
  if (!Array.isArray(values) || values.length !== addresses.length) throw Object.assign(new Error("Helius returned an unexpected account list."), { httpStatus: 502 });
  return new Map(addresses.map((a, i) => [a, values[i]?.owner ?? null]));
}

const stopMessage = reason => ({
  cancelled: "Cancelled at the investigation time limit; this pool's Meteora DLMM events are incomplete.",
  call_budget: "The Helius call budget of this investigation was reached.",
  credit_budget: "The Helius credit budget of this investigation was reached.",
  helius_daily_cap: "The daily Helius credit cap of this server was reached.",
  time_budget: "The investigation time budget was reached."
}[reason] || "Helius retrieval was stopped by a budget.");

/**
 * Query every pool in `covs` (coverage records already selected for Helius). Mutates the coverage records and returns
 * { events, nonEvents, nonEventsTruncated }. Never throws for provider problems: they are reported per pool.
 */
export async function queryDlmmPools({ session, covs, range, mint, symbolFor, limits = {}, deadline = null }) {
  const L = { ...DLMM_SCAN_DEFAULTS, ...Object.fromEntries(Object.entries(limits).filter(([k, v]) => k.startsWith("dlmm") && v !== undefined)) };
  const events = [], nonEvents = [];
  let nonEventsTruncated = 0;
  if (!covs.length) return { events, nonEvents, nonEventsTruncated };

  const failAll = (cov, e) => {
    const stop = e instanceof BudgetStop;
    cov.error = { message: stop ? stopMessage(e.reason) : (e?.message || "Unknown error"), http_status: e?.httpStatus ?? null };
    if (stop) { cov.status = "not_queried_limit"; cov.events_in_period = null; } else { cov.status = "query_failed"; cov.events_in_period = null; }
  };

  // ---- 1. pool identity
  let owners;
  try {
    owners = await fetchOwners(session, covs.map(c => c.pool_address), deadline);
  } catch (e) {
    for (const c of covs) failAll(c, e);
    return { events, nonEvents, nonEventsTruncated };
  }
  const verified = [];
  for (const cov of covs) {
    const owner = owners.get(cov.pool_address);
    cov.dlmm = { verified_pool_owner: owner, program_id: DLMM_PROGRAM_ID };
    if (owner === DLMM_PROGRAM_ID) { cov.dex_verified = "meteora_dlmm"; verified.push(cov); continue; }
    cov.dex_supported = false;
    cov.status = "unsupported_dex";
    cov.error = null;
    cov.note = owner ? `The pool account is owned by ${owner}, not by the Meteora DLMM program.` : "The pool account was not found on-chain.";
  }

  // ---- 2 + 3. paginated discovery and classification, a few pools at a time
  let next = 0;
  const worker = async () => {
    while (next < verified.length) await queryPool(verified[next++]);
  };

  async function queryPool(cov) {
    const seen = new Set();
    const classes = {};
    let token = null, count = 0, finished = false, stop = null, failure = null, matched = 0, scanned = 0, charged = 0;
    let scannedThroughMs = null, prevToken = null, unverified = 0;
    cov.queried = false; cov.pages_fetched = 0;
    for (let page = 0; page < L.dlmmMaxPages; page++) {
      let res;
      try {
        res = await session.call("scan", "/v1/parsed-events/scan", {
          address: cov.pool_address,
          match: { programs: [{ programId: DLMM_PROGRAM_ID, instructions: [...DLMM_LIQUIDITY_INSTRUCTIONS], scope: "address" }] },
          returnShape: "transactions", limit: L.dlmmPageSize, budget: { maxScannedTransactions: L.dlmmScanBudget },
          sortOrder: "desc", rawTransaction: "jsonParsed", ...(token ? { paginationToken: token } : {})
        }, { deadline });
      } catch (e) {
        if (e instanceof BudgetStop) stop = e.reason; else failure = e;
        break;
      }
      cov.pool_supported = true; cov.queried = true; cov.pages_fetched++;
      const rows = Array.isArray(res?.data) ? res.data : [];
      const meta = res?.scan || {};
      scanned += Number(meta.scannedTransactions) || 0;
      charged += Number(meta.creditsCharged) || 0;
      for (const row of rows) {
        const sig = row?.signature;
        if (!sig || seen.has(sig)) { if (sig) cov.duplicates_removed++; continue; }
        seen.add(sig); matched++;
        const a = analyseDlmmTransaction(row, cov.pool_address);
        classes[a.class] = (classes[a.class] || 0) + 1;
        const t = a.timestamp ? Date.parse(a.timestamp) : NaN;
        if (Number.isFinite(t) && (!cov.oldest_retrieved || t < Date.parse(cov.oldest_retrieved))) cov.oldest_retrieved = iso(t);
        if (!Number.isFinite(t) || t < range.from || t > range.to) { cov.outside_period_excluded++; continue; }
        const ev = normalizeDlmmEvent(a, cov, mint, symbolFor);
        if (ev) { count++; events.push(ev); continue; }
        if (a.class === "UNVERIFIED") unverified++;
        if (nonEvents.length < L.dlmmMaxNonEvents) nonEvents.push(summariseNonEvent(a)); else nonEventsTruncated++;
      }
      const through = Number(meta.scannedThrough?.blockTime);
      if (Number.isFinite(through)) scannedThroughMs = through * 1000;
      token = res?.paginationToken || null;
      if (!token) { finished = true; break; }                                          // the whole history has been scanned
      if (scannedThroughMs !== null && scannedThroughMs <= range.from) { finished = true; break; }   // the period has been passed
      if (token === prevToken) { stop = "cursor_no_progress"; break; }
      prevToken = token;
    }
    cov.events_in_period = count;
    cov.dlmm = {
      ...cov.dlmm, source: DLMM_SOURCE_LABEL, matched_transactions: matched, scanned_transactions: scanned, credits_charged: charged,
      classification: classes, unverified_transactions: unverified, scanned_through: scannedThroughMs !== null ? iso(scannedThroughMs) : null,
      stop_reason: finished ? "complete" : stop || (failure ? "error" : "page_limit")
    };
    if (!cov.queried && (stop || failure)) {                                           // nothing was retrieved
      if (failure) { cov.error = { message: failure.message || "Unknown error", http_status: failure.httpStatus ?? null }; cov.status = "query_failed"; cov.events_in_period = null; }
      else { failAll(cov, new BudgetStop(stop)); }
      return;
    }
    if (finished) {
      cov.covered_from = iso(range.from);
      cov.status = count > 0 ? "queried_complete" : "queried_empty";
      return;
    }
    cov.truncated = true;
    cov.status = "queried_partial";
    cov.covered_from = scannedThroughMs !== null ? iso(Math.max(range.from, scannedThroughMs)) : (cov.oldest_retrieved && Date.parse(cov.oldest_retrieved) > range.from ? cov.oldest_retrieved : iso(range.from));
    cov.error = failure ? { message: failure.message || "Unknown error", http_status: failure.httpStatus ?? null }
      : stop && stop !== "cursor_no_progress" ? { message: stopMessage(stop), http_status: null }
      : stop ? { message: "Helius pagination made no progress.", http_status: null }
      : { message: `Stopped after ${L.dlmmMaxPages} scan pages (page limit); older transactions in the period were not scanned.`, http_status: null };
  }

  await Promise.all(Array.from({ length: Math.min(L.dlmmConcurrency, verified.length) }, worker));
  return { events, nonEvents, nonEventsTruncated };
}
