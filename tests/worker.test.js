// Tests of the Cloudflare Worker (worker/index.js). The Worker is exercised as a plain module (no Cloudflare runtime needed):
// first against a mocked backend, then end to end against the REAL server.js with a fake CoinGecko behind it.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import worker, { backendOrigin } from "../worker/index.js";
import { MINT, WSOL } from "./fixtures.js";
import { genRows, makeProvider } from "./provider.js";

const realFetch = globalThis.fetch;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const BACKEND = "https://backend.example";
const assets = { fetch: async req => new Response(`asset:${new URL(req.url).pathname}`, { headers: { "content-type": "text/html; charset=utf-8" } }) };
const envOk = { BACKEND_URL: BACKEND, ASSETS: assets };
const call = (path, { env = envOk, ...init } = {}) => worker.fetch(new Request("https://understory.example" + path, init), env);

/** Replaces the global fetch for one test and records every request the Worker makes upstream. */
async function withBackend(handler, fn) {
  const calls = [];
  globalThis.fetch = async request => { calls.push(request); return handler(request); };
  try { await fn(calls); } finally { globalThis.fetch = realFetch; }
}
const ok = body => async () => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

/* ------------------------------------------------------------ static assets */
test("worker: every non-API path is served from the static assets, with the security headers", async () => {
  await withBackend(ok({}), async calls => {
    for (const path of ["/", "/app.js", "/styles.css", "/anything-else"]) {
      const res = await call(path);
      assert.equal(await res.text(), `asset:${path}`);
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      assert.equal(res.headers.get("x-frame-options"), "DENY");
      assert.match(res.headers.get("content-security-policy"), /script-src 'self'/);
      assert.match(res.headers.get("strict-transport-security"), /max-age=/, "HSTS because the Worker was reached over https");
    }
    assert.equal(calls.length, 0, "no backend request for static files");
  });
});

/* ------------------------------------------------------------ proxying */
test("worker: the three API routes are forwarded to the backend with the exact path and query", async () => {
  await withBackend(ok({ status: "ok" }), async calls => {
    const q = "?address=" + MINT + "&from=2026-12-09T02%3A45%3A00Z&to=2026-12-09T03%3A00%3A00Z";
    for (const path of ["/api/investigate" + q, "/api/token?address=" + MINT, "/api/health"]) {
      const res = await call(path);
      assert.equal(res.status, 200);
      assert.equal(calls.at(-1).url, BACKEND + path, "path and query unchanged");
      assert.equal(calls.at(-1).method, "GET");
    }
    assert.equal(calls.length, 3);
  });
});
test("worker: only Accept and Authorization are forwarded; cookies and client headers never reach the backend", async () => {
  await withBackend(ok({}), async calls => {
    await call("/api/investigate?address=" + MINT, { headers: { accept: "application/json", authorization: "Basic YTpi", cookie: "session=abc", "x-forwarded-for": "6.6.6.6", host: "evil.example", "user-agent": "x", "x-api-key": "k", origin: "https://other.example" } });
    const sent = Object.fromEntries(calls[0].headers);
    assert.deepEqual(Object.keys(sent).sort(), ["accept", "authorization"]);
    assert.equal(sent.authorization, "Basic YTpi");
    assert.equal(calls[0].redirect, "manual");
  });
});
test("worker: the backend's status, body and relevant headers come back; cookies and CORS headers are dropped", async () => {
  const handler = async () => new Response(JSON.stringify({ error: "limit", reason: "daily_cap" }), {
    status: 503, headers: { "content-type": "application/json", "retry-after": "3600", "set-cookie": "a=b", "access-control-allow-origin": "*", "x-powered-by": "node", "content-security-policy": "default-src 'none'" } });
  await withBackend(handler, async () => {
    const res = await call("/api/investigate?address=" + MINT);
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("retry-after"), "3600");
    assert.deepEqual(await res.json(), { error: "limit", reason: "daily_cap" });
    assert.equal(res.headers.get("set-cookie"), null);
    assert.equal(res.headers.get("access-control-allow-origin"), null);
    assert.equal(res.headers.get("x-powered-by"), null);
    assert.match(res.headers.get("content-security-policy"), /script-src 'self'/, "the Worker's own policy replaces the backend's");
  });
});
test("worker: a Basic-auth challenge from the backend reaches the browser", async () => {
  const handler = async () => new Response('{"error":"Authentication required."}', { status: 401, headers: { "www-authenticate": 'Basic realm="Understory"', "content-type": "application/json" } });
  await withBackend(handler, async () => {
    const res = await call("/api/investigate?address=" + MINT);
    assert.equal(res.status, 401);
    assert.match(res.headers.get("www-authenticate"), /^Basic realm="Understory"/);
  });
});
test("worker: compressed bodies are passed through with their content-encoding", async () => {
  const handler = async () => new Response(new Uint8Array([31, 139, 8, 0]), { headers: { "content-encoding": "gzip", "content-type": "application/json" } });
  await withBackend(handler, async () => {
    const res = await call("/api/investigate?address=" + MINT);
    assert.equal(res.headers.get("content-encoding"), "gzip");
    assert.deepEqual([...new Uint8Array(await res.arrayBuffer())], [31, 139, 8, 0]);
  });
});
test("worker: HEAD is answered without a body", async () => {
  await withBackend(ok({ status: "ok" }), async () => {
    const res = await call("/api/health", { method: "HEAD" });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "");
  });
});

/* ------------------------------------------------------------ what is NOT forwarded */
test("worker: other methods and unknown API paths are refused without contacting the backend", async () => {
  await withBackend(ok({}), async calls => {
    for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS"]) {
      const res = await call("/api/investigate?address=" + MINT, { method, ...(method === "POST" || method === "PUT" || method === "PATCH" ? { body: "x" } : {}) });
      assert.equal(res.status, 405, method);
      assert.equal(res.headers.get("allow"), "GET, HEAD");
    }
    for (const path of ["/api", "/api/", "/api/ask", "/api/investigate/", "/api/investigate/extra", "/api//evil.example/x", "/api/INVESTIGATE", "/api/token/../ask"]) {
      const res = await call(path);
      assert.equal(res.status, 404, path);
      assert.deepEqual(await res.json(), { error: "Route not found." });
    }
    // Dot-segments are resolved by the URL parser before routing: these become ordinary static-asset paths, never API calls.
    for (const [path, resolved] of [["/api/../server.js", "/server.js"], ["/api/%2e%2e/server.js", "/server.js"]]) {
      assert.equal(await (await call(path)).text(), `asset:${resolved}`, path);
    }
    assert.equal(calls.length, 0, "nothing was forwarded");
  });
});
test("worker: an oversized query is refused", async () => {
  await withBackend(ok({}), async calls => {
    const res = await call("/api/investigate?address=" + "A".repeat(2500));
    assert.equal(res.status, 414);
    assert.equal(calls.length, 0);
  });
});
test("worker: the visitor cannot steer the upstream host (the origin always comes from configuration)", async () => {
  await withBackend(ok({}), async calls => {
    await call("/api/investigate?address=" + MINT + "&host=evil.example", { headers: { host: "evil.example" } });
    await worker.fetch(new Request("https://evil.example/api/health"), envOk);
    for (const c of calls) assert.equal(new URL(c.url).origin, BACKEND);
  });
});

/* ------------------------------------------------------------ configuration and failures */
test("worker: BACKEND_URL must be a plain https origin", () => {
  assert.equal(backendOrigin("https://understory.onrender.com"), "https://understory.onrender.com");
  assert.equal(backendOrigin("  https://understory.onrender.com/  "), "https://understory.onrender.com");
  assert.equal(backendOrigin("https://backend.example:8443"), "https://backend.example:8443");
  for (const bad of [undefined, null, "", "   ", "not a url", "http://backend.example", "ftp://backend.example", "javascript:alert(1)",
    "https://user:pass@backend.example", "https://backend.example/app", "https://backend.example/?x=1", "https://backend.example/#h", 42]) {
    assert.equal(backendOrigin(bad), null, String(bad));
  }
});
test("worker: with no valid backend configured the API answers 503 and nothing is sent", async () => {
  await withBackend(ok({}), async calls => {
    for (const BACKEND_URL of [undefined, "", "http://backend.example", "https://u:p@backend.example"]) {
      const res = await call("/api/investigate?address=" + MINT, { env: { BACKEND_URL, ASSETS: assets } });
      assert.equal(res.status, 503);
      assert.match((await res.json()).error, /not configured/);
    }
    assert.equal(calls.length, 0);
    assert.equal(await (await call("/", { env: { ASSETS: assets } })).text(), "asset:/", "the frontend itself still loads");
  });
});
test("worker: an unreachable backend is 502, a slow one is 504, and a redirect is not followed", async () => {
  await withBackend(async () => { throw new TypeError("Network connection lost"); }, async () => {
    const res = await call("/api/investigate?address=" + MINT);
    assert.equal(res.status, 502);
    assert.match((await res.json()).error, /could not be reached/);
  });
  await withBackend(async () => { throw new DOMException("The operation timed out.", "TimeoutError"); }, async () => {
    const res = await call("/api/investigate?address=" + MINT);
    assert.equal(res.status, 504);
    assert.match((await res.json()).error, /took too long/);
  });
  await withBackend(async () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } }), async () => {
    const res = await call("/api/investigate?address=" + MINT);
    assert.equal(res.status, 502);
    assert.equal(res.headers.get("location"), null);
  });
});

/* ------------------------------------------------------------ end to end: Worker -> real server.js -> fake CoinGecko */
const SERVER_JS = fileURLToPath(new URL("../server.js", import.meta.url));
const NOW = Math.floor(Date.now() / 1000), FROM = NOW - 3600, TO = NOW - 60;
const investigateQuery = `?address=${MINT}&from=${new Date(FROM * 1000).toISOString()}&to=${new Date(TO * 1000).toISOString()}`;
async function fakeCoinGecko() {
  const provider = makeProvider(genRows(60, FROM, TO)), log = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    log.push(url.pathname);
    const send = (status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (/\/info$/.test(url.pathname)) return send(200, { data: { attributes: { name: "Test Token", symbol: "TKN", holders: 10 } } });
    if (/\/pools$/.test(url.pathname)) {
      return send(200, { data: [{ id: "solana_PoolA", attributes: { address: "PoolA", name: "TKN / SOL", reserve_in_usd: "1000", volume_usd: { h24: "500" }, transactions: { h24: {} }, price_change_percentage: {} },
        relationships: { base_token: { data: { id: "solana_" + MINT } }, quote_token: { data: { id: "solana_" + WSOL } }, dex: { data: { id: "raydium" } } } }], included: [] });
    }
    if (/token_price/.test(url.pathname)) return send(200, { data: { attributes: { token_prices: { [MINT]: "1.5" }, h24_price_change_percentage: {} } } });
    if (/\/trades\/range$/.test(url.pathname)) { try { return send(200, await provider(url.pathname + url.search)); } catch (e) { return send(e.httpStatus || 500, { error: e.message }); } }
    send(404, {});
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return { server, log, port: server.address().port };
}
async function withStack(env, fn) {
  const cg = await fakeCoinGecko();
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, [SERVER_JS], { cwd: mkdtempSync(`${tmpdir()}/understory-worker-`), stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, PORT: String(port), COINGECKO_API_KEY: "fake-coingecko-key-0123456789", COINGECKO_BASE_URL: `http://127.0.0.1:${cg.port}`,
      CG_MIN_CALL_GAP_MS: "0", INVESTIGATE_BUDGET_MS: "8000", ...env } });
  for (let i = 0; i < 60; i++) { try { await realFetch(`http://127.0.0.1:${port}/api/health`); break; } catch { await sleep(100); } }
  // The Worker talks to https://backend.example; route that origin to the local server.js.
  globalThis.fetch = request => realFetch(new Request(request.url.replace(BACKEND, `http://127.0.0.1:${port}`), request));
  try { await fn(cg); } finally { globalThis.fetch = realFetch; child.kill(); cg.server.close(); }
}
test("worker end to end: a real investigation runs through the Worker and returns the complete result", async () => {
  await withStack({}, async cg => {
    const health = await call("/api/health");
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: "ok", service: "Understory", coingecko_configured: true });
    const res = await call("/api/investigate" + investigateQuery);
    assert.equal(res.status, 200);
    const inv = await res.json();
    assert.equal(inv.kind, "investigation");
    assert.equal(inv.mint, MINT);
    assert.equal(inv.stats.trade_count, 60);
    assert.equal(inv.trades_meta.status, "complete");
    assert.equal(inv.trades_meta.coverage.fully_covered, true);
    for (const key of ["liquidity", "findings", "limitations", "period", "payload", "provider_calls", "trades"]) assert.ok(key in inv, key);
    assert.ok(inv.liquidity.coverage.length >= 1, "pool and liquidity coverage present");
    assert.equal(inv.provider_calls.total, cg.log.length, "the backend's call accounting matches what CoinGecko received");
    assert.match(res.headers.get("content-security-policy"), /script-src 'self'/);
    const token = await call("/api/token?address=" + MINT);
    assert.equal(token.status, 200);
    assert.equal((await token.json()).mint, MINT);
  });
});
test("worker end to end: backend refusals (invalid input, usage cap) and Basic auth pass through unchanged", async () => {
  await withStack({ CG_DAILY_CALL_CAP: "6", INVESTIGATE_MAX_CALLS: "6", BASIC_AUTH_USER: "judge", BASIC_AUTH_PASS: "correct-horse-battery" }, async cg => {
    const auth = { authorization: "Basic " + Buffer.from("judge:correct-horse-battery").toString("base64") };
    const denied = await call("/api/investigate" + investigateQuery);
    assert.equal(denied.status, 401);
    assert.match(denied.headers.get("www-authenticate"), /^Basic realm="Understory"/);
    assert.equal(cg.log.length, 0);
    assert.equal((await call("/api/health")).status, 200, "the health check stays open");
    const bad = await call("/api/investigate?address=nope", { headers: auth });
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /valid Solana mint/);
    assert.equal((await call("/api/investigate" + investigateQuery, { headers: auth })).status, 200);
    const refused = await call("/api/investigate" + investigateQuery, { headers: auth });     // 4 sent + 6 reserved > 6
    assert.equal(refused.status, 503);
    assert.ok(Number(refused.headers.get("retry-after")) >= 1);
    assert.equal((await refused.json()).reason, "daily_cap");
  });
});
