// Controlled live integration check: compares Understory's mapped output with the raw CoinGecko response
// and reports exactly how many API calls the investigation used.
// Usage: node --env-file=.env scripts/live-check.mjs [mint] [hours]
//        node --env-file=.env scripts/live-check.mjs <mint> --from=2026-12-09T02:00 --to=2026-12-09T05:00
// Needs the server running on http://localhost:3000. For a conservative run start the server with e.g.
//   INVESTIGATE_MAX_CALLS=30 (process environment only; .env is never modified).
// Never prints credentials.
const args = process.argv.slice(2);
const flag = n => args.find(a => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const positional = args.filter(a => !a.startsWith("--"));
const mint = positional[0] || "So11111111111111111111111111111111111111112";
const hours = Number(positional[1] || 6);
const KEY = process.env.COINGECKO_API_KEY;
if (!KEY) { console.error("COINGECKO_API_KEY missing"); process.exit(2); }
let checkCalls = 0;
const raw = async p => { checkCalls++; const r = await fetch("https://pro-api.coingecko.com/api/v3" + p, { headers: { "x-cg-pro-api-key": KEY } }); if (!r.ok) throw new Error(p.split("?")[0] + " -> HTTP " + r.status); return r.json(); };
const credits = async () => (await raw("/key")).current_total_monthly_calls;
let fails = 0;
const check = (name, ok, extra = "") => { console.log((ok ? "PASS " : "FAIL ") + name + (extra ? "  " + extra : "")); if (!ok) fails++; };

const iso = ms => new Date(ms).toISOString().slice(0, 16) + ":00Z";
const to = flag("to") ? new Date(flag("to") + (flag("to").endsWith("Z") ? "" : ":00Z").replace("::", ":")) : new Date();
const from = flag("from") ? new Date(flag("from") + (flag("from").endsWith("Z") ? "" : ":00Z").replace("::", ":")) : new Date(to - hours * 3600e3);
const q = new URLSearchParams({ address: mint, from: iso(from), to: iso(to) });

const creditsBefore = await credits();
const t0 = Date.now();
const res = await fetch("http://localhost:3000/api/investigate?" + q);
const wireBytes = Number(res.headers.get("content-length") || 0);
const text = await res.text();
const seconds = (Date.now() - t0) / 1000;
if (!res.ok) { console.error("investigate failed:", res.status, text.slice(0, 300)); process.exit(1); }
const inv = JSON.parse(text);
const creditsAfter = await credits();
const m = inv.trades_meta, r = m.retrieval, p = inv.payload;
console.log(`investigate took ${seconds.toFixed(1)}s; response ${(text.length / 1024).toFixed(0)} KB raw, ${(wireBytes / 1024).toFixed(0)} KB on the wire (${res.headers.get("content-encoding") || "uncompressed"})`);
check("response is an investigation", inv.kind === "investigation" && inv.mint === mint);
check("requested period recorded", !!inv.period?.from && m.requested_period.from === inv.period.from);
console.log("trade coverage:", m.coverage_text);
console.log("LP coverage:", inv.liquidity.summary.text);
console.log(`retrieval: ${r.calls} engine calls (${r.ok_calls} ok, ${r.retries} retried, ${r.rate_limited} rate-limited), ${r.elapsed_ms} ms, slices ${JSON.stringify(r.slices)}, stopped: ${r.stop_reason}`);
console.log(`records: ${p.records_analysed} analysed, ${p.records_returned} returned (bounded: ${p.bounded}); observed ${m.observed.earliest} -> ${m.observed.latest}; coverage ${(m.coverage.fraction * 100).toFixed(2)}% (${m.coverage.gap_count} gaps), fully covered: ${m.coverage.fully_covered}`);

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

// ---- trades: raw vs mapped (first page, same boundaries in UNIX seconds)
const fromS = Math.floor(Date.parse(inv.period.from) / 1000), toS = Math.floor(Date.parse(inv.period.to) / 1000);
const rawTrades = await raw(`/onchain/networks/solana/tokens/${mint}/trades/range?from=${fromS}&to=${toS}&per_page=300&include_anomalous=false`);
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

// ---- liquidity: raw vs mapped for each queried pool
for (const c of inv.liquidity.coverage.filter(c => c.queried)) {
  const rawLp = await raw(`/onchain/networks/solana/pools/${c.pool_address}/liquidity_events?per_page=50`);
  const ours = new Map(inv.liquidity.events.map(e => [e.id, e]));
  let n = 0, bad = 0;
  for (const row of rawLp.data) {
    const e = ours.get(row.id); if (!e) continue; n++; const a = row.attributes;
    const role = a.base_token_address === mint ? "base" : a.quote_token_address === mint ? "quote" : "neither";
    const invAmt = Number(role === "base" ? a.base_token_amount : a.quote_token_amount);
    if (e.tx_hash !== a.tx_hash || e.wallet !== a.tx_from_address || e.investigated_role !== role || e.investigated_amount !== invAmt
      || e.usd_value !== (a.volume_in_usd == null ? null : Number(a.volume_in_usd)) || e.category !== (a.kind === "remove" ? "LP_REMOVE" : "LP_ADD")) bad++;
  }
  check(`LP fields match raw API for pool ${c.pool_address.slice(0, 6)}… (${c.status}, ${c.dex})`, bad === 0, `${n} compared, ${bad} mismatches`);
}
check("mapped LP events are all inside the period", inv.liquidity.events.every(e => Date.parse(e.timestamp) >= Date.parse(inv.period.from) && Date.parse(e.timestamp) <= Date.parse(inv.period.to)));

const lpPages = inv.liquidity.coverage.reduce((n, c) => n + (c.pages_fetched || 0), 0);
console.log(`\nAPI calls: engine trades ${r.calls} + token/pool/price 3 + liquidity ${lpPages} = ${r.calls + 3 + lpPages} by the server; this script added ${checkCalls} (${checkCalls - 2} comparison + 2 credit-balance reads).`);
console.log(`Credit counter before/after: ${creditsBefore} -> ${creditsAfter} (delta ${creditsAfter - creditsBefore}, includes this script's calls made in between; the counter can lag by one).`);
console.log(fails ? `\n${fails} check(s) FAILED` : "\nAll live checks passed");
process.exit(fails ? 1 : 0);
