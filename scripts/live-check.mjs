// Controlled live integration check: compares Understory's mapped output with the raw CoinGecko response
// and accounts for EVERY CoinGecko call involved.
// Usage: node --env-file=.env scripts/live-check.mjs [mint] [hours] [--max-total-calls=N] [--server-budget=N]
//        node --env-file=.env scripts/live-check.mjs <mint> --from=2026-12-09T02:00 --to=2026-12-09T03:00 --max-total-calls=36 --server-budget=25
// Needs the server running on http://localhost:3000. Start it with the server-side budget you want to test, e.g.
//   INVESTIGATE_MAX_CALLS=25 (process environment only; .env is never modified).
//
// Call accounting. Two separate sets of CoinGecko requests exist and both are counted and printed:
//   1. the investigation itself, made by the server and reported by it as `provider_calls` (snapshot, trades, liquidity, retries);
//   2. this script's own direct requests: the /key credit reads, one trades comparison page, and one liquidity-events page per
//      queried pool. They bypass the server's gate and budget, so the script tracks them itself.
// --max-total-calls=N  overall ceiling for (1) + (2) together (default 40). The script never starts a direct request that would
//                      take the combined total over it, and fails clearly if the total is over it.
// --server-budget=N    the INVESTIGATE_MAX_CALLS value the server was started with; checked against what the server reports.
// Credit-balance changes are shown only as secondary corroboration, never as proof of a call count.
// Never prints credentials.
const args = process.argv.slice(2);
const flag = n => args.find(a => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const positional = args.filter(a => !a.startsWith("--"));
const mint = positional[0] || "So11111111111111111111111111111111111111112";
const hours = Number(positional[1] || 6);
const KEY = process.env.COINGECKO_API_KEY;
if (!KEY) { console.error("COINGECKO_API_KEY missing"); process.exit(2); }

const intFlag = (name, fallback) => {
  const v = flag(name);
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) { console.error(`--${name} must be a positive whole number, got "${v}"`); process.exit(2); }
  return n;
};
const MAX_TOTAL = intFlag("max-total-calls", 40);
const MAX_TOTAL_SOURCE = flag("max-total-calls") === undefined ? "default" : "configured";
const EXPECTED_SERVER_BUDGET = intFlag("server-budget", null);

// Test hooks. Overrides are accepted only for local addresses, so the API key can never be sent to another host.
const localOnly = (name, value, fallback) => {
  if (!value) return fallback;
  let u;
  try { u = new URL(value); } catch { console.error(`${name} is not a valid URL`); process.exit(2); }
  if (!["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) { console.error(`${name} must point to a local address`); process.exit(2); }
  return value.replace(/\/$/, "");
};
const SERVER = localOnly("LIVE_CHECK_SERVER_URL", process.env.LIVE_CHECK_SERVER_URL, "http://localhost:3000");
const CG_BASE = localOnly("LIVE_CHECK_COINGECKO_BASE", process.env.LIVE_CHECK_COINGECKO_BASE, "https://pro-api.coingecko.com/api/v3");

// This script's own direct CoinGecko requests: 2 /key reads + 1 trades comparison + 1 per queried liquidity pool.
const MIN_DIRECT_CALLS = 3;
if (EXPECTED_SERVER_BUDGET !== null && EXPECTED_SERVER_BUDGET + MIN_DIRECT_CALLS > MAX_TOTAL) {
  console.error(`Refusing to start: --max-total-calls=${MAX_TOTAL} cannot cover the server budget (${EXPECTED_SERVER_BUDGET}) plus the script's minimum ${MIN_DIRECT_CALLS} direct calls. No request was made.`);
  process.exit(2);
}

const direct = { total: 0, byLabel: {}, log: [], skipped: [] };
let serverTotal = null;                                   // provider_calls.total once the investigation has answered
const assumedServerCalls = () => serverTotal ?? EXPECTED_SERVER_BUDGET ?? 0;
class CeilingError extends Error {}
/** One direct CoinGecko request. It is counted BEFORE it is sent, whatever its outcome, and refused if it would break the ceiling. */
const raw = async (label, p) => {
  const shown = `${label}: ${p.split("?")[0]}`;
  if (assumedServerCalls() + direct.total + 1 > MAX_TOTAL) {
    direct.skipped.push(shown);
    throw new CeilingError(`not sent, it would exceed the overall ceiling of ${MAX_TOTAL} calls`);
  }
  direct.total++;
  direct.byLabel[label] = (direct.byLabel[label] || 0) + 1;
  direct.log.push(shown);
  const r = await fetch(CG_BASE + p, { headers: { "x-cg-pro-api-key": KEY } });
  if (!r.ok) throw new Error(`${p.split("?")[0]} -> HTTP ${r.status}`);
  return r.json();
};
const credits = async () => { try { return (await raw("key", "/key")).current_total_monthly_calls ?? null; } catch { return null; } };
let fails = 0;
const check = (name, ok, extra = "") => { console.log((ok ? "PASS " : "FAIL ") + name + (extra ? "  " + extra : "")); if (!ok) fails++; };

let creditsBefore = null, creditsAfter = null, pc = null;
function printAccounting() {
  const serverSide = pc && Number.isInteger(pc.total) ? pc.total : null;
  const kinds = pc?.by_kind ? Object.entries(pc.by_kind).map(([k, v]) => `${k} ${v}`).join(", ") : "unknown";
  const mine = Object.entries(direct.byLabel).map(([k, v]) => `${k} ${v}`).join(", ") || "none";
  console.log("\n=== CoinGecko call accounting ===");
  console.log(`Server investigation calls : ${serverSide ?? "unknown"}${pc ? ` (${kinds}; ${pc.retries} retried, ${pc.rate_limited} rate-limited responses; server budget ${pc.max_calls})` : ""}`);
  console.log(`Live-check direct calls    : ${direct.total} (${mine}) - outside the server budget and gate`);
  for (const line of direct.log) console.log(`    sent    ${line}`);
  for (const line of direct.skipped) console.log(`    SKIPPED ${line}  (ceiling)`);
  const combined = (serverSide ?? 0) + direct.total;
  console.log(`Combined total             : ${combined}${serverSide === null ? " (server part unknown)" : ""} of overall ceiling ${MAX_TOTAL} (${MAX_TOTAL_SOURCE})`);
}
function finish(code) {
  printAccounting();
  console.log(`\nCredit counter (SECONDARY corroboration only, NOT proof of the call counts): before ${creditsBefore ?? "n/a"}, after ${creditsAfter ?? "n/a"}`
    + (creditsBefore !== null && creditsAfter !== null ? `, delta ${creditsAfter - creditsBefore}` : "")
    + `. It is read right after the investigation, before the comparison calls. Limits: the counter can lag, may or may not count the /key reads themselves, includes any other use of this key, and is not guaranteed to be 1 credit per call. It never passes or fails this check.`);
  console.log(fails ? `\n${fails} check(s) FAILED` : "\nAll live checks passed");
  process.exit(code ?? (fails ? 1 : 0));
}

const iso = ms => new Date(ms).toISOString().slice(0, 16) + ":00Z";
const to = flag("to") ? new Date(flag("to") + (flag("to").endsWith("Z") ? "" : ":00Z").replace("::", ":")) : new Date();
const from = flag("from") ? new Date(flag("from") + (flag("from").endsWith("Z") ? "" : ":00Z").replace("::", ":")) : new Date(to - hours * 3600e3);
const q = new URLSearchParams({ address: mint, from: iso(from), to: iso(to) });

console.log(`overall ceiling for server + script calls: ${MAX_TOTAL} (${MAX_TOTAL_SOURCE})${EXPECTED_SERVER_BUDGET !== null ? `; expected server budget: ${EXPECTED_SERVER_BUDGET}` : ""}`);
creditsBefore = await credits();
const t0 = Date.now();
const res = await fetch(SERVER + "/api/investigate?" + q);
const wireBytes = Number(res.headers.get("content-length") || 0);
const text = await res.text();
const seconds = (Date.now() - t0) / 1000;
if (!res.ok) { console.error("investigate failed:", res.status, text.slice(0, 300)); fails++; finish(1); }
const inv = JSON.parse(text);
pc = inv.provider_calls ?? null;
const shapeOk = !!pc && Number.isInteger(pc.total) && Number.isInteger(pc.max_calls) && !!pc.by_kind && typeof pc.by_kind === "object"
  && Number.isInteger(pc.retries) && Number.isInteger(pc.rate_limited);
serverTotal = shapeOk ? pc.total : null;       // known before the second /key read, so that read is ceiling-checked too
creditsAfter = await credits();
const m = inv.trades_meta, r = m.retrieval, p = inv.payload;
console.log(`investigate took ${seconds.toFixed(1)}s; response ${(text.length / 1024).toFixed(0)} KB raw, ${(wireBytes / 1024).toFixed(0)} KB on the wire (${res.headers.get("content-encoding") || "uncompressed"})`);
check("response is an investigation", inv.kind === "investigation" && inv.mint === mint);
check("requested period recorded", !!inv.period?.from && m.requested_period.from === inv.period.from);
console.log("trade coverage:", m.coverage_text);
console.log("LP coverage:", inv.liquidity.summary.text);
console.log(`retrieval: ${r.calls} engine calls (${r.ok_calls} ok, ${r.retries} retried, ${r.rate_limited} rate-limited), ${r.elapsed_ms} ms, slices ${JSON.stringify(r.slices)}, stopped: ${r.stop_reason}`);
console.log(`records: ${p.records_analysed} analysed, ${p.records_returned} returned (bounded: ${p.bounded}); observed ${m.observed.earliest} -> ${m.observed.latest}; coverage ${(m.coverage.fraction * 100).toFixed(2)}% (${m.coverage.gap_count} gaps), fully covered: ${m.coverage.fully_covered}`);

// ---- provider_calls: the server's own report of what the investigation sent
console.log("\nprovider_calls (as reported by the server):\n" + JSON.stringify(pc, null, 2));
check("provider_calls is present and complete", shapeOk, shapeOk ? "" : "missing total, max_calls, by_kind, retries or rate_limited");
if (shapeOk) {
  check("server calls do not exceed the server budget", pc.total <= pc.max_calls, `${pc.total} <= ${pc.max_calls}`);
  if (EXPECTED_SERVER_BUDGET !== null) {
    check("server is running with the expected budget", pc.max_calls === EXPECTED_SERVER_BUDGET, `reported ${pc.max_calls}, expected ${EXPECTED_SERVER_BUDGET}`);
    check("server calls do not exceed the expected budget", pc.total <= EXPECTED_SERVER_BUDGET, `${pc.total} <= ${EXPECTED_SERVER_BUDGET}`);
  }
  const kindSum = Object.values(pc.by_kind).reduce((s, n) => s + n, 0);
  check("by_kind counts sum to the total", kindSum === pc.total, `${kindSum} vs ${pc.total}`);
  check("trade engine calls agree with by_kind.trades", (pc.by_kind.trades ?? 0) === r.calls, `engine ${r.calls} vs by_kind ${pc.by_kind.trades ?? 0}`);
}

// ---- accounting and honesty of the coverage claims
check("analysed count reconciles", p.records_analysed === m.in_period_count && p.records_analysed === inv.stats.trade_count);
check("returned count reconciles", p.records_returned === inv.trades.length && inv.trades.length <= p.records_analysed);
check("stats cover every analysed record", inv.stats.buy_count + inv.stats.sell_count + inv.stats.unclassified_count === p.records_analysed);
check("status and coverage agree", m.status === "complete" || m.status === "empty" ? m.coverage.fully_covered === true && !m.is_partial : m.is_partial === true && m.coverage.fully_covered === false);
check("partial datasets are flagged in the statistics", !m.is_partial || inv.stats.is_partial === true);
check("no trade outside requested period", inv.trades.every(t => Date.parse(t.timestamp) >= Date.parse(inv.period.from) && Date.parse(t.timestamp) <= Date.parse(inv.period.to)));
check("no duplicate trade ids", new Set(inv.trades.map(t => t.id)).size === inv.trades.length);
check("returned records lie inside the observed window", inv.trades.length === 0 || inv.trades.every(t => t.timestamp >= m.observed.earliest && t.timestamp <= m.observed.latest));
check("returned records are newest first", inv.trades.every((t, i) => !i || inv.trades[i - 1].timestamp >= t.timestamp));
check("engine call count is within its budget", r.calls <= r.budget.calls, `${r.calls} <= ${r.budget.calls}`);

// ---- trades: raw vs mapped (first page, same boundaries in UNIX seconds). A direct call, counted and ceiling-checked.
const fromS = Math.floor(Date.parse(inv.period.from) / 1000), toS = Math.floor(Date.parse(inv.period.to) / 1000);
try {
  const rawTrades = await raw("trades-comparison", `/onchain/networks/solana/tokens/${mint}/trades/range?from=${fromS}&to=${toS}&per_page=300&include_anomalous=false`);
  const mapped = new Map(inv.trades.map(t => [t.id, t]));
  let compared = 0, mismatches = 0;
  for (const row of rawTrades.data.slice(0, 300)) {
    const mt = mapped.get(row.id); if (!mt) continue; compared++;
    const a = row.attributes;
    const expKind = a.from_token_address === mint ? "sell" : a.to_token_address === mint ? "buy" : null;
    if (mt.tx_hash !== a.tx_hash || mt.wallet !== a.tx_from_address || mt.pool_address !== a.pool_address || mt.kind !== expKind
      || mt.usd_value !== (a.volume_in_usd == null ? null : Number(a.volume_in_usd)) || Date.parse(mt.timestamp) !== Date.parse(a.block_timestamp)) mismatches++;
  }
  check("trade fields match raw API", compared > 0 && mismatches === 0, `${compared} compared, ${mismatches} mismatches`);
} catch (e) {
  check("trade comparison request", false, e.message);
}

// ---- liquidity: raw vs mapped for each queried pool (one direct call per pool)
for (const c of inv.liquidity.coverage.filter(c => c.queried)) {
  try {
    const rawLp = await raw("lp-comparison", `/onchain/networks/solana/pools/${c.pool_address}/liquidity_events?per_page=50`);
    const ours = new Map(inv.liquidity.events.map(e => [e.id, e]));
    let n = 0, bad = 0;
    for (const row of rawLp.data) {
      const e = ours.get(row.id); if (!e) continue; n++; const a = row.attributes;
      const role = a.base_token_address === mint ? "base" : a.quote_token_address === mint ? "quote" : "neither";
      const invAmt = Number(role === "base" ? a.base_token_amount : a.quote_token_amount);
      if (e.tx_hash !== a.tx_hash || e.wallet !== a.tx_from_address || e.investigated_role !== role || e.investigated_amount !== invAmt
        || e.usd_value !== (a.volume_in_usd == null ? null : Number(a.volume_in_usd)) || e.category !== (a.kind === "remove" ? "LP_REMOVE" : "LP_ADD")) bad++;
    }
    check(`LP fields match raw API for pool ${c.pool_address.slice(0, 6)}... (${c.status}, ${c.dex})`, bad === 0, `${n} compared, ${bad} mismatches`);
  } catch (e) {
    check(`LP comparison request for pool ${c.pool_address.slice(0, 6)}...`, false, e.message);
  }
}
check("mapped LP events are all inside the period", inv.liquidity.events.every(e => Date.parse(e.timestamp) >= Date.parse(inv.period.from) && Date.parse(e.timestamp) <= Date.parse(inv.period.to)));

// ---- overall ceiling: server investigation + this script's direct calls
check("no comparison call was skipped because of the ceiling", direct.skipped.length === 0, direct.skipped.length ? `${direct.skipped.length} skipped; raise --max-total-calls or lower the server budget` : "");
if (serverTotal !== null) {
  const combined = serverTotal + direct.total;
  check("combined calls are within the overall ceiling", combined <= MAX_TOTAL, `${serverTotal} server + ${direct.total} direct = ${combined} <= ${MAX_TOTAL} (${MAX_TOTAL_SOURCE})`);
} else {
  check("combined calls are within the overall ceiling", false, "the server's provider_calls total is unknown, so the combined count cannot be verified");
}
finish();
