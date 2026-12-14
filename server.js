import http from "node:http";
import { gzipSync } from "node:zlib";
import { readFile } from "node:fs/promises";
import { runInvestigation, parseRange, LIMITS, CLOCK_SKEW_MS } from "./lib/investigate.js";
import { createCallBudget } from "./lib/callbudget.js";
import { createRequestGate } from "./lib/gate.js";
import { superviseWork } from "./lib/supervise.js";
import { resolveClientIp } from "./lib/clientip.js";
import { createUsageCap, UsageCapError } from "./lib/usagecap.js";
import { loadBasicAuth, securityHeaders, installProcessGuards } from "./lib/security.js";
import { createHeliusClient, createHeliusUsage, HELIUS_DEFAULTS } from "./lib/helius.js";

// Hosts inject environment variables directly. Locally, load .env if it exists (never overrides real env vars).
if (typeof process.loadEnvFile === "function") {
  try { process.loadEnvFile(); } catch { /* no .env file: rely on the real environment */ }
}

const PORT = Number(process.env.PORT || 3000);
const CG_KEY = process.env.COINGECKO_API_KEY;
// Stop paging trades after this long so the response lands before typical 30-60 s proxy timeouts.
const INVESTIGATE_BUDGET_MS = Math.max(5000, Number(process.env.INVESTIGATE_BUDGET_MS) || 40000);
const envInt = (name, fallback, min, max) => {
  const raw = process.env[name];
  const n = Number(raw);
  return raw !== undefined && raw !== "" && Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : fallback;
};

// Trade-retrieval budgets (see lib/retrieval.js). Concurrency is capped at 5 to stay well inside the provider's rate limit.
const TRADE_LIMITS = {
  ...LIMITS,
  timeBudgetMs: INVESTIGATE_BUDGET_MS,
  maxCalls: envInt("INVESTIGATE_MAX_CALLS", LIMITS.maxCalls, 1, 2000),
  maxRecords: envInt("INVESTIGATE_MAX_RECORDS", LIMITS.maxRecords, 300, 250000),
  concurrency: envInt("INVESTIGATE_CONCURRENCY", LIMITS.concurrency, 1, 5),
  browserMaxTrades: envInt("INVESTIGATE_BROWSER_TRADES", LIMITS.browserMaxTrades, 100, 20000),
  // The process-wide gate (CG_GATE, applied inside cg()) spaces every CoinGecko request. The engine's own gate is off
  // so requests are not delayed twice.
  minCallGapMs: 0
};

// Process-wide request-start gate shared by every investigation and every endpoint. 150 ms is about 400 requests per
// minute, below the documented 500 per minute with margin. This limits the RATE; the per-investigation budget
// (INVESTIGATE_MAX_CALLS) limits the TOTAL calls of one investigation.
const CG_GATE = createRequestGate({ minGapMs: envInt("CG_MIN_CALL_GAP_MS", 150, 0, 5000) });
const CG_CLOCK_SKEW_MS = envInt("CG_CLOCK_SKEW_MS", CLOCK_SKEW_MS, 0, 60000);
// Hard stop for one investigation. Cancellation is propagated to every provider request and retry wait.
const HARD_TIMEOUT_MS = envInt("INVESTIGATE_HARD_TIMEOUT_MS", INVESTIGATE_BUDGET_MS + 15000, 1000, 180000);
const ABORT_GRACE_MS = envInt("INVESTIGATE_ABORT_GRACE_MS", 3000, 0, 30000);
const CG_RETRY = { maxRetries: 2, baseMs: 400 };

// ---- Usage protection (lib/usagecap.js). The daily counter is in memory: a restart resets it (see README, "Usage protection").
// CG_DAILY_CALL_CAP: CoinGecko requests per UTC day for the whole process (0 disables). CG_MONTHLY_RESERVE_CALLS: stop admitting new
// work when the account's remaining monthly credits (read from /key) would fall below this (0 disables the monthly check).
const CG_DAILY_CALL_CAP = envInt("CG_DAILY_CALL_CAP", 5000, 0, 1_000_000_000);
const CG_MONTHLY_RESERVE_CALLS = envInt("CG_MONTHLY_RESERVE_CALLS", 0, 0, 1_000_000_000);
const USAGE = createUsageCap({
  dailyCap: CG_DAILY_CALL_CAP,
  monthlyReserve: CG_MONTHLY_RESERVE_CALLS,
  keyRefreshMs: envInt("CG_KEY_REFRESH_SECONDS", 600, 5, 86400) * 1000,
  keyMaxStaleMs: envInt("CG_KEY_MAX_STALE_SECONDS", 1800, 60, 86400) * 1000,
  fetchKey: () => cg("/key"),                       // goes through cg(): gated, counted by the hard counter, never assumed free
  log: message => console.log(message)
});
// ---- Helius (Meteora DLMM liquidity events, lib/helius.js). Its own gate, call budget and credit cap: independent of CoinGecko.
// HELIUS_API_KEY stays on the server: it is sent in a request header and never appears in a URL, a log line or a response.
// Without the key, Meteora DLMM pools stay "unsupported_dex" and nothing else changes.
const HELIUS_KEY = (process.env.HELIUS_API_KEY || "").trim();
const HELIUS_DAILY_CREDIT_CAP = envInt("HELIUS_DAILY_CREDIT_CAP", HELIUS_DEFAULTS.dailyCreditCap, 0, 1_000_000_000);
const HELIUS = createHeliusClient({
  apiKey: HELIUS_KEY,
  gate: createRequestGate({ minGapMs: envInt("HELIUS_MIN_CALL_GAP_MS", HELIUS_DEFAULTS.minGapMs, 0, 5000) }),
  usage: createHeliusUsage({ dailyCreditCap: HELIUS_DAILY_CREDIT_CAP }),
  maxCallsPerInvestigation: envInt("HELIUS_MAX_CALLS", HELIUS_DEFAULTS.maxCallsPerInvestigation, 1, 200),
  maxCreditsPerInvestigation: envInt("HELIUS_MAX_CREDITS", HELIUS_DEFAULTS.maxCreditsPerInvestigation, 1, 100000)
});
const TOKEN_LOOKUP_CALLS = 12;                      // ceiling of one /api/token request (3 requests plus retries)
const MINT_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const CSP_MODE = ["enforce", "report-only", "off"].includes(process.env.CSP_MODE) ? process.env.CSP_MODE : "enforce";
let BASIC_AUTH = null;
try { BASIC_AUTH = loadBasicAuth(process.env); } catch (error) { console.error("Configuration error:", error.message); process.exit(1); }

// Abuse and memory protection. All limits are per process and in memory.
const MAX_CONCURRENT_INVESTIGATIONS = envInt("INVESTIGATE_MAX_CONCURRENT", 2, 1, 10);
const MEMORY_SOFT_LIMIT_MB = envInt("MEMORY_SOFT_LIMIT_MB", 400, 1, 8192);
const RATE_LIMITS = {
  investigate: envInt("RATE_LIMIT_INVESTIGATE_PER_MIN", 6, 1, 600),
  token: envInt("RATE_LIMIT_TOKEN_PER_MIN", 20, 1, 600)
};
// Client identification for rate limiting (lib/clientip.js). The leftmost X-Forwarded-For entry is client-controlled and
// is never used. By default forwarding headers are ignored. Set TRUSTED_PROXY_HOPS only after verifying how many
// proxies append to X-Forwarded-For in front of this process (CLIENT_IP_DIAGNOSTICS=1 logs what arrives).
const TRUSTED_PROXY_HOPS = envInt("TRUSTED_PROXY_HOPS", 0, 0, 10);
const CLIENT_IP_HEADER = (process.env.CLIENT_IP_HEADER || "").trim().toLowerCase() || null;
let diagnosticsLeft = /^(1|true|yes)$/i.test(process.env.CLIENT_IP_DIAGNOSTICS || "") ? 20 : 0;
if (process.env.TRUST_PROXY) console.warn("TRUST_PROXY is no longer used. Set TRUSTED_PROXY_HOPS (see README).");
if (process.env.RENDER && TRUSTED_PROXY_HOPS === 0 && !CLIENT_IP_HEADER) {
  console.warn("Client IP is not verified for this deployment: every client shares one rate-limit bucket (the proxy's address). Keep the deployment restricted until TRUSTED_PROXY_HOPS is verified (see README).");
}
let activeInvestigations = 0;
const rateBuckets = new Map();

const CG_BASE = (process.env.COINGECKO_BASE_URL || "https://pro-api.coingecko.com/api/v3").replace(/\/$/, "");

function redact(text) {
  let out = String(text ?? "");
  for (const secret of [CG_KEY, HELIUS_KEY]) {
    if (secret && secret.length >= 8) out = out.split(secret).join("[redacted]");
  }
  return out;
}

function clientIp(req) {
  if (diagnosticsLeft > 0) {
    diagnosticsLeft--;
    console.log("client-ip diagnostics:", JSON.stringify({ remote: req.socket?.remoteAddress, xff: req.headers["x-forwarded-for"] ?? null }));
  }
  return resolveClientIp({
    remoteAddress: req.socket?.remoteAddress,
    headers: req.headers,
    trustedHops: TRUSTED_PROXY_HOPS,
    clientIpHeader: CLIENT_IP_HEADER
  }).key;
}

// Fixed one-minute window per client and route. Returns true (and responds) when the client is over its limit.
function rateLimited(req, res, name) {
  const now = Date.now();
  const key = `${name}:${clientIp(req)}`;
  let bucket = rateBuckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + 60000 };
    rateBuckets.set(key, bucket);
  }
  if (rateBuckets.size > 5000) {
    for (const [k, v] of rateBuckets) if (v.resetAt <= now) rateBuckets.delete(k);
    if (rateBuckets.size > 5000) for (const k of [...rateBuckets.keys()].slice(0, 1000)) rateBuckets.delete(k);
  }
  bucket.count++;
  if (bucket.count <= RATE_LIMITS[name]) return false;
  const retry = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
  json(res, 429, { error: `Too many ${name} requests from this client. Try again in ${retry} s.`, retry_after_seconds: retry }, { "retry-after": String(retry) });
  return true;
}

function json(res, status, data, extraHeaders = {}) {
  // Every response passes through redact(): an upstream error message that echoes a credential must never reach a client.
  const body = Buffer.from(redact(JSON.stringify(data)));
  const headers = {
    ...extraHeaders,
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "cache-control": "no-store",
    vary: "accept-encoding"
  };

  if (body.length > 1024 && /\bgzip\b/.test(res.req?.headers?.["accept-encoding"] || "")) {
    const zipped = gzipSync(body);
    res.writeHead(status, { ...headers, "content-encoding": "gzip", "content-length": zipped.length });
    return res.end(zipped);
  }

  res.writeHead(status, { ...headers, "content-length": body.length });
  res.end(body);
}

function errorDetails(error) {
  return {
    message: redact(error?.message || "Unknown error"),
    code: error?.code || null
  };
}

function numeric(value) {
  if (
    value === null ||
    value === undefined ||
    value === "" ||
    typeof value === "boolean"
  ) {
    return null;
  }

  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function rounded(value, digits = 2) {
  return value === null ? null : Number(value.toFixed(digits));
}

function extractRelationshipAddress(relationship) {
  const id = relationship?.data?.id;

  if (typeof id !== "string" || !id.includes("_")) {
    return null;
  }

  return id.slice(id.indexOf("_") + 1) || null;
}

function parseRetryAfter(value) {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000));
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
}

// One attempt against CoinGecko. Retry, backoff and budgets live in lib/retrieval.js (callWithRetry).
async function cg(path, { signal, onSend } = {}) {
  if (!CG_KEY) {
    throw new Error("CoinGecko API key is missing from .env");
  }

  // Every CoinGecko request in this process (snapshot, trades, liquidity, retries) starts here, so the gate covers all of them.
  await CG_GATE.acquire(signal);
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError");
  USAGE.beforeSend();                                      // hard daily limit: refuses (and counts nothing) once the day's cap is reached
  onSend?.();                                              // from here on the request really leaves the process: the call budget charges it now
  USAGE.recordSend();                                      // hard counter: this request is counted permanently, whatever happens to it next

  const timeout = AbortSignal.timeout(30000);
  let response;
  let responseText;

  try {
    response = await fetch(CG_BASE + path, {
      headers: {
        accept: "application/json",
        "x-cg-pro-api-key": CG_KEY
      },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout
    });
    responseText = await response.text();
  } catch (error) {
    if (signal?.aborted) throw error;                     // cancelled by the retrieval budget, not a failure
    const failure = new Error(
      error?.name === "TimeoutError" ? "CoinGecko did not respond in time." : "Could not reach CoinGecko."
    );
    failure.transient = true;
    throw failure;
  }

  let data;

  try {
    data = responseText ? JSON.parse(responseText) : {};
  } catch {
    data = null;
  }

  if (!response.ok) {
    const failure = new Error(
      data?.status?.error_message ||
      data?.error ||
      `CoinGecko request failed (${response.status})`
    );
    failure.httpStatus = response.status;
    failure.retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
    if (response.status === 429) CG_GATE.pause(Math.min(30000, failure.retryAfterMs ?? 1000));
    throw failure;
  }

  if (data === null) {
    const failure = new Error("CoinGecko returned an unreadable response.");
    failure.transient = true;
    throw failure;
  }

  return data;
}


cg.reportsSend = true;   // cg() reports its send point through onSend, after the gate wait

function analyzePools(poolRows, searchedMint) {
  const poolResults = [];
  const names = new Map();

  for (let index = 0; index < poolRows.length; index++) {
    const pool = poolRows[index];
    const flags = [];

    const liquidity = numeric(pool.liquidity_usd);
    const volume = numeric(pool.volume_24h_usd);

    const ratio =
      liquidity !== null && volume !== null && volume > 0
        ? liquidity / volume
        : null;

    const baseMint = pool.base_token_mint || null;
    const quoteMint = pool.quote_token_mint || null;

    if (!baseMint || !quoteMint) {
      flags.push({
        code: "POOL_TOKEN_IDENTITY_INCOMPLETE",
        explanation:
          "One or both token mint addresses are missing from the returned pool data."
      });
    }

    if (
      searchedMint &&
      baseMint !== searchedMint &&
      quoteMint !== searchedMint
    ) {
      flags.push({
        code: "SEARCHED_TOKEN_NOT_IDENTIFIED",
        explanation:
          "Neither returned pool token mint matches the searched mint address. Pool identity needs further examination."
      });
    }

    const name = String(pool.name || "").trim().toLowerCase();

    if (name) {
      if (!names.has(name)) {
        names.set(name, []);
      }

      names.get(name).push({
        index,
        baseMint,
        quoteMint,
        poolAddress: pool.pool_address
      });
    }

    poolResults.push({
      pool_index: index,
      pool_name: pool.name,
      pool_address: pool.pool_address,
      dex: pool.dex,
      liquidity_to_volume_ratio: rounded(ratio),
      flags
    });
  }

  const identityChecks = [];

  for (const [name, rows] of names.entries()) {
    if (rows.length < 2) continue;

    const distinctBaseMints = new Set(
      rows.map(row => row.baseMint).filter(Boolean)
    );

    if (distinctBaseMints.size > 1) {
      identityChecks.push({
        displayed_pool_name: name,
        pools_with_this_name: rows.length,
        distinct_base_mint_count: distinctBaseMints.size,
        finding:
          "Pools sharing this displayed name have different base token mint addresses. A shared name does not establish that they represent the same asset."
      });
    }
  }

  const flaggedPools = poolResults.filter(
    row => row.flags.length > 0
  );

  return {
    method:
      "Deterministic analysis of CoinGecko-reported pool fields. Liquidity-to-volume ratios are calculations, not risk scores. No independent onchain verification is performed.",
    summary: {
      pools_analyzed: poolResults.length,
      flagged_pools: flaggedPools.length,
      repeated_name_identity_checks: identityChecks.length
    },
    pool_results: poolResults,
    identity_checks: identityChecks
  };
}

function mapPool(row, searchedMint, symbols = new Map()) {
  const attributes = row?.attributes || {};
  const relationships = row?.relationships || {};

  const baseMint = extractRelationshipAddress(
    relationships.base_token
  );

  const quoteMint = extractRelationshipAddress(
    relationships.quote_token
  );

  const poolAddress = attributes.address || null;

  const dex =
    relationships.dex?.data?.id ||
    attributes.dex_name ||
    null;

  let searchedTokenRole = "Not identified";

  if (baseMint === searchedMint) {
    searchedTokenRole = "Base token";
  } else if (quoteMint === searchedMint) {
    searchedTokenRole = "Quote token";
  }

  const transactions = attributes.transactions?.h24 || {};
  const volumeObject = attributes.volume_usd || {};
  const changes = attributes.price_change_percentage || {};

  const liquidityRaw = attributes.reserve_in_usd ?? null;
  const volumeRaw = volumeObject.h24 ?? null;

  const liquidity = numeric(liquidityRaw);
  const volume = numeric(volumeRaw);

  const dataQualityNotes = [];

  if (!poolAddress) {
    dataQualityNotes.push("Pool address was not supplied.");
  }

  if (liquidity === null) {
    dataQualityNotes.push(
      "CoinGecko did not supply a usable reserve_in_usd value."
    );
  }

  if (volume === null) {
    dataQualityNotes.push(
      "CoinGecko did not supply a usable 24-hour volume value."
    );
  }

  if (!baseMint || !quoteMint) {
    dataQualityNotes.push(
      "One or both token mint addresses could not be extracted."
    );
  }

  return {
    name: attributes.name || null,
    dex,

    liquidity_usd: liquidity,
    volume_24h_usd: volume,

    price_change_24h: numeric(changes.h24),

    buys_24h: numeric(transactions.buys),
    sells_24h: numeric(transactions.sells),

    unique_buyers_24h: numeric(transactions.buyers),
    unique_sellers_24h: numeric(transactions.sellers),

    unique_traders_24h: null,

    base_token_mint: baseMint,
    quote_token_mint: quoteMint,
    base_token_symbol: symbols.get(baseMint) || null,
    quote_token_symbol: symbols.get(quoteMint) || null,
    searched_token_role: searchedTokenRole,
    pool_created_at: attributes.pool_created_at || null,

    pool_id: row?.id || null,
    pool_address: poolAddress,

    geckoterminal_url: poolAddress
      ? `https://www.geckoterminal.com/solana/pools/${encodeURIComponent(poolAddress)}`
      : null,

    source_fields: {
      reserve_in_usd: liquidityRaw,
      volume_usd_h24: volumeRaw,
      base_token_price_usd:
        attributes.base_token_price_usd ?? null,
      quote_token_price_usd:
        attributes.quote_token_price_usd ?? null
    },

    data_quality_notes: dataQualityNotes
  };
}

async function tokenSnapshot(address, budget) {
  if (
    !address ||
    !MINT_PATTERN.test(address)
  ) {
    const error = new Error("Enter a valid Solana mint address.");
    error.statusCode = 400;
    throw error;
  }

  const encodedAddress = encodeURIComponent(address);

  const paths = [
    `/onchain/networks/solana/tokens/${encodedAddress}/info`,
    `/onchain/networks/solana/tokens/${encodedAddress}/pools?page=1&include=base_token,quote_token,dex`,
    `/onchain/simple/networks/solana/token_price/${encodedAddress}?include_24hr_price_change=true`
  ];

  const results = await Promise.allSettled(
    paths.map(path => budget.call(path, { kind: "snapshot" }))
  );

  if (budget.signal?.aborted) {
    const stopped = new Error("The investigation was stopped at its time limit before the token snapshot finished.");
    stopped.statusCode = 504;
    throw stopped;
  }

  const gaps = {
    token_info:
      results[0].status === "rejected"
        ? errorDetails(results[0].reason)
        : null,

    pools:
      results[1].status === "rejected"
        ? errorDetails(results[1].reason)
        : null,

    price:
      results[2].status === "rejected"
        ? errorDetails(results[2].reason)
        : null
  };

  if (results.every(result => result.status === "rejected")) {
    const reasons = [
      `Token info: ${gaps.token_info?.message || "Unknown error"}`,
      `Pools: ${gaps.pools?.message || "Unknown error"}`,
      `Price: ${gaps.price?.message || "Unknown error"}`
    ].join(" | ");

    const failure = new Error(
      `All CoinGecko requests failed. ${reasons}`
    );
    failure.statusCode = 502;
    throw failure;
  }

  const infoData =
    results[0].status === "fulfilled"
      ? results[0].value
      : {};

  const poolData =
    results[1].status === "fulfilled"
      ? results[1].value
      : {};

  const priceData =
    results[2].status === "fulfilled"
      ? results[2].value
      : {};

  const token = infoData.data?.attributes || {};
  const poolRows = Array.isArray(poolData.data)
    ? poolData.data
    : [];

  const tokenSymbols = new Map();

  for (const item of Array.isArray(poolData.included) ? poolData.included : []) {
    const a = item?.attributes;

    if (item?.type === "token" && a?.address && a?.symbol) {
      tokenSymbols.set(a.address, a.symbol);
    }
  }

  const pools = poolRows.map(row =>
    mapPool(row, address, tokenSymbols)
  );

  const priceAttributes =
    priceData.data?.attributes || {};

  const priceRecord = {
    price:
      priceAttributes.token_prices?.[address] ?? null,

    price_24h_change:
      priceAttributes.h24_price_change_percentage?.[address] ?? null
  };

  const snapshot = {
    mint: address,
    retrieved_at: new Date().toISOString(),

    source: {
      provider: "CoinGecko API / GeckoTerminal onchain data",
      network: "Solana",
      pool_endpoint:
        "/onchain/networks/solana/tokens/{address}/pools",
      pool_fields:
        "reserve_in_usd and volume_usd.h24 are provider-reported values."
    },

    token: {
      name: token.name || null,
      symbol: token.symbol || null,
      image_url: token.image_url || null,
      gt_score: numeric(token.gt_score),
      holders: numeric(token.holders),
      mint_authority: token.mint_authority || "Not supplied",
      freeze_authority: token.freeze_authority || "Not supplied"
    },

    price: {
      price: numeric(priceRecord.price),
      price_24h_change: numeric(priceRecord.price_24h_change)
    },

    pools,
    analysis: analyzePools(pools, address),
    data_gaps: gaps
  };

  return snapshot;
}

/** Reserve CoinGecko calls for one request, or answer 503 with Retry-After and return null. Never reserves for invalid input. */
async function admitOrRefuse(res, address, units, label) {
  if (!address || !MINT_PATTERN.test(address)) {
    const error = new Error("Enter a valid Solana mint address.");
    error.statusCode = 400;
    throw error;
  }
  try {
    return await USAGE.admit(units, { label });
  } catch (error) {
    if (!(error instanceof UsageCapError)) throw error;
    console.warn(`usage: ${label} refused (${error.reason})`);
    json(res, 503, { error: error.message, reason: error.reason, retry_after_seconds: error.retryAfterSeconds }, { "retry-after": String(error.retryAfterSeconds) });
    return null;
  }
}

const server = http.createServer(async (req, res) => {
  try {
    for (const [name, value] of Object.entries(securityHeaders(req, { cspMode: CSP_MODE }))) res.setHeader(name, value);

    const url = new URL(
      req.url,
      `http://${req.headers.host || "localhost"}`
    );

    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, OPTIONS",
        "access-control-allow-headers": "content-type"
      });

      return res.end();
    }

    if (
      req.method === "GET" &&
      url.pathname === "/api/health"
    ) {
      return json(res, 200, {
        status: "ok",
        service: "Understory",
        coingecko_configured: Boolean(CG_KEY)
      });
    }

    // Optional HTTP Basic authentication for everything except the health check (platform health probes carry no credentials).
    if (BASIC_AUTH && !BASIC_AUTH.verify(req.headers.authorization)) {
      return json(res, 401, { error: "Authentication required." }, { "www-authenticate": BASIC_AUTH.challenge });
    }

    if (
      req.method === "GET" &&
      url.pathname === "/api/token"
    ) {
      if (rateLimited(req, res, "token")) return;
      const address = url.searchParams.get("address");
      const reservation = await admitOrRefuse(res, address, TOKEN_LOOKUP_CALLS, "token lookup");
      if (!reservation) return;
      try {
        const snapshot = await USAGE.within(reservation, () => {
          const tokenBudget = createCallBudget({ cg, maxCalls: TOKEN_LOOKUP_CALLS, retry: CG_RETRY });
          return tokenSnapshot(address, tokenBudget);
        });
        return json(res, 200, snapshot);
      } finally {
        reservation.settle();                           // releases only the calls that were reserved but never sent
      }
    }

    if (
      req.method === "GET" &&
      url.pathname === "/api/investigate"
    ) {
      if (rateLimited(req, res, "investigate")) return;
      const address = url.searchParams.get("address");
      const range = parseRange(
        url.searchParams.get("from"),
        url.searchParams.get("to"),
        Date.now(),
        CG_CLOCK_SKEW_MS
      );

      if (process.memoryUsage().rss / 1048576 > MEMORY_SOFT_LIMIT_MB) {
        return json(res, 503, { error: "The server is low on memory. Try again shortly." }, { "retry-after": "15" });
      }

      if (activeInvestigations >= MAX_CONCURRENT_INVESTIGATIONS) {
        return json(res, 503, { error: "The server is busy with other investigations. Try again in a few seconds." }, { "retry-after": "5" });
      }

      // The concurrency slot is taken BEFORE the asynchronous admission below, so concurrent requests cannot all pass the check above.
      activeInvestigations++;
      let reservation = null;
      try {
        reservation = await admitOrRefuse(res, address, TRADE_LIMITS.maxCalls, "investigation");
      } finally {
        if (!reservation) activeInvestigations--;
      }
      if (!reservation) return;

      // lib/supervise.js: one AbortController cancels every provider request and retry wait of this investigation. The
      // concurrency slot and the usage reservation are released only when the underlying work has actually settled, never
      // merely because a timer fired or the client went away. Calls that were sent stay counted; only unsent reservation is released.
      let supervised;
      try {
        supervised = USAGE.within(reservation, () => superviseWork({
          hardTimeoutMs: HARD_TIMEOUT_MS,
          graceMs: ABORT_GRACE_MS,
          onSettled: () => { activeInvestigations--; reservation.settle(); },
          run: async signal => {
            const budget = createCallBudget({ cg, maxCalls: TRADE_LIMITS.maxCalls, signal, retry: CG_RETRY });
            const snapshot = await tokenSnapshot(address, budget);
            return runInvestigation({ cg, snapshot, range, limits: TRADE_LIMITS, budget, signal, helius: HELIUS });
          }
        }));
      } catch (error) {
        activeInvestigations--; reservation.settle();
        throw error;
      }
      const investigation = await supervised.result;
      if (supervised.state.hardStopped) {
        investigation.limitations = [
          ...(investigation.limitations || []),
          `The investigation hit its hard time limit (${Math.round(HARD_TIMEOUT_MS / 1000)} s) and in-flight requests were cancelled. The results are partial.`
        ];
      }
      return json(res, 200, investigation);
    }

    if (
      req.method === "GET" &&
      url.pathname === "/"
    ) {
      const html = await readFile(
        new URL("./public/index.html", import.meta.url)
      );

      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8"
      });

      return res.end(html);
    }

    if (req.method === "GET" && /^\/[\w.-]+\.(js|css|svg|ico|png)$/.test(url.pathname)) {
      const types = { js: "text/javascript", css: "text/css", svg: "image/svg+xml", ico: "image/x-icon", png: "image/png" };
      try {
        const file = await readFile(new URL("./public" + url.pathname, import.meta.url));
        res.writeHead(200, { "content-type": types[url.pathname.split(".").pop()] + "; charset=utf-8" });
        return res.end(file);
      } catch {
        return json(res, 404, { error: "Route not found." });
      }
    }

    return json(res, 404, {
      error: "Route not found."
    });

  } catch (error) {
    console.error("Server error:", redact(error?.stack || error));

    // Deliberate errors (statusCode) and upstream errors (httpStatus) carry safe messages; anything else does not.
    const status = error?.statusCode || (error?.httpStatus ? 502 : 500);
    const expose = Boolean(error?.statusCode || error?.httpStatus);

    return json(res, status, {
      error: expose ? redact(error.message) : "Internal server error."
    });
  }
});

installProcessGuards({ log: console, redact, getServer: () => server });

server.listen(PORT, () => {
  console.log(
    `Understory running at http://localhost:${PORT}`
  );
  console.log(`Usage protection: daily cap ${CG_DAILY_CALL_CAP > 0 ? CG_DAILY_CALL_CAP + " CoinGecko calls per UTC day (in memory: a restart resets it)" : "DISABLED"}; monthly reserve check ${CG_MONTHLY_RESERVE_CALLS > 0 ? "on, reserve " + CG_MONTHLY_RESERVE_CALLS + " calls" : "off"}; basic authentication ${BASIC_AUTH ? "on" : "off"}; CSP ${CSP_MODE}.`);
  console.log(HELIUS.configured
    ? `Helius: Meteora DLMM liquidity events enabled; daily cap ${HELIUS_DAILY_CREDIT_CAP > 0 ? HELIUS_DAILY_CREDIT_CAP + " credits per UTC day (in memory: a restart resets it)" : "DISABLED"}.`
    : "Helius: HELIUS_API_KEY is not set; Meteora DLMM pools are reported as unsupported.");
  if (CG_DAILY_CALL_CAP > 0 && TRADE_LIMITS.maxCalls > CG_DAILY_CALL_CAP) {
    console.warn(`Configuration warning: INVESTIGATE_MAX_CALLS (${TRADE_LIMITS.maxCalls}) is above CG_DAILY_CALL_CAP (${CG_DAILY_CALL_CAP}); every investigation will be refused.`);
  }
  if (process.env.RENDER) {
    const missing = [];
    if (CG_DAILY_CALL_CAP === 0) missing.push("the daily cap is disabled");
    if (CG_MONTHLY_RESERVE_CALLS === 0) missing.push("the monthly reserve check is off (the daily counter alone is lost on every restart)");
    if (!BASIC_AUTH) missing.push("basic authentication is not configured");
    if (missing.length) console.warn(`Deployment warning: ${missing.join("; ")}. See the README section "Usage protection" before exposing this service publicly.`);
  }
});
