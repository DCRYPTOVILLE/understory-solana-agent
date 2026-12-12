// End-to-end tests for cancellation (F3), the process-wide request gate (F5) and client identification (F4).
// A fake CoinGecko can stall each request type. No network access, no real credentials.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { MINT, WSOL } from "./fixtures.js";
import { genRows, makeProvider } from "./provider.js";

const SECRET = "fake-coingecko-key-0123456789";
const NOW = Math.floor(Date.now() / 1000);
const FROM = NOW - 3600, TO = NOW - 60;
const query = () => `/api/investigate?address=${MINT}&from=${new Date(FROM * 1000).toISOString()}&to=${new Date(TO * 1000).toISOString()}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));

const kindOf = pathname =>
  /\/info$/.test(pathname) ? "info" : /\/pools$/.test(pathname) ? "pools" : /token_price/.test(pathname) ? "price"
    : /\/trades\/range$/.test(pathname) ? "trades" : /liquidity_events$/.test(pathname) ? "liquidity" : "other";

/** `stall` is a Set of request kinds that never answer. Every request is logged with its arrival time and close event. */
async function fakeCoinGecko({ rows, stall = new Set(), failTrades = null }) {
  const provider = makeProvider(rows);
  const log = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    const kind = kindOf(url.pathname);
    const entry = { kind, at: Date.now(), closedAt: null, answered: false };
    log.push(entry);
    res.on("close", () => { entry.closedAt = Date.now(); });
    if (stall.has(kind)) return;                                  // never answer: the client must give up and close
    const send = (status, body, headers = {}) => { entry.answered = true; res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(body)); };
    if (kind === "info") return send(200, { data: { attributes: { name: "Test Token", symbol: "TKN", holders: 10 } } });
    if (kind === "pools") {
      return send(200, { data: [{ id: "solana_PoolA", attributes: { address: "PoolA", name: "TKN / SOL", reserve_in_usd: "1000", volume_usd: { h24: "500" }, transactions: { h24: {} }, price_change_percentage: {} },
        relationships: { base_token: { data: { id: "solana_" + MINT } }, quote_token: { data: { id: "solana_" + WSOL } }, dex: { data: { id: "pumpswap" } } } }], included: [] });
    }
    if (kind === "price") return send(200, { data: { attributes: { token_prices: { [MINT]: "1.5" }, h24_price_change_percentage: {} } } });
    if (kind === "liquidity") return send(200, { data: [], meta: {} });
    if (kind === "trades") {
      if (failTrades) return send(failTrades.status, { status: { error_message: "busy" } }, { "retry-after": String(failTrades.retryAfterSeconds) });
      try { return send(200, await provider(url.pathname + url.search)); } catch (e) { return send(e.httpStatus || 500, { status: { error_message: e.message } }); }
    }
    send(404, { status: { error_message: "not found" } });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return { server, log, stall, port: server.address().port };
}

async function startApp(env, cgPort) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const cwd = mkdtempSync(`${tmpdir()}/understory-cancel-`);
  const child = spawn(process.execPath, [fileURLToPath(new URL("../server.js", import.meta.url))], {
    cwd, stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, PORT: String(port), COINGECKO_API_KEY: SECRET, COINGECKO_BASE_URL: `http://127.0.0.1:${cgPort}`,
      CG_MIN_CALL_GAP_MS: "0", INVESTIGATE_BUDGET_MS: "8000", ...env }
  });
  let log = "";
  child.stdout.on("data", d => (log += d)); child.stderr.on("data", d => (log += d));
  for (let i = 0; i < 60; i++) { try { await fetch(`http://127.0.0.1:${port}/api/health`); break; } catch { await sleep(100); } }
  return { base: `http://127.0.0.1:${port}`, stop: () => child.kill(), log: () => log };
}
async function withApp({ rows = genRows(60, FROM, TO), stall = [], failTrades = null, env = {} }, fn) {
  const fake = await fakeCoinGecko({ rows, stall: new Set(stall), failTrades });
  const app = await startApp(env, fake.port);
  try { await fn(app, fake); } finally { app.stop(); fake.server.closeAllConnections?.(); fake.server.close(); }
}
const HARD = { INVESTIGATE_HARD_TIMEOUT_MS: "1500", INVESTIGATE_ABORT_GRACE_MS: "2000" };

/** After a response, no further provider requests may start and every stalled request must have been closed by the server. */
async function assertQuiet(fake) {
  const before = fake.log.length;
  await sleep(1500);
  assert.equal(fake.log.length, before, "no new provider requests after cancellation");
  const open = fake.log.filter(e => !e.answered && e.closedAt === null);
  assert.equal(open.length, 0, "stalled provider requests were closed by the server");
}

test("cancellation: a stalled trades request is aborted, the partial result is honest, and the slot is held until the work settles", async () => {
  await withApp({ stall: ["trades"], env: { ...HARD, INVESTIGATE_MAX_CONCURRENT: "1" } }, async (app, fake) => {
    const first = fetch(app.base + query());
    await sleep(500);
    const busy = await fetch(app.base + query());                       // the slot is still taken while the trades request runs
    assert.equal(busy.status, 503);
    const res = await first;
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.trades_meta.coverage.fully_covered, false);
    assert.notEqual(body.trades_meta.status, "complete");
    assert.ok(body.limitations.some(l => /hard time limit/.test(l)), "the cancellation is stated");
    assert.ok(body.trades_meta.coverage.fraction <= 1);
    await assertQuiet(fake);
    fake.stall.clear();
    assert.equal((await fetch(app.base + query())).status, 200);        // the slot was released once the work settled
  });
});

test("cancellation: a stalled token snapshot is aborted and answers an honest timeout", async () => {
  await withApp({ stall: ["info", "pools", "price"], env: HARD }, async (app, fake) => {
    const t = Date.now();
    const res = await fetch(app.base + query());
    assert.equal(res.status, 504);
    assert.ok(Date.now() - t < 1500 + 2000 + 1500, "answered within hard timeout plus grace");
    assert.match((await res.json()).error, /stopped|too long/);
    assert.ok(fake.log.every(e => e.kind !== "trades" && e.kind !== "liquidity"), "no trade or LP request after a failed snapshot");
    await assertQuiet(fake);
  });
});

test("cancellation: a stalled liquidity-events request is aborted while trades still complete", async () => {
  await withApp({ stall: ["liquidity"], env: HARD }, async (app, fake) => {
    const res = await fetch(app.base + query());
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.trades_meta.coverage.fully_covered, true);
    assert.equal(body.stats.trade_count, 60);
    assert.ok(body.limitations.some(l => /hard time limit/.test(l)));
    assert.ok(body.liquidity.coverage.some(p => p.dex === "pumpswap" && /^(queried_partial|query_failed)$/.test(p.status)), "the LP pool is not reported as fully queried");
    await assertQuiet(fake);
  });
});

test("cancellation: an investigation waiting out a provider retry delay is stopped at the hard limit and sends no further request", async () => {
  await withApp({ failTrades: { status: 503, retryAfterSeconds: 5 }, env: HARD }, async (app, fake) => {
    const t = Date.now();
    const res = await fetch(app.base + query());
    assert.equal(res.status, 200);
    assert.ok(Date.now() - t < 4000, `answered after ${Date.now() - t} ms, not after the 5 s retry delay`);
    const body = await res.json();
    assert.equal(body.trades_meta.coverage.fully_covered, false);
    assert.ok(body.limitations.some(l => /hard time limit/.test(l)));
    assert.equal(fake.log.filter(e => e.kind === "trades").length, 1, "the retry after the wait was never sent");
    assert.equal(body.provider_calls.by_kind.trades, 1, "charged calls equal requests that were sent");
    await assertQuiet(fake);
  });
});

test("cancellation: callers waiting in the process-wide gate are released at the hard limit and send nothing", async () => {
  await withApp({ env: { ...HARD, CG_MIN_CALL_GAP_MS: "2000" } }, async (app, fake) => {
    const res = await fetch(app.base + query());              // the 3 snapshot calls would leave at 0 s, 2 s and 4 s
    assert.equal(res.status, 504);
    assert.equal(fake.log.length, 1, "only the first snapshot request was ever sent");
    await sleep(2500);                                       // past the moment the waiters' slots would have come up
    assert.equal(fake.log.length, 1, "no request left the gate after the abort");
  });
});

test("clock skew: the configured allowance and the actual adjustment are reported in the final response", async () => {
  await withApp({ env: { CG_CLOCK_SKEW_MS: "12000" } }, async app => {
    const from = new Date(FROM * 1000).toISOString();
    const live = await (await fetch(`${app.base}/api/investigate?address=${MINT}&from=${from}`)).json();      // no "to": the end is "now"
    assert.equal(live.period.end_moved_back_for_clock_skew_ms, 12000);
    assert.equal(live.period.clock_skew_allowance_ms, 12000);
    const lag = Date.now() - Date.parse(live.period.to);
    assert.ok(lag >= 12000 && lag < 20000, `the end used is about 12 s before now (${lag} ms)`);
    const past = await (await fetch(app.base + query())).json();                                                 // historical end: untouched
    assert.equal(past.period.end_moved_back_for_clock_skew_ms, undefined);
    assert.equal(past.period.to, new Date(TO * 1000).toISOString());
  });
});

test("gate: one process-wide request gate spaces snapshot, trade and LP requests of concurrent investigations", async () => {
  const GAP = 120;
  await withApp({ env: { CG_MIN_CALL_GAP_MS: String(GAP), INVESTIGATE_MAX_CONCURRENT: "2" } }, async (app, fake) => {
    const [a, b] = await Promise.all([fetch(app.base + query()), fetch(app.base + query())]);
    assert.equal(a.status, 200); assert.equal(b.status, 200);
    const kinds = new Set(fake.log.map(e => e.kind));
    for (const k of ["info", "pools", "price", "trades", "liquidity"]) assert.ok(kinds.has(k), `saw ${k} requests`);
    // Exact per-request spacing is covered deterministically with a fake clock in tests/infra.test.js. This end-to-end test
    // measures arrival times inside a process that can stall under load, so it asserts only load-proof facts: every request
    // of both investigations passed one gate (counts agree), and the whole sequence took at least about half as long as
    // spacing every request by the gap requires. A stall can delay arrivals but cannot make the last one come earlier.
    const [ba, bb] = [await a.json(), await b.json()];
    assert.equal(fake.log.length, ba.provider_calls.total + bb.provider_calls.total, "the provider saw exactly the calls both investigations charged");
    const times = fake.log.map(e => e.at).sort((x, y) => x - y);
    assert.ok(times.length >= 10);
    const span = times.at(-1) - times[0];
    assert.ok(span >= (times.length - 1) * GAP * 0.5, `${times.length} requests arrived over ${span} ms; one shared gate needs about ${(times.length - 1) * GAP} ms`);
    const body = await (await fetch(app.base + query())).json();
    assert.equal(body.provider_calls.total, Object.values(body.provider_calls.by_kind).reduce((s, n) => s + n, 0));
  });
});

test("per-investigation budget: snapshot, trade and LP calls are charged to one total", async () => {
  await withApp({ rows: genRows(6000, FROM, TO), env: { INVESTIGATE_MAX_CALLS: "10" } }, async (app, fake) => {
    const body = await (await fetch(app.base + query())).json();
    assert.equal(body.provider_calls.total, 10);
    assert.equal(fake.log.length, 10, "the provider saw exactly the reported number of calls");
    assert.ok(body.provider_calls.by_kind.snapshot === 3 && body.provider_calls.by_kind.trades >= 1);
    assert.equal(body.trades_meta.coverage.fully_covered, false);
  });
});

// ---- client identification (F4) ----
const tokenCall = (app, headers = {}) => fetch(`${app.base}/api/token?address=${MINT}`, { headers });
test("client ip: by default forwarding headers are ignored, so spoofed X-Forwarded-For cannot dodge the rate limit", async () => {
  await withApp({ env: { RATE_LIMIT_TOKEN_PER_MIN: "2" } }, async app => {
    assert.equal((await tokenCall(app, { "x-forwarded-for": "1.1.1.1" })).status, 200);
    assert.equal((await tokenCall(app, { "x-forwarded-for": "2.2.2.2" })).status, 200);
    assert.equal((await tokenCall(app, { "x-forwarded-for": "3.3.3.3, 4.4.4.4" })).status, 429);
  });
});
test("client ip: with a verified hop count the client is counted from the right, a spoofed leftmost entry is ignored", async () => {
  await withApp({ env: { RATE_LIMIT_TOKEN_PER_MIN: "2", TRUSTED_PROXY_HOPS: "1" } }, async app => {
    assert.equal((await tokenCall(app, { "x-forwarded-for": "9.9.9.1, 203.0.113.7" })).status, 200);
    assert.equal((await tokenCall(app, { "x-forwarded-for": "9.9.9.2, 203.0.113.7" })).status, 200);
    assert.equal((await tokenCall(app, { "x-forwarded-for": "9.9.9.3, 203.0.113.7" })).status, 429);   // same real client
    assert.equal((await tokenCall(app, { "x-forwarded-for": "9.9.9.1, 203.0.113.8" })).status, 200);   // a different real client
  });
});
test("client ip: a direct connection with no forwarding header is limited by its socket address", async () => {
  await withApp({ env: { RATE_LIMIT_TOKEN_PER_MIN: "1", TRUSTED_PROXY_HOPS: "1" } }, async app => {
    assert.equal((await tokenCall(app)).status, 200);
    assert.equal((await tokenCall(app)).status, 429);
  });
});
test("client ip: on Render with no verified hop count the server warns that identification is unverified", async () => {
  await withApp({ env: { RENDER: "true" } }, async app => {
    await sleep(100);
    assert.match(app.log(), /Client IP is not verified/);
  });
});
