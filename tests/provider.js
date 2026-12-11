// A fake CoinGecko /trades/range provider that behaves like the real one for the parameters we use:
// it filters by inclusive from/to (UNIX seconds), sorts newest first, and paginates with an opaque cursor.
// Used only by automated tests.
import { MINT, tradeRow } from "./fixtures.js";

const secOf = r => Math.floor(Date.parse(r.attributes.block_timestamp) / 1000);

export function makeProvider(rows, o = {}) {
  const sorted = [...rows].sort((a, b) => secOf(b) - secOf(a) || (a.id < b.id ? 1 : -1));
  const log = [];
  let n = 0;

  async function cg(path, { signal } = {}) {
    const call = ++n;
    const url = new URL(path, "https://x.invalid");
    if (!/\/trades\/range$/.test(url.pathname)) throw Object.assign(new Error("not configured: " + url.pathname), { httpStatus: 404 });
    const from = Number(url.searchParams.get("from")), to = Number(url.searchParams.get("to"));
    const per = Number(url.searchParams.get("per_page")), cursor = url.searchParams.get("cursor");
    const entry = { call, from, to, per, cursor };
    log.push(entry);
    if (o.latencyMs) {
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, o.latencyMs);
        signal?.addEventListener("abort", () => { clearTimeout(t); reject(Object.assign(new Error("aborted"), { name: "AbortError" })); }, { once: true });
      });
    }
    const injected = o.fail?.(entry);
    if (injected) throw injected;
    const inRange = sorted.filter(r => { const k = secOf(r); return k >= from && k <= to; });
    const offset = cursor ? Number(Buffer.from(cursor, "base64").toString()) : 0;
    // `overlap` re-sends the last row of the previous page, like a provider that repeats a boundary record.
    const start = o.overlap && offset > 0 ? offset - 1 : offset;
    const page = inRange.slice(start, offset + per);
    const next = offset + per < inRange.length ? Buffer.from(String(offset + per)).toString("base64") : null;
    return { data: page, meta: { next_cursor: next } };
  }
  cg.log = log;
  return cg;
}

/** n trades spread evenly over [fromSec, toSec]; wallets rotate; 60% sells (the investigated mint is sent). */
export function genRows(n, fromSec, toSec, { wallets = 50, usd = i => ((i * 37) % 500) + 1, wallet = null, idOffset = 0 } = {}) {
  return Array.from({ length: n }, (_, i) => {
    const sec = fromSec + Math.floor((i * (toSec - fromSec)) / n);
    return tradeRow({
      n: idOffset + i + 1, at: sec * 1000, kind: i % 10 < 6 ? "sell" : "buy",
      usd: String(usd(i)), wallet: wallet ? wallet(i) : `W${i % wallets}`
    });
  });
}

export const mintOf = MINT;
