// Unit tests of lib/security.js: Basic authentication, security headers, the CSP's fit with the bundled frontend, and
// process-level error handling.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { CSP, installProcessGuards, loadBasicAuth, securityHeaders } from "../lib/security.js";

const basic = (user, pass) => "Basic " + Buffer.from(`${user}:${pass}`).toString("base64");
const PASS = "correct-horse-battery";

/* ------------------------------------------------------------ basic authentication */
test("basic auth: not configured means no authentication", () => {
  assert.equal(loadBasicAuth({}), null);
  assert.equal(loadBasicAuth({ BASIC_AUTH_USER: "", BASIC_AUTH_PASS: "" }), null);
});
test("basic auth: a half-configured or weak setup refuses to start, without echoing the password", () => {
  assert.throws(() => loadBasicAuth({ BASIC_AUTH_USER: "judge" }), /must both be set/);
  assert.throws(() => loadBasicAuth({ BASIC_AUTH_PASS: PASS }), /must both be set/);
  assert.throws(() => loadBasicAuth({ BASIC_AUTH_USER: "a:b", BASIC_AUTH_PASS: PASS }), /colon/);
  try { loadBasicAuth({ BASIC_AUTH_USER: "judge", BASIC_AUTH_PASS: "short-pw" }); assert.fail("must throw"); }
  catch (e) { assert.match(e.message, /at least 12/); assert.ok(!e.message.includes("short-pw")); }
});
test("basic auth: only the exact credentials pass", () => {
  const auth = loadBasicAuth({ BASIC_AUTH_USER: "judge", BASIC_AUTH_PASS: PASS });
  assert.equal(auth.verify(basic("judge", PASS)), true);
  assert.equal(auth.verify(basic("judge", PASS + "x")), false);
  assert.equal(auth.verify(basic("Judge", PASS)), false);
  assert.equal(auth.verify(basic("judge", "")), false);
  assert.equal(auth.verify(basic("", PASS)), false);
  assert.equal(auth.verify(undefined), false);
  assert.equal(auth.verify(""), false);
  assert.equal(auth.verify("Bearer " + PASS), false);
  assert.equal(auth.verify("Basic !!!not-base64!!!"), false);
  assert.equal(auth.verify("Basic " + Buffer.from("nocolon").toString("base64")), false);
  assert.match(auth.challenge, /^Basic realm="Understory"/);
});
test("basic auth: the scheme name is case-insensitive, a password may contain colons and non-ASCII characters", () => {
  const colons = loadBasicAuth({ BASIC_AUTH_USER: "judge", BASIC_AUTH_PASS: "pass:with:colons-123" });
  assert.equal(colons.verify(basic("judge", "pass:with:colons-123")), true);
  assert.equal(colons.verify("basic " + Buffer.from("judge:pass:with:colons-123").toString("base64")), true);
  const utf = loadBasicAuth({ BASIC_AUTH_USER: "jüdge", BASIC_AUTH_PASS: "pässwörd-long-1" });
  assert.equal(utf.verify(basic("jüdge", "pässwörd-long-1")), true);
  assert.equal(utf.verify(basic("judge", "passwoerd-long-1")), false);
});

/* ------------------------------------------------------------ security headers */
test("security headers: the fixed set is always present and the CSP is strict about scripts and framing", () => {
  const h = securityHeaders({ headers: {} });
  assert.equal(h["x-content-type-options"], "nosniff");
  assert.equal(h["x-frame-options"], "DENY");
  assert.equal(h["referrer-policy"], "no-referrer");
  assert.equal(h["cross-origin-opener-policy"], "same-origin");
  assert.match(h["permissions-policy"], /camera=\(\)/);
  assert.equal(h["content-security-policy"], CSP);
  assert.match(CSP, /(^|; )script-src 'self'(;|$)/, "scripts: same-origin files only");
  assert.doesNotMatch(CSP, /script-src[^;]*unsafe/);
  assert.doesNotMatch(CSP, /unsafe-eval/);
  assert.match(CSP, /frame-ancestors 'none'/);
  assert.match(CSP, /object-src 'none'/);
  assert.match(CSP, /connect-src 'self'/);
  assert.equal(h["strict-transport-security"], undefined, "no HSTS on a connection that is not known to be HTTPS");
});
test("security headers: CSP_MODE selects enforcing, report-only or off", () => {
  assert.equal(securityHeaders({ headers: {} }, { cspMode: "report-only" })["content-security-policy-report-only"], CSP);
  assert.equal(securityHeaders({ headers: {} }, { cspMode: "report-only" })["content-security-policy"], undefined);
  const off = securityHeaders({ headers: {} }, { cspMode: "off" });
  assert.equal(off["content-security-policy"], undefined);
  assert.equal(off["content-security-policy-report-only"], undefined);
  assert.equal(off["x-content-type-options"], "nosniff", "the other headers do not depend on the CSP mode");
});
test("security headers: HSTS only when the proxy says the request arrived over HTTPS", () => {
  assert.match(securityHeaders({ headers: { "x-forwarded-proto": "https" } })["strict-transport-security"], /max-age=\d+/);
  assert.match(securityHeaders({ headers: { "x-forwarded-proto": "https, http" } })["strict-transport-security"], /max-age/);
  assert.equal(securityHeaders({ headers: { "x-forwarded-proto": "http" } })["strict-transport-security"], undefined);
});
test("the CSP still fits the bundled frontend: no inline scripts, no inline event handlers, no eval, only same-origin /api calls", () => {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const core = readFileSync(new URL("../public/core.js", import.meta.url), "utf8");
  assert.ok(!/<script(?![^>]*\bsrc=)/i.test(html), "index.html has an inline <script>");
  assert.ok(!/<script[^>]*\bsrc="https?:/i.test(html), "index.html loads a remote script");
  assert.ok(!/<link[^>]*href="https?:/i.test(html), "index.html loads a remote stylesheet or font");
  for (const [name, text] of [["index.html", html], ["app.js", app], ["core.js", core]]) {
    assert.ok(!/\son(click|error|load|change|input|submit|keydown)\s*=/i.test(text), `${name} has an inline event handler attribute`);
    assert.ok(!/\beval\s*\(|new Function\s*\(/.test(text), `${name} uses eval`);
  }
  const fetches = [...app.matchAll(/fetch\(\s*(["'`])([^"'`]+)\1/g)].map(m => m[2]);
  assert.ok(fetches.length >= 1, "the investigation request is still found by this check");
  for (const target of fetches) assert.ok(target.startsWith("/"), `fetch target ${target} is not same-origin`);
});

/* ------------------------------------------------------------ process-level error handling */
function harness(over = {}) {
  const proc = new EventEmitter();
  const logged = [];
  const exits = [];
  const log = { error: (...a) => logged.push(["error", a.join(" ")]), log: (...a) => logged.push(["log", a.join(" ")]) };
  installProcessGuards({ proc, log, redact: s => String(s).split("SECRET-KEY-VALUE").join("[redacted]"), exit: code => exits.push(code), graceMs: 30, ...over });
  return { proc, logged, exits };
}
test("process guards: an uncaught exception is logged with secrets redacted and the process exits non-zero (not swallowed)", () => {
  const { proc, logged, exits } = harness();
  proc.emit("uncaughtException", new Error("boom SECRET-KEY-VALUE"));
  assert.deepEqual(exits, [1]);
  const text = logged.map(l => l[1]).join("\n");
  assert.match(text, /FATAL uncaught exception/);
  assert.match(text, /boom \[redacted\]/);
  assert.ok(!text.includes("SECRET-KEY-VALUE"));
  assert.match(text, /usage counters are lost/i, "the restart consequence is stated");
});
test("process guards: an unhandled rejection (even a non-Error) also exits non-zero, and a second fault does not log or exit twice", () => {
  const { proc, logged, exits } = harness();
  proc.emit("unhandledRejection", "plain string reason");
  proc.emit("uncaughtException", new Error("second"));
  assert.deepEqual(exits, [1]);
  assert.match(logged.map(l => l[1]).join("\n"), /FATAL unhandled promise rejection:.*plain string reason/s);
  assert.ok(!logged.some(l => /second/.test(l[1])));
});
test("process guards: SIGTERM and SIGINT close the server gracefully, then exit 0", () => {
  for (const signal of ["SIGTERM", "SIGINT"]) {
    let closed = 0, idleClosed = 0, closeCallback;
    const server = { close: cb => { closed++; closeCallback = cb; }, closeIdleConnections: () => { idleClosed++; } };
    const { proc, exits, logged } = harness({ getServer: () => server });
    proc.emit(signal);
    assert.equal(closed, 1);
    assert.equal(idleClosed, 1);
    assert.deepEqual(exits, [], "waits for in-flight requests");
    closeCallback();
    assert.deepEqual(exits, [0]);
    assert.match(logged[0][1], new RegExp(signal));
  }
});
test("process guards: a shutdown that cannot finish is ended after the grace period; no server exits at once", async () => {
  const stuck = { close: () => {}, closeIdleConnections: () => {} };
  const a = harness({ getServer: () => stuck, graceMs: 20 });
  a.proc.emit("SIGTERM");
  await new Promise(r => setTimeout(r, 80));
  assert.deepEqual(a.exits, [0]);
  const b = harness({ getServer: () => null });
  b.proc.emit("SIGTERM");
  assert.deepEqual(b.exits, [0]);
});
test("process guards: exactly the four events are handled", () => {
  const { proc } = harness();
  assert.deepEqual(proc.eventNames().sort(), ["SIGINT", "SIGTERM", "uncaughtException", "unhandledRejection"]);
});
