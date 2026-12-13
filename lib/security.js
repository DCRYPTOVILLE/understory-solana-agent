// Small, dependency-free security helpers for server.js: optional HTTP Basic authentication, response security headers and
// process-level error handling. None of them logs or returns a credential.
import { createHash, timingSafeEqual } from "node:crypto";

const sha256 = s => createHash("sha256").update(String(s)).digest();

/**
 * Optional HTTP Basic authentication from environment variables. Returns null when neither variable is set.
 * A half-configured or weak setup throws, so the server refuses to start instead of silently running unprotected.
 */
export function loadBasicAuth(env = process.env) {
  const user = env.BASIC_AUTH_USER ?? "", pass = env.BASIC_AUTH_PASS ?? "";
  if (!user && !pass) return null;
  if (!user || !pass) throw new Error("BASIC_AUTH_USER and BASIC_AUTH_PASS must both be set (or both left empty).");
  if (user.includes(":")) throw new Error("BASIC_AUTH_USER must not contain a colon.");
  if (pass.length < 12) throw new Error("BASIC_AUTH_PASS must be at least 12 characters long.");
  const wantUser = sha256(user), wantPass = sha256(pass);
  return {
    /** True when the Authorization header carries exactly the configured credentials. Constant-time comparison. */
    verify(header) {
      const m = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(String(header ?? ""));
      let u = "", p = "";
      if (m) {
        const decoded = Buffer.from(m[1], "base64").toString("utf8");
        const i = decoded.indexOf(":");
        if (i >= 0) { u = decoded.slice(0, i); p = decoded.slice(i + 1); }
      }
      const okUser = timingSafeEqual(sha256(u), wantUser);
      const okPass = timingSafeEqual(sha256(p), wantPass);
      return Boolean(m) && okUser && okPass;
    },
    challenge: 'Basic realm="Understory", charset="UTF-8"'
  };
}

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

/**
 * Process-level handlers. A fatal error is logged (redacted) and the process exits non-zero, so the platform restarts it.
 * Nothing is swallowed. SIGTERM/SIGINT close the server gracefully and then exit.
 */
export function installProcessGuards({ proc = process, log = console, redact = x => String(x), getServer = () => null, exit = code => process.exit(code), graceMs = 25_000 } = {}) {
  let fatal = false;
  const die = (kind, err) => {
    if (fatal) return;
    fatal = true;
    log.error(`FATAL ${kind}:`, redact(err?.stack || err));
    log.error("The process will exit; the platform should restart it. In-memory usage counters are lost on restart.");
    exit(1);
  };
  proc.on("uncaughtException", err => die("uncaught exception", err));
  proc.on("unhandledRejection", reason => die("unhandled promise rejection", reason));
  const shutdown = signal => {
    log.log(`${signal} received: no longer accepting connections; exiting when in-flight requests finish (at most ${Math.round(graceMs / 1000)} s).`);
    const timer = setTimeout(() => exit(0), graceMs);
    timer.unref?.();
    const server = getServer();
    if (!server) return exit(0);
    server.close(() => exit(0));
    server.closeIdleConnections?.();
  };
  for (const sig of ["SIGTERM", "SIGINT"]) proc.on(sig, () => shutdown(sig));
}
