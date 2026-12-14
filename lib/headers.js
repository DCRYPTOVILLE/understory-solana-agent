// Pure (dependency-free) security-header helpers, shared by the Node server (via lib/security.js) and the Cloudflare Worker
// (worker/index.js), so both send exactly the same policy. This file must not import any Node-only module.

/**
 * Content-Security-Policy for the bundled frontend (verified against public/index.html and public/app.js by reading them):
 * scripts and the stylesheet are same-origin files; generated markup uses inline style attributes (hence 'unsafe-inline' for
 * styles only); the token logo is an https image; the page talks only to its own /api routes.
 */
export const CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data: https:",
  "connect-src 'self'", "font-src 'self'", "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'", "form-action 'self'"
].join("; ");

/** Headers added to every response. CSP_MODE: enforce (default) | report-only | off. */
export function securityHeaders(req, { cspMode = "enforce" } = {}) {
  const h = {
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin"
  };
  if (cspMode === "enforce") h["content-security-policy"] = CSP;
  else if (cspMode === "report-only") h["content-security-policy-report-only"] = CSP;
  // HSTS only makes sense on an HTTPS connection; behind a TLS-terminating proxy that is signalled by X-Forwarded-Proto.
  if (String(req?.headers?.["x-forwarded-proto"] ?? "").split(",")[0].trim() === "https") h["strict-transport-security"] = "max-age=15552000";
  return h;
}
