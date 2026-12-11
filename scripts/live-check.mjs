// Controlled live integration check: compares Understory's mapped output with the raw CoinGecko response.
// Usage: node --env-file=.env scripts/live-check.mjs [mint] [hours]
// Needs the server running on http://localhost:3000. Never prints credentials.
const mint = process.argv[2] || "So11111111111111111111111111111111111111112";
const hours = Number(process.argv[3] || 6);
const KEY = process.env.COINGECKO_API_KEY;
if (!KEY) { console.error("COINGECKO_API_KEY missing"); process.exit(2); }
const raw = async p => { const r = await fetch("https://pro-api.coingecko.com/api/v3" + p, { headers: { "x-cg-pro-api-key": KEY } }); if (!r.ok) throw new Error(p.split("?")[0] + " -> HTTP " + r.status); return r.json(); };
let fails = 0;
const check = (name, ok, extra = "") => { console.log((ok ? "PASS " : "FAIL ") + name + (extra ? "  " + extra : "")); if (!ok) fails++; };

const to = new Date(), from = new Date(to - hours * 3600e3);
const q = new URLSearchParams({ address: mint, from: from.toISOString().slice(0, 16) + ":00Z", to: to.toISOString().slice(0, 16) + ":00Z" });
const t0 = Date.now();
const inv = await (await fetch("http://localhost:3000/api/investigate?" + q)).json();
console.log(`investigate took ${((Date.now() - t0) / 1000).toFixed(1)}s`);
check("response is an investigation", inv.kind === "investigation" && inv.mint === mint);
check("requested period recorded", !!inv.period?.from && inv.trades_meta.requested_period.from === inv.period.from);
console.log("trade coverage:", inv.trades_meta.coverage_text);
console.log("LP coverage:", inv.liquidity.summary.text);

// trades: raw vs mapped (first page, same boundaries in UNIX seconds)
const fromS = Math.floor(Date.parse(inv.period.from) / 1000), toS = Math.floor(Date.parse(inv.period.to) / 1000);
const rawTrades = await raw(`/onchain/networks/solana/tokens/${mint}/trades/range?from=${fromS}&to=${toS}&per_page=300&include_anomalous=false`);
const mapped = new Map(inv.trades.map(t => [t.id, t]));
let compared = 0, mismatches = 0;
for (const r of rawTrades.data.slice(0, 300)) {
  const m = mapped.get(r.id); if (!m) continue; compared++;
  const a = r.attributes;
  const expKind = a.from_token_address === mint ? "sell" : a.to_token_address === mint ? "buy" : null;
  if (m.tx_hash !== a.tx_hash || m.wallet !== a.tx_from_address || m.pool_address !== a.pool_address || m.kind !== expKind
    || m.usd_value !== (a.volume_in_usd == null ? null : Number(a.volume_in_usd)) || Date.parse(m.timestamp) !== Date.parse(a.block_timestamp)) mismatches++;
}
check("trade fields match raw API", compared > 0 && mismatches === 0, `${compared} compared, ${mismatches} mismatches`);
check("no trade outside requested period", inv.trades.every(t => Date.parse(t.timestamp) >= Date.parse(inv.period.from) && Date.parse(t.timestamp) <= Date.parse(inv.period.to)));
check("no duplicate trade ids", new Set(inv.trades.map(t => t.id)).size === inv.trades.length);
check("observed window matches records", inv.trades.length === 0 || (inv.trades_meta.observed.earliest === inv.trades[inv.trades.length - 1].timestamp && inv.trades_meta.observed.latest === inv.trades[0].timestamp));
if (inv.trades_meta.status === "partial_cap") check("capped dataset flagged partial", inv.trades_meta.is_partial && inv.stats.is_partial);
check("stats reconcile with records", inv.stats.buy_count + inv.stats.sell_count + inv.stats.unclassified_count === inv.trades.length);

// liquidity: raw vs mapped for each queried pool
for (const c of inv.liquidity.coverage.filter(c => c.queried)) {
  const rawLp = await raw(`/onchain/networks/solana/pools/${c.pool_address}/liquidity_events?per_page=50`);
  const ours = new Map(inv.liquidity.events.map(e => [e.id, e]));
  let n = 0, bad = 0;
  for (const r of rawLp.data) {
    const m = ours.get(r.id); if (!m) continue; n++; const a = r.attributes;
    const role = a.base_token_address === mint ? "base" : a.quote_token_address === mint ? "quote" : "neither";
    const invAmt = Number(role === "base" ? a.base_token_amount : a.quote_token_amount);
    if (m.tx_hash !== a.tx_hash || m.wallet !== a.tx_from_address || m.investigated_role !== role || m.investigated_amount !== invAmt
      || m.usd_value !== (a.volume_in_usd == null ? null : Number(a.volume_in_usd)) || m.category !== (a.kind === "remove" ? "LP_REMOVE" : "LP_ADD")) bad++;
  }
  check(`LP fields match raw API for pool ${c.pool_address.slice(0, 6)}… (${c.status}, ${c.dex})`, bad === 0, `${n} compared, ${bad} mismatches`);
}
check("mapped LP events are all inside the period", inv.liquidity.events.every(e => Date.parse(e.timestamp) >= Date.parse(inv.period.from) && Date.parse(e.timestamp) <= Date.parse(inv.period.to)));
console.log(fails ? `\n${fails} check(s) FAILED` : "\nAll live checks passed");
process.exit(fails ? 1 : 0);
