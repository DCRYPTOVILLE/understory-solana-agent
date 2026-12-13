// End-to-end tests of the usage protection, Basic authentication and security headers, against a local fake CoinGecko.
// The fake counts every request it receives, so the server's own accounting is checked against what really arrived.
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
const SERVER_JS = fileURLToPath(new URL("../server.js", import.meta.url));

const kindOf = p => /\/info$/.test(p) ? "info" : /\/pools$/.test(p) ? "pools" : /token_price/.test(p) ? "price" : /\/trades\/range$/.test(p) ? "trades" : /liquidity_events$/.test(p) ? "liquidity" : p === "/key" ? "key" : "other";

/** The fake serves one raydium pool (so there are no liquidity calls): an investigation = 3 snapshot calls + 1 trade page. */
async function fakeCoinGecko({ rows = genRows(60, FROM, TO), stall = new Set(), failTrades = false, keyRemaining = 1_000_000, keyMode = "ok" } = {}) {
  const provider = makeProvider(rows);
  const state = { keyRemaining, keyMode };
  const log = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    const kind = kindOf(url.pathname);
    log.push(kind);
    if (stall.has(kind)) return;
    const send = (status, body, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(body)); };
    if (kind === "key") {
      if (state.keyMode === "fail") return send(500, { error: "down" });
      if (state.keyMode === "garbage") return send(200, { hello: "world" });
      return send(200, { plan: "Analyst", monthly_call_credit: 500_000, current_total_monthly_calls: 500_000 - state.keyRemaining, current_remaining_monthly_calls: state.keyRemaining });
    }
    if (kind === "info") return send(200, { data: { attributes: { name: "Test Token", symbol: "TKN", holders: 10 } } });
    if (kind === "pools") {
      return send(200, { data: [{ id: "solana_PoolA", attributes: { address: "PoolA", name: "TKN / SOL", reserve_in_usd: "1000", volume_usd: { h24: "500" }, transactions: { h24: {} }, price_change_percentage: {} },
        relationships: { base_token: { data: { id: "solana_" + MINT } }, quote_token: { data: { id: "solana_" + WSOL } }, dex: { data: { id: "raydium" } } } }], included: [] });
    }
    if (kind === "price") return send(200, { data: { attributes: { token_prices: { [MINT]: "1.5" }, h24_price_change_percentage: {} } } });
    if (kind === "trades") {
      if (failTrades) return send(503, { status: { error_message: "busy" } }, { "retry-after": "0" });
      try { return send(200, await provider(url.pathname + url.search)); } catch (e) { return send(e.httpStatus || 500, { status: { error_message: e.message } }); }
    }
    send(404, {});
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return { server, log, state, stall, port: server.address().port };
}

const baseEnv = (cgPort, port, extra = {}) => ({
  PATH: process.env.PATH, PORT: String(port), COINGECKO_API_KEY: SECRET, OPENAI_API_KEY: AI_SECRET, COINGECKO_BASE_URL: `http://127.0.0.1:${cgPort}`,
  CG_MIN_CALL_GAP_MS: "0", INVESTIGATE_BUDGET_MS: "8000", RATE_LIMIT_INVESTIGATE_PER_MIN: "100", RATE_LIMIT_TOKEN_PER_MIN: "100", ...extra
});
async function startApp(env, cgPort) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, [SERVER_JS], { cwd: mkdtempSync(`${tmpdir()}/understory-usage-`), stdio: ["ignore", "pipe", "pipe"], env: baseEnv(cgPort, port, env) });
  let log = "";
  child.stdout.on("data", d => (log += d)); child.stderr.on("data", d => (log += d));
  for (let i = 0; i < 60; i++) { try { await fetch(`http://127.0.0.1:${port}/api/health`); break; } catch { await sleep(100); } }
  return { base: `http://127.0.0.1:${port}`, stop: () => child.kill(), log: () => log };
}
async function withApp({ cg = {}, env = {} }, fn) {
  const fake = await fakeCoinGecko(cg);
  const app = await startApp(env, fake.port);
  try { await fn(app, fake); } finally { app.stop(); fake.server.closeAllConnections?.(); fake.server.close(); }
}
const tokenUrl = (a = MINT) => `/api/token?address=${a}`;
const bearer = (user, pass) => ({ authorization: "Basic " + Buffer.from(`${user}:${pass}`).toString("base64") });

/* ------------------------------------------------------------ daily reserve and settle */
test("daily cap: reservations are settled to what was really sent, exhaustion answers 503 with Retry-After, and nothing is sent when refused", async () => {
  await withApp({ env: { CG_DAILY_CALL_CAP: "20", INVESTIGATE_MAX_CALLS: "20" } }, async (app, fake) => {
    const first = await fetch(app.base + query());
    assert.equal(first.status, 200);
    const body = await first.json();
    assert.equal(fake.log.length, 4, "3 snapshot calls + 1 trade page reached the provider");
    assert.equal(body.provider_calls.total, 4, "the server's own accounting agrees");
    // the 20 reserved calls were settled down to the 4 sent, so a 12-call token lookup still fits (4 + 12 <= 20) ...
    assert.equal((await fetch(app.base + tokenUrl())).status, 200);
    assert.equal(fake.log.length, 7);
    // ... but a new investigation (7 sent + 20 reserved > 20) does not
    const refused = await fetch(app.base + query());
    assert.equal(refused.status, 503);
    const retry = Number(refused.headers.get("retry-after"));
    assert.ok(Number.isInteger(retry) && retry >= 1 && retry <= 86400, `Retry-After ${retry}`);
    const refusedBody = await refused.json();
    assert.equal(refusedBody.reason, "daily_cap");
    assert.equal(refusedBody.retry_after_seconds, retry);
    assert.match(refusedBody.error, /daily CoinGecko usage limit/);
    assert.equal(fake.log.length, 7, "a refused request sends nothing");
    assert.equal((await fetch(app.base + tokenUrl())).status, 200, "7 sent + 12 reserved still fits");
    assert.equal(fake.log.length, 10);
    const tokenRefused = await fetch(app.base + tokenUrl());
    assert.equal(tokenRefused.status, 503);
    assert.equal((await tokenRefused.json()).reason, "daily_cap");
    assert.equal(fake.log.length, 10);
  });
});
test("daily cap: calls already sent are not refunded when the client leaves and the work is cut short by the hard time limit", async () => {
  await withApp({ cg: { stall: new Set(["trades"]) }, env: { CG_DAILY_CALL_CAP: "23", INVESTIGATE_MAX_CALLS: "20", INVESTIGATE_HARD_TIMEOUT_MS: "1500", INVESTIGATE_ABORT_GRACE_MS: "2000" } }, async (app, fake) => {
    const ac = new AbortController();
    const first = fetch(app.base + query(), { signal: ac.signal }).catch(e => e.name);
    await sleep(500);
    ac.abort();                                                       // the client cancels; the work keeps running until it settles
    assert.equal(await first, "AbortError");
    const during = await fetch(app.base + query());                   // the first reservation is still held
    assert.equal(during.status, 503);
    assert.equal((await during.json()).reason, "daily_cap");
    await sleep(2200);                                                // hard limit (1.5 s) has fired and the work has settled
    assert.equal(fake.log.length, 4, "3 snapshot calls + the stalled trade request were sent, and nothing after the abort");
    const after = await fetch(app.base + query());                    // 4 sent + 20 > 23: the sent calls were NOT refunded
    assert.equal(after.status, 503);
    assert.equal((await after.json()).reason, "daily_cap");
    assert.equal((await fetch(app.base + tokenUrl())).status, 200, "the unsent remainder of the reservation WAS released (4 + 12 <= 23)");
  });
});
test("daily cap: provider failures and their retries are counted as sent calls", async () => {
  await withApp({ cg: { failTrades: true }, env: { CG_DAILY_CALL_CAP: "24", INVESTIGATE_MAX_CALLS: "20" } }, async (app, fake) => {
    const first = await fetch(app.base + query());
    assert.equal(first.status, 200);
    const body = await first.json();
    assert.equal(fake.log.length, 6, "3 snapshot calls + 3 failed trade attempts");
    assert.equal(body.provider_calls.total, 6);
    assert.equal(body.provider_calls.retries, 2);
    const second = await fetch(app.base + query());                   // 6 sent + 20 > 24
    assert.equal(second.status, 503);
    assert.equal((await second.json()).reason, "daily_cap");
  });
});
test("daily cap: an invalid address is rejected before anything is reserved or sent", async () => {
  await withApp({ env: { CG_DAILY_CALL_CAP: "20", INVESTIGATE_MAX_CALLS: "20", CG_MONTHLY_RESERVE_CALLS: "10" }, cg: { keyMode: "fail" } }, async (app, fake) => {
    const bad = await fetch(app.base + "/api/investigate?address=nope");
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /valid Solana mint/);
    assert.equal((await fetch(app.base + "/api/token?address=nope")).status, 400);
    assert.equal(fake.log.length, 0, "no /key read and no other request");
  });
});
test("daily cap: a cap below the investigation budget is reported at startup, and RENDER without protections gets a warning", async () => {
  await withApp({ env: { CG_DAILY_CALL_CAP: "10", INVESTIGATE_MAX_CALLS: "20", RENDER: "true" } }, async app => {
    await sleep(150);
    assert.match(app.log(), /Usage protection: daily cap 10 CoinGecko calls per UTC day \(in memory: a restart resets it\)/);
    assert.match(app.log(), /INVESTIGATE_MAX_CALLS \(20\) is above CG_DAILY_CALL_CAP \(10\)/);
    assert.match(app.log(), /Deployment warning: .*monthly reserve check is off.*basic authentication is not configured/);
    assert.ok(!app.log().includes(SECRET) && !app.log().includes(AI_SECRET), "no secret in the log");
  });
});

/* ------------------------------------------------------------ monthly allowance */
test("monthly reserve: an investigation is admitted while the estimate stays above the reserve, and /key is read once and cached", async () => {
  await withApp({ cg: { keyRemaining: 10_000 }, env: { CG_MONTHLY_RESERVE_CALLS: "9000", INVESTIGATE_MAX_CALLS: "20" } }, async (app, fake) => {
    assert.equal((await fetch(app.base + query())).status, 200);      // 10000 - 1 (/key) - 100 (lag margin) - 20 = 9879 >= 9000
    assert.equal((await fetch(app.base + query())).status, 200);
    assert.equal(fake.log.filter(k => k === "key").length, 1, "the second admission used the cached reading");
  });
});
test("monthly reserve: the reserve is protected: 503 with Retry-After, no work sent", async () => {
  await withApp({ cg: { keyRemaining: 9050 }, env: { CG_MONTHLY_RESERVE_CALLS: "9000", INVESTIGATE_MAX_CALLS: "20" } }, async (app, fake) => {
    const res = await fetch(app.base + query());                      // 9050 - 1 - 100 - 20 = 8929 < 9000
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("retry-after"), "3600");
    const body = await res.json();
    assert.equal(body.reason, "monthly_reserve");
    assert.match(body.error, /protected reserve/);
    assert.deepEqual(fake.log, ["key"], "only the /key read was sent");
    assert.equal((await fetch(app.base + tokenUrl())).status, 503, "token lookups are protected too");
  });
});
test("monthly reserve: /key is counted as a sent call, not assumed free", async () => {
  await withApp({ cg: { keyRemaining: 1_000_000 }, env: { CG_MONTHLY_RESERVE_CALLS: "10", CG_DAILY_CALL_CAP: "20", INVESTIGATE_MAX_CALLS: "20" } }, async (app, fake) => {
    const res = await fetch(app.base + query());                      // 1 (/key) already sent + 20 reserved > 20
    assert.equal(res.status, 503);
    assert.equal((await res.json()).reason, "daily_cap");
    assert.deepEqual(fake.log, ["key"]);
  });
});
test("hard cap: when the day's cap is reached, even an unreserved /key refresh is refused at the send point and never reaches the provider", async () => {
  await withApp({ cg: { keyRemaining: 1_000_000 }, env: { CG_DAILY_CALL_CAP: "5", INVESTIGATE_MAX_CALLS: "4", CG_MONTHLY_RESERVE_CALLS: "10", CG_KEY_REFRESH_SECONDS: "5" } }, async (app, fake) => {
    assert.equal((await fetch(app.base + query())).status, 200);          // 1 (/key) + 3 snapshot + 1 trade page = 5 = the cap
    assert.equal(fake.log.length, 5);
    await sleep(5300);                                                    // the /key reading is now due for a refresh
    const res = await fetch(app.base + query());
    assert.equal(res.status, 503);
    assert.equal((await res.json()).reason, "daily_cap");
    assert.equal(fake.log.length, 5, "the refresh attempt was refused at the send point: the provider never saw a sixth request");
    assert.equal(fake.log.filter(k => k === "key").length, 1);
  });
});
test("monthly reserve: if /key cannot be read the server fails closed, without hammering /key", async () => {
  for (const keyMode of ["fail", "garbage"]) {
    await withApp({ cg: { keyMode }, env: { CG_MONTHLY_RESERVE_CALLS: "9000", INVESTIGATE_MAX_CALLS: "20" } }, async (app, fake) => {
      const res = await fetch(app.base + query());
      assert.equal(res.status, 503, keyMode);
      assert.equal(res.headers.get("retry-after"), "60");
      assert.equal((await res.json()).reason, "monthly_unverified");
      assert.equal((await fetch(app.base + query())).status, 503);
      assert.equal(fake.log.filter(k => k === "key").length, 1, `${keyMode}: the retry back-off prevented a second /key read`);
      assert.ok(!fake.log.includes("trades") && !fake.log.includes("info"));
    });
  }
});
test("monthly reserve: with the check off (the default) /key is never read", async () => {
  await withApp({ cg: { keyMode: "fail" } }, async (app, fake) => {
    assert.equal((await fetch(app.base + query())).status, 200);
    assert.ok(!fake.log.includes("key"));
  });
});

/* ------------------------------------------------------------ basic authentication */
test("basic auth: everything except /api/health requires the configured credentials, and a refused request sends nothing", async () => {
  const env = { BASIC_AUTH_USER: "judge", BASIC_AUTH_PASS: "correct-horse-battery" };
  await withApp({ env }, async (app, fake) => {
    const health = await fetch(app.base + "/api/health");
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: "ok", service: "Understory", ai_configured: true, coingecko_configured: true }, "the health body is unchanged");
    for (const path of ["/", "/app.js", "/api/investigate?address=" + MINT, "/api/token?address=" + MINT]) {
      const res = await fetch(app.base + path);
      assert.equal(res.status, 401, path);
      assert.match(res.headers.get("www-authenticate"), /^Basic realm="Understory"/);
    }
    assert.equal((await fetch(app.base + "/api/ask", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question: "hi", snapshot_id: "x" }) })).status, 401);
    assert.equal((await fetch(app.base + query(), { headers: bearer("judge", "wrong-password-123") })).status, 401);
    assert.equal((await fetch(app.base + query(), { headers: bearer("intruder", "correct-horse-battery") })).status, 401);
    assert.equal(fake.log.length, 0, "no CoinGecko request was made for any refused request");
    assert.equal((await fetch(app.base + "/", { headers: bearer("judge", "correct-horse-battery") })).status, 200);
    assert.equal((await fetch(app.base + query(), { headers: bearer("judge", "correct-horse-battery") })).status, 200);
    assert.ok(fake.log.length > 0);
  });
});
test("basic auth: a half-configured or weak setup stops the server from starting, and the log never contains the password", async () => {
  for (const [env, pattern] of [
    [{ BASIC_AUTH_USER: "judge" }, /must both be set/],
    [{ BASIC_AUTH_USER: "judge", BASIC_AUTH_PASS: "weakpass" }, /at least 12/]
  ]) {
    const fake = await fakeCoinGecko();
    const child = spawn(process.execPath, [SERVER_JS], { cwd: mkdtempSync(`${tmpdir()}/understory-usage-`), stdio: ["ignore", "pipe", "pipe"], env: baseEnv(fake.port, 20000 + Math.floor(Math.random() * 20000), env) });
    let out = "";
    child.stdout.on("data", d => (out += d)); child.stderr.on("data", d => (out += d));
    const code = await new Promise(resolve => { const t = setTimeout(() => { child.kill(); resolve("timeout"); }, 8000); child.on("close", c => { clearTimeout(t); resolve(c); }); });
    fake.server.close();
    assert.equal(code, 1, out);
    assert.match(out, pattern);
    assert.ok(!out.includes("weakpass"));
  }
});

/* ------------------------------------------------------------ security headers */
test("security headers are on every kind of response, including errors and authentication failures", async () => {
  await withApp({ env: { BASIC_AUTH_USER: "judge", BASIC_AUTH_PASS: "correct-horse-battery" } }, async app => {
    const auth = bearer("judge", "correct-horse-battery");
    const responses = [
      await fetch(app.base + "/api/health"),                          // JSON, unauthenticated route
      await fetch(app.base + "/", { headers: auth }),                 // HTML
      await fetch(app.base + "/styles.css", { headers: auth }),      // static file
      await fetch(app.base + "/api/missing", { headers: auth }),      // 404 JSON
      await fetch(app.base + "/api/investigate?address=nope", { headers: auth }),   // 400 JSON
      await fetch(app.base + "/"),                                    // 401
      await fetch(app.base + "/", { method: "OPTIONS" })              // preflight
    ];
    for (const res of responses) {
      assert.equal(res.headers.get("x-content-type-options"), "nosniff", res.url);
      assert.equal(res.headers.get("x-frame-options"), "DENY");
      assert.equal(res.headers.get("referrer-policy"), "no-referrer");
      assert.match(res.headers.get("content-security-policy"), /default-src 'self'/);
      assert.match(res.headers.get("content-security-policy"), /frame-ancestors 'none'/);
      assert.equal(res.headers.get("strict-transport-security"), null, "no HSTS without X-Forwarded-Proto: https");
    }
    const behindTls = await fetch(app.base + "/api/health", { headers: { "x-forwarded-proto": "https" } });
    assert.match(behindTls.headers.get("strict-transport-security"), /max-age=/);
  });
});
test("CSP_MODE switches the policy between enforcing, report-only and off", async () => {
  for (const [mode, enforce, report] of [["report-only", false, true], ["off", false, false], ["enforce", true, false], ["nonsense", true, false]]) {
    await withApp({ env: { CSP_MODE: mode } }, async app => {
      const res = await fetch(app.base + "/api/health");
      assert.equal(Boolean(res.headers.get("content-security-policy")), enforce, mode);
      assert.equal(Boolean(res.headers.get("content-security-policy-report-only")), report, mode);
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    });
  }
});
