// Test fixtures shaped like CoinGecko API responses (structure taken from the official endpoint docs:
// /trades/range and /liquidity_events). They are used ONLY by automated tests, never by the running app.

export const MINT = "TestMint1111111111111111111111111111111111";
export const WSOL = "So11111111111111111111111111111111111111112";
export const OTHER = "OtherMint11111111111111111111111111111111";

export const T0 = Date.parse("2026-12-01T00:00:00Z");
export const RANGE = { from: T0, to: T0 + 7 * 24 * 3600e3 };   // seven-day request
const iso = ms => new Date(ms).toISOString().replace(".000Z", "Z");

/** A swap in which the investigated mint is SENT (sell) or RECEIVED (buy). */
export function tradeRow({ n, at, kind = "sell", usd = "100.5", wallet, anomalous = false, pool = "PoolA", poolKind }) {
  const sell = kind === "sell";
  return {
    id: `solana_${1000 + n}_sig${n}_1_${n}`,
    type: "trade",
    attributes: {
      pool_address: pool, pool_dex: "pumpswap", block_number: 1000 + n, tx_hash: `sig${n}`,
      tx_from_address: wallet ?? `Wallet${n}`,
      from_token_amount: "250.5", to_token_amount: "1.25",
      price_from_in_currency_token: "0.005", price_to_in_currency_token: "200",
      price_from_in_usd: "0.4", price_to_in_usd: "80",
      block_timestamp: iso(at), kind: poolKind ?? (sell ? "sell" : "buy"),   // provider kind is pool-base relative
      volume_in_usd: usd,
      from_token_address: sell ? MINT : WSOL, to_token_address: sell ? WSOL : MINT,
      is_anomalous: anomalous
    }
  };
}

export function lpRow({ n, at, kind = "remove", base = MINT, quote = WSOL, baseAmt = "1000000.5", quoteAmt = "12.25", usd = "2500.75" }) {
  return {
    id: `solana_${5000 + n}_lpsig${n}_20_${n}`,
    type: "liquidity_event",
    attributes: {
      block_number: 5000 + n, tx_hash: `lpsig${n}`, tx_from_address: `LpWallet${n}`,
      block_timestamp: iso(at), kind,
      base_token_address: base, base_token_amount: baseAmt,
      quote_token_address: quote, quote_token_amount: quoteAmt,
      base_token_price_in_usd: "0.0001", quote_token_price_in_usd: "180.5",
      volume_in_usd: usd
    }
  };
}

export function pool(over = {}) {
  return {
    pool_address: "PoolA", name: "TKN / SOL", dex: "pumpswap", liquidity_usd: 50000,
    base_token_mint: MINT, quote_token_mint: WSOL, base_token_symbol: "TKN", quote_token_symbol: "SOL",
    ...over
  };
}

export function snapshot(pools = [pool()]) {
  return { mint: MINT, token: { name: "Test Token", symbol: "TKN" }, price: { price: null, price_24h_change: null }, pools, data_gaps: {} };
}

/**
 * Fake `cg(path)`. config:
 *   trades:  array of pages; each page = rows. A cursor `c{i}` is returned while more pages remain.
 *            A page may be an Error to simulate an API failure on that page.
 *   lp:      { [poolAddress]: pages | Error }  same page convention.
 */
export function fakeCg({ trades = [], lp = {}, forever = false } = {}) {
  const calls = [];
  async function cg(path) {
    calls.push(path);
    const url = new URL(path, "https://x.invalid");
    const cursor = url.searchParams.get("cursor");
    const idx = cursor ? Number(cursor.slice(1)) : 0;
    let pages;
    if (/\/trades\/range/.test(url.pathname)) pages = trades;
    else {
      const m = url.pathname.match(/pools\/([^/]+)\/liquidity_events/);
      pages = lp[decodeURIComponent(m[1])];
      if (pages === undefined) { const e = new Error("pool not configured"); e.httpStatus = 404; throw e; }
    }
    if (pages instanceof Error) throw pages;
    const page = forever ? (pages[idx % pages.length] ?? []) : pages[idx];
    if (page instanceof Error) throw page;
    const more = forever || idx < pages.length - 1;
    return { data: page ?? [], meta: { next_cursor: more ? `c${idx + 1}` : null } };
  }
  cg.calls = calls;
  return cg;
}

export const httpError = (status, message = "boom") => Object.assign(new Error(message), { httpStatus: status });
