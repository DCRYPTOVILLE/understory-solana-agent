// Helius client with its OWN request gate and usage accounting, independent of the CoinGecko gate, call budget and usage cap.
//
//   createHeliusUsage()   process-wide counters (per UTC day) and the daily credit cap.
//   createHeliusClient()  the single function that sends a request to Helius. The API key lives only in this closure:
//                         it is sent in the `x-api-key` header (never in a URL) and scrubbed from every error message.
//   client.newSession()   one investigation's budget: a call ceiling, a credit ceiling and one AbortSignal, built on
//                         createCallBudget (lib/callbudget.js) so retries, 429s and cancellation are accounted exactly
//                         like the CoinGecko calls, but in a separate ledger.
//
// Credits: a Parsed Events scan reports `scan.creditsCharged`; those are recorded as charged. An RPC call is recorded as
// an ESTIMATE of 1 credit (the response does not report it). Both are shown separately.
import { createCallBudget } from "./callbudget.js";
import { BudgetStop } from "./retrieval.js";
import { createRequestGate } from "./gate.js";

export const HELIUS_BASE_URL = "https://mainnet.helius-rpc.com";
export const HELIUS_DEFAULTS = Object.freeze({
  minGapMs: 150,            // about 6 requests per second; the Free plan allows 10
  dailyCreditCap: 20000,    // per UTC day for the whole process (Free plan: 1,000,000 credits per month)
  timeoutMs: 30000,
  maxCallsPerInvestigation: 24,
  maxCreditsPerInvestigation: 500
});

const utcDay = ms => new Date(ms).toISOString().slice(0, 10);

export function createHeliusUsage({ dailyCreditCap = HELIUS_DEFAULTS.dailyCreditCap, now = Date.now } = {}) {
  let day = utcDay(now());
  let d = fresh();
  function fresh() { return { calls: 0, credits_charged: 0, credits_estimated: 0, rate_limited: 0, errors: 0, by_kind: {} }; }
  const roll = () => { const today = utcDay(now()); if (today !== day) { day = today; d = fresh(); } };
  return {
    dailyCreditCap,
    /** Refuses (without counting) once today's credits have reached the cap. */
    beforeSend() {
      roll();
      if (dailyCreditCap > 0 && d.credits_charged + d.credits_estimated >= dailyCreditCap) throw new BudgetStop("helius_daily_cap");
    },
    recordSend(kind) { roll(); d.calls++; d.by_kind[kind] = (d.by_kind[kind] || 0) + 1; },
    recordResult({ charged = 0, estimated = 0, status = null, failed = false } = {}) {
      roll();
      d.credits_charged += charged; d.credits_estimated += estimated;
      if (status === 429) d.rate_limited++;
      if (failed) d.errors++;
    },
    capReached() { roll(); return dailyCreditCap > 0 && d.credits_charged + d.credits_estimated >= dailyCreditCap; },
    snapshot() { roll(); return { day, daily_credit_cap: dailyCreditCap, ...d, by_kind: { ...d.by_kind } }; }
  };
}

const parseRetryAfter = v => {
  if (!v) return null;
  const s = Number(v);
  if (Number.isFinite(s)) return Math.max(0, Math.round(s * 1000));
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.max(0, t - Date.now()) : null;
};

/**
 * @param apiKey   the Helius key (server-side only). When empty the client reports `configured: false` and refuses to send.
 * @param fetchImpl injectable for tests.
 */
export function createHeliusClient({
  apiKey, baseUrl = HELIUS_BASE_URL, fetchImpl = globalThis.fetch, gate = createRequestGate({ minGapMs: HELIUS_DEFAULTS.minGapMs }),
  usage = createHeliusUsage(), timeoutMs = HELIUS_DEFAULTS.timeoutMs, now = Date.now, retry = { maxRetries: 2, baseMs: 400 },
  maxCallsPerInvestigation = HELIUS_DEFAULTS.maxCallsPerInvestigation, maxCreditsPerInvestigation = HELIUS_DEFAULTS.maxCreditsPerInvestigation
} = {}) {
  const key = typeof apiKey === "string" ? apiKey.trim() : "";
  const base = String(baseUrl).replace(/\/$/, "");
  const scrub = text => {
    let s = String(text ?? "");
    if (key.length >= 8) s = s.split(key).join("[redacted]").split(encodeURIComponent(key)).join("[redacted]");
    return s;
  };

  /**
   * One attempt. `req` = { kind: "scan" | "rpc", path, body, deadline? }. Signature matches callWithRetry's provider function.
   * Reports its send point through onSend (after the gate wait), exactly like cg() in server.js.
   */
  async function send(req, { signal, onSend } = {}) {
    if (!key) throw Object.assign(new Error("Helius API key is not configured."), { statusCode: 503 });
    await gate.acquire(signal);
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError");
    if (req.deadline && now() >= req.deadline) throw new BudgetStop("time_budget");
    usage.beforeSend();                       // daily credit cap: throws BudgetStop, counts nothing
    onSend?.();                               // the request leaves the process now: the investigation's budget charges it
    usage.recordSend(req.kind);

    const wait = req.deadline ? Math.max(1000, Math.min(timeoutMs, req.deadline - now())) : timeoutMs;
    const timeout = AbortSignal.timeout(wait);
    let response, text;
    try {
      response = await fetchImpl(base + req.path, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", "x-api-key": key },
        body: JSON.stringify(req.body),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout
      });
      text = await response.text();
    } catch (error) {
      usage.recordResult({ failed: true });
      if (signal?.aborted) throw error;
      if (error?.name === "TimeoutError" && req.deadline && now() >= req.deadline - 50) throw new BudgetStop("time_budget");
      const failure = new Error(error?.name === "TimeoutError" ? "Helius did not respond in time." : "Could not reach Helius.");
      failure.transient = true;
      throw failure;
    }
    let data = null;
    try { data = text ? JSON.parse(text) : {}; } catch { data = null; }

    if (!response.ok) {
      usage.recordResult({ status: response.status, failed: true });     // failed requests are not known to cost credits
      const detail = typeof data?.error === "string" ? data.error : data?.error?.message || data?.message || "";
      const failure = new Error(response.status === 401 || response.status === 403
        ? "Helius rejected the API key."
        : scrub(`Helius request failed (${response.status})${detail ? `: ${String(detail).slice(0, 160)}` : ""}`));
      failure.httpStatus = response.status;
      failure.retryAfterMs = parseRetryAfter(response.headers?.get?.("retry-after"));
      if (response.status === 429) gate.pause(Math.min(30000, failure.retryAfterMs ?? 1000));
      throw failure;
    }
    if (data === null) {
      usage.recordResult({ failed: true });
      const failure = new Error("Helius returned an unreadable response.");
      failure.transient = true;
      throw failure;
    }
    if (req.kind === "rpc" && data?.error) {
      usage.recordResult({ estimated: 1, failed: true });
      throw Object.assign(new Error(scrub(`Helius RPC error: ${String(data.error.message || data.error.code || "unknown").slice(0, 160)}`)), { httpStatus: 502 });
    }
    const charged = Number(data?.scan?.creditsCharged);
    if (req.kind === "scan" && Number.isFinite(charged)) {
      usage.recordResult({ charged });
      req.onCredits?.({ charged });
    } else {
      usage.recordResult({ estimated: 1 });
      req.onCredits?.({ estimated: 1 });
    }
    return data;
  }
  send.reportsSend = true;

  return {
    configured: Boolean(key),
    usage,
    scrub,
    send,
    gateStats: () => gate.stats(),
    /** One investigation's Helius budget. All of its calls, retries included, are charged to this ledger only. */
    newSession({ signal, maxCalls = maxCallsPerInvestigation, maxCredits = maxCreditsPerInvestigation } = {}) {
      const budget = createCallBudget({ cg: send, maxCalls, signal, retry });
      let charged = 0, estimated = 0, dailyCapHit = false;
      return {
        maxCalls, maxCredits, signal,
        /** true once this investigation's credit ceiling is reached: no further call may start */
        creditsExhausted: () => charged + estimated >= maxCredits,
        async call(kind, path, body, { deadline } = {}) {
          if (charged + estimated >= maxCredits) throw new BudgetStop("credit_budget");
          try {
            return await budget.call({ kind, path, body, deadline, onCredits: c => { charged += c.charged || 0; estimated += c.estimated || 0; } }, { kind });
          } catch (e) {
            if (e instanceof BudgetStop && e.reason === "helius_daily_cap") dailyCapHit = true;
            throw e;
          }
        },
        usage() {
          return {
            provider: "Helius", ...budget.usage(),
            credits_charged: charged, credits_estimated: estimated, max_credits: maxCredits,
            daily_cap_reached: dailyCapHit
          };
        }
      };
    }
  };
}
