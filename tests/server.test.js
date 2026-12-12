// End-to-end server tests against a local fake CoinGecko. No network access, no real credentials.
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
const AI_SECRET = "fake-ai-key-9876543210";
const NOW = Math.floor(Date.now() / 1000);
const FROM = NOW - 3600, TO = NOW - 60;
const query = (a = MINT) => `/api/investigate?address=${a}&from=${new Date(FROM * 1000).toISOString()}&to=${new Date(TO * 1000).toISOString()}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));

function fakeCoinGecko({ rows, latencyMs = 0, fail = () => null, echoKeyOnError = false }) {
  const provider = makeProvider(rows, { latencyMs, fail });
  const seen = { keys: new Set(), trades: 0, other: 0 };
  const server = http.createServer(async (req, res) => {
    seen.keys.add(req.headers["x-cg-pro-api-key"]);
    const url = new URL(req.url, "http://x");
    const send = (status, body, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(body)); };
    if (/\/info$/.test(url.pathname)) { seen.other++; return send(200, { data: { attributes: { name: "Test Token", symbol: "TKN", holders: 10 } } }); }
    if (/\/pools$/.test(url.pathname)) {
      seen.other++;
      return send(200, { data: [{ id: "solana_PoolA", attributes: { address: "PoolA", name: "TKN / SOL", reserve_in_usd: "1000", volume_usd: { h24: "500" }, transactions: { h24: {} }, price_change_percentage: {} },
        relationships: { base_token: { data: { id: "solana_" + MINT } }, quote_token: { data: { id: "solana_" + WSOL } }, dex: { data: { id: "raydium" } } } }], included: [] });
    }
    if (/token_price/.test(url.pathname)) { seen.other++; return send(200, { data: { attributes: { token_prices: { [MINT]: "1.5" }, h24_price_change_percentage: {} } } }); }
    if (/\/trades\/range$/.test(url.pathname)) {
      seen.trades++;
      try { return send(200, await provider(url.pathname + url.search)); }
      catch (e) {
        const headers = e.retryAfterMs ? { "retry-after": String(Math.ceil(e.retryAfterMs / 1000)) } : {};
        return send(e.httpStatus || 500, { status: { error_message: echoKeyOnError ? `bad key ${req.headers["x-cg-pro-api-key"]}` : e.message } }, headers);
      }
    }
    send(404, { status: { error_message: "not found" } });
  });
  return new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve({ server, seen, provider, port: server.address().port })));
}

async function startApp(env, cgPort) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const cwd = mkdtempSync(`${tmpdir()}/understory-srv-`);
  const child = spawn(process.execPath, [fileURLToPath(new URL("../server.js", import.meta.url))], {
    cwd, stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, PORT: String(port), COINGECKO_API_KEY: SECRET, OPENAI_API_KEY: AI_SECRET,
      COINGECKO_BASE_URL: `http://127.0.0.1:${cgPort}`, CG_MIN_CALL_GAP_MS: "0", INVESTIGATE_BUDGET_MS: "8000", ...env }
  });
  let log = "";
  child.stdout.on("data", d => (log += d)); child.stderr.on("data", d => (log += d));
  for (let i = 0; i < 60; i++) { try { await fetch(`http://127.0.0.1:${port}/api/health`); break; } catch { await sleep(100); } }
  return { base: `http://127.0.0.1:${port}`, stop: () => child.kill(), log: () => log };
}

async function withApp({ rows = genRows(60, FROM, TO), cg = {}, env = {} }, fn) {
  const fake = await fakeCoinGecko({ rows, ...cg });
  const app = await startApp(env, fake.port);
  try { await fn(app, fake); } finally { app.stop(); fake.server.close(); }
}

test("server: a large investigation is analysed in full, returned bounded and compressed, and never leaks keys", async () => {
  await withApp({ rows: genRows(4000, FROM, TO, { wallets: 300 }), env: { INVESTIGATE_BROWSER_TRADES: "300" } }, async (app, fake) => {
    const res = await fetch(app.base + query());
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-encoding"), "gzip");
    const text = await res.text();
    const body = JSON.parse(text);
    assert.equal(body.payload.records_analysed, 4000);
    assert.equal(body.payload.records_returned, 300);
    assert.equal(body.trades.length, 300);
    assert.equal(body.stats.trade_count, 4000);
    assert.equal(body.trades_meta.status, "complete");
    assert.equal(body.trades_meta.coverage.fully_covered, true);
    assert.ok(body.trades_meta.retrieval.calls >= 14);
    assert.ok(text.length < 700_000, `payload ${text.length} bytes`);
    assert.deepEqual([...fake.seen.keys], [SECRET]);                 // the server authenticates upstream...
    assert.ok(!text.includes(SECRET) && !text.includes(AI_SECRET));  // ...and never echoes credentials
    assert.ok(body.snapshot_id);
  });
});

test("server: a provider 429 with Retry-After is waited out and the investigation completes", async () => {
  await withApp({ rows: genRows(500, FROM, TO), cg: { fail: e => (e.call === 1 ? Object.assign(new Error("slow down"), { httpStatus: 429, retryAfterMs: 1000 }) : null) } }, async app => {
    const t = Date.now();
    const body = await (await fetch(app.base + query())).json();
    assert.ok(Date.now() - t >= 950, "waited for Retry-After");
    assert.equal(body.trades_meta.status, "complete");
    assert.ok(body.trades_meta.retrieval.retries >= 1);
    assert.ok(body.trades_meta.retrieval.rate_limited >= 1);
    assert.equal(body.provider_calls.rate_limited, body.trades_meta.retrieval.rate_limited, "investigation-level and engine-level 429 counts agree");
    assert.equal(body.stats.trade_count, 500);
  });
});

test("server: per-client rate limit answers 429 with Retry-After", async () => {
  await withApp({ env: { RATE_LIMIT_INVESTIGATE_PER_MIN: "2" } }, async app => {
    assert.equal((await fetch(app.base + query())).status, 200);
    assert.equal((await fetch(app.base + query())).status, 200);
    const third = await fetch(app.base + query());
    assert.equal(third.status, 429);
    assert.ok(Number(third.headers.get("retry-after")) >= 1);
    assert.match((await third.json()).error, /Too many investigate requests/);
    assert.equal((await fetch(app.base + "/api/health")).status, 200);   // other routes are unaffected
  });
});

test("server: concurrent investigations beyond the limit are refused, not queued unboundedly", async () => {
  await withApp({ cg: { latencyMs: 500 }, env: { INVESTIGATE_MAX_CONCURRENT: "1" } }, async app => {
    const [a, b] = await Promise.all([fetch(app.base + query()), (async () => { await sleep(150); return fetch(app.base + query()); })()]);
    const statuses = [a.status, b.status].sort();
    assert.deepEqual(statuses, [200, 503]);
    const refused = a.status === 503 ? a : b;
    assert.equal(refused.headers.get("retry-after"), "5");
    assert.match((await refused.json()).error, /busy/);
    // once the first finishes, a new investigation is accepted again
    assert.equal((await fetch(app.base + query())).status, 200);
  });
});

test("server: the memory guard refuses new investigations when the process is over its soft limit", async () => {
  await withApp({ env: { MEMORY_SOFT_LIMIT_MB: "1" } }, async app => {
    const res = await fetch(app.base + query());
    assert.equal(res.status, 503);
    assert.match((await res.json()).error, /low on memory/);
  });
});

test("server: errors are safe to show: validation messages are kept, upstream messages are redacted, internals are hidden", async () => {
  await withApp({ cg: { fail: () => Object.assign(new Error("denied"), { httpStatus: 401 }), echoKeyOnError: true } }, async app => {
    const bad = await fetch(app.base + "/api/investigate?address=nope");
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /valid Solana mint/);

    const range = await fetch(app.base + `/api/investigate?address=${MINT}&from=2026-01-01T00:00:00Z&to=2026-03-01T00:00:00Z`);
    assert.equal(range.status, 400);

    const res = await fetch(app.base + query());                      // trades 401 echoes the API key in its message
    const body = await res.json();
    const text = JSON.stringify(body);
    assert.ok(!text.includes(SECRET), "API key must never reach the client");
    assert.ok(!/at \w+ \(|node_modules|server\.js:\d+/.test(text), "no stack traces");

    const unknown = await fetch(app.base + "/api/does-not-exist");
    assert.equal(unknown.status, 404);
    const badBody = await fetch(app.base + "/api/ask", { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" });
    assert.equal(badBody.status, 400);
  });
});

test("server: a partial investigation is labelled partial end to end", async () => {
  await withApp({ rows: genRows(6000, FROM, TO), env: { INVESTIGATE_MAX_CALLS: "9" } }, async app => {
    const body = await (await fetch(app.base + query())).json();
    assert.equal(body.trades_meta.status, "partial_cap");
    assert.equal(body.trades_meta.stop_reason, "call_budget");
    // The 9-call budget is the TOTAL: 3 snapshot calls + 6 trade calls (no LP pool is eligible in this fixture).
    assert.equal(body.provider_calls.total, 9);
    assert.equal(body.provider_calls.by_kind.snapshot, 3);
    assert.equal(body.trades_meta.retrieval.calls, 6);
    assert.equal(body.trades_meta.coverage.fully_covered, false);
    assert.ok(body.trades_meta.coverage.gap_count >= 1);
    assert.match(body.trades_meta.coverage_text, /API-call budget of 9 calls/);
    assert.ok(body.findings.some(f => f.code === "TRADE_COVERAGE_PARTIAL"));
  });
});
