// Cloudflare Worker for Understory: serves the frontend (public/, bound as ASSETS) and forwards the three API routes to the
// Node backend (server.js, hosted for example on Render).
//
// WHY A PROXY AND NOT A PORT: the investigation engine needs far more than a Workers Free invocation allows (10 ms CPU,
// 50 subrequests), and its usage protection (daily cap, rate limits) keeps state in one long-lived process. So the engine, the
// CoinGecko key and the usage protection stay on the backend. This Worker holds no CoinGecko key and runs no analysis.
//
// Configuration: the secret BACKEND_URL, the https origin of the backend (for example https://understory.onrender.com).
//   npx wrangler secret put BACKEND_URL
import { securityHeaders } from "../lib/headers.js";

/** The only API routes that are forwarded. The upstream path is taken from this list, never from user input. */
const ROUTES = new Set(["/api/health", "/api/investigate", "/api/token"]);
const UPSTREAM_TIMEOUT_MS = 75_000;       // longer than the backend's own hard time limit (default 55 s) plus its grace period
const MAX_QUERY_LENGTH = 2000;            // a real query is about 200 characters
/** Request headers that are forwarded. Cookies, forwarding headers and everything else are dropped. */
const FORWARD_REQUEST_HEADERS = ["accept", "authorization"];
/** Response headers that are returned to the browser. */
const RETURN_RESPONSE_HEADERS = ["content-type", "content-encoding", "retry-after", "www-authenticate", "cache-control", "vary"];

const json = (status, body, extra = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra } });

/** The backend origin from configuration, or null when it is missing or unsafe (not https, has credentials, has a path). */
export function backendOrigin(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  let u;
  try { u = new URL(value.trim()); } catch { return null; }
  if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash || u.pathname !== "/") return null;
  return u.origin;
}

function withSecurityHeaders(response, url) {
  const out = new Response(response.body, response);
  // This Worker is always reached over the connection the browser used; report it so HSTS is sent on https.
  const policy = securityHeaders({ headers: { "x-forwarded-proto": url.protocol.replace(":", "") } });
  for (const [name, value] of Object.entries(policy)) out.headers.set(name, value);
  return out;
}

async function proxy(request, env, url) {
  if (request.method !== "GET" && request.method !== "HEAD") return json(405, { error: "Method not allowed." }, { allow: "GET, HEAD" });
  if (!ROUTES.has(url.pathname)) return json(404, { error: "Route not found." });
  if (url.search.length > MAX_QUERY_LENGTH) return json(414, { error: "Request is too long." });
  const origin = backendOrigin(env.BACKEND_URL);
  if (!origin) return json(503, { error: "The investigation backend is not configured." });

  const headers = new Headers();
  for (const name of FORWARD_REQUEST_HEADERS) { const v = request.headers.get(name); if (v) headers.set(name, v); }
  let upstream;
  try {
    upstream = await fetch(new Request(origin + url.pathname + url.search, { method: request.method, headers, redirect: "manual", signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) }));
  } catch (error) {
    if (error?.name === "TimeoutError" || error?.name === "AbortError") return json(504, { error: "The investigation backend took too long to answer." });
    return json(502, { error: "The investigation backend could not be reached." });
  }
  const out = new Headers();
  for (const name of RETURN_RESPONSE_HEADERS) { const v = upstream.headers.get(name); if (v) out.set(name, v); }
  if (upstream.status >= 300 && upstream.status < 400) return json(502, { error: "The investigation backend answered with a redirect." });
  return new Response(request.method === "HEAD" ? null : upstream.body, { status: upstream.status, headers: out });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) return withSecurityHeaders(await proxy(request, env, url), url);
    return withSecurityHeaders(await env.ASSETS.fetch(request), url);
  }
};
