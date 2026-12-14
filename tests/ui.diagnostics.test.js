// User-facing pages show data coverage, not internal API accounting. The investigation result itself is unchanged:
// these tests run real investigations, check that the operational detail is still in the result, and check the wording
// the browser shows (public/core.js user* helpers, used by public/app.js).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { LIMITS, runInvestigation } from "../lib/investigate.js";
import { userCoverageText, userLimitations, userText } from "../public/core.js";
import { RANGE, T0, fakeCg, httpError, pool, snapshot, tradeRow } from "./fixtures.js";

const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
// The kinds of message that must not reach a page.
const INTERNAL = /API[- ]calls?\b|provider[- ]calls?|\d+ slices?|slices?:|time slices? \(|not started|retried|rate-limited|Stopped:|stopped:|budget|credits?\b|\bcap of\b/i;

/** A partial investigation like the reported one: the call budget runs out with records in a few seconds of a 7-day window. */
async function partialInvestigation() {
  const page = [0, 1, 2].map(i => tradeRow({ n: i + 1, at: RANGE.to - i * 1000 }));
  const cg = fakeCg({ forever: true, trades: [page] });
  let call = 0;
  const wrapped = async p => { const r = await cg(p); if (/trades\/range/.test(p)) { call++; r.data = r.data.map((x, i) => ({ ...x, id: x.id + "_p" + call + "_" + i })); } return r; };
  return runInvestigation({ cg: wrapped, snapshot: snapshot([pool({ dex: "raydium" })]), range: RANGE, limits: { ...LIMITS, tradeMaxPages: 3, tradePageSize: 3 }, now: T0 });
}

test("the investigation result still carries every operational detail (nothing removed server-side)", async () => {
  const inv = await partialInvestigation();
  assert.equal(inv.trades_meta.status, "partial_cap");
  assert.ok(inv.trades_meta.retrieval.calls >= 1);
  assert.ok(inv.trades_meta.retrieval.slices);
  assert.ok(inv.provider_calls.total >= 1);
  assert.match(inv.trades_meta.coverage_text, /API-call budget of 3 calls/);
  assert.ok(inv.limitations.some(l => /^Retrieval used \d+ API call/.test(l)));
});

test("partial data: the page text keeps records, % covered, observed span, gaps and the 'retrieved only' statement, without API accounting", async () => {
  const inv = await partialInvestigation();
  const t = userCoverageText(inv.trades_meta);
  assert.doesNotMatch(t, INTERNAL);
  assert.match(t, /^9 trade records retrieved\./);
  assert.match(t, /before the whole period was covered/);
  assert.match(t, /\d+(\.\d)?% of the requested 7\.0 days period is covered|<0\.1% of the requested 7\.0 days period is covered/);
  assert.match(t, /\d+ uncovered gaps?/);
  const fmt = iso => iso.replace("T", " ").replace(/\.\d+Z$/, "Z");
  assert.ok(t.includes(`Observed records span ${fmt(inv.trades_meta.observed.earliest)} to ${fmt(inv.trades_meta.observed.latest)}.`), "the actual observed span");
  assert.match(t, /Statistics describe only the retrieved records\./);
  assert.equal(inv.trades_meta.is_partial, true, "the partial flag that drives the warning banner is unchanged");
});

test("partial data: the coverage finding still says partial, in user terms", async () => {
  const inv = await partialInvestigation();
  const f = inv.findings.find(x => x.code === "TRADE_COVERAGE_PARTIAL");
  const shown = userText(f.text, inv.trades_meta);
  assert.match(shown, /^Trade coverage is partial\./);
  assert.match(shown, /9 trade records retrieved/);
  assert.match(shown, /must not be read as activity for the whole period/);
  assert.doesNotMatch(shown, INTERNAL);
});

test("limitations: the retrieval-accounting line is left out, every coverage and evidence disclosure is kept", async () => {
  const inv = await partialInvestigation();
  const shown = userLimitations(inv.limitations, inv.trades_meta);
  assert.equal(shown.length, inv.limitations.length - 1, "exactly one line (the API-call accounting) is left out");
  for (const l of shown) assert.doesNotMatch(l, INTERNAL, l);
  assert.ok(shown.some(l => /limited to PumpSwap, Meteora DAMM v2 pools/.test(l)), "unsupported-DEX disclosure kept");
  assert.ok(shown.some(l => /^Trade coverage: 9 trade records retrieved/.test(l)));
  assert.ok(shown.some(l => /part\(s\) of the requested period were not retrieved/.test(l)), "gap disclosure kept");
  assert.ok(shown.some(l => /describe only the retrieved records/.test(l)), "partial-statistics disclosure kept");
  assert.ok(shown.some(l => /Retrieval runs within fixed per-investigation limits; when a limit is reached the dataset is marked partial/.test(l)));
  assert.ok(shown.some(l => /Anomalous trades/.test(l)));
  assert.ok(shown.some(l => /not proof of beneficial ownership/.test(l)));
});

test("complete, empty and failed retrievals read correctly", async () => {
  const rows = Array.from({ length: 5 }, (_, i) => tradeRow({ n: i + 1, at: RANGE.to - 1000 - i * 1000 }));
  const complete = await runInvestigation({ cg: fakeCg({ trades: [rows] }), snapshot: snapshot(), range: RANGE, limits: LIMITS, now: T0 });
  assert.equal(userCoverageText(complete.trades_meta), "5 trade records retrieved; the full requested 7.0 days period is covered.");
  const empty = await runInvestigation({ cg: fakeCg({ trades: [[]] }), snapshot: snapshot(), range: RANGE, limits: LIMITS, now: T0 });
  assert.equal(userCoverageText(empty.trades_meta), "No trade records were returned for the requested 7.0 days period.");
  const failed = await runInvestigation({ cg: fakeCg({ trades: httpError(401, "Invalid API key") }), snapshot: snapshot(), range: RANGE, limits: LIMITS, now: T0 });
  assert.match(userCoverageText(failed.trades_meta), /^Trade retrieval failed and no records were retrieved/);
  assert.equal(userCoverageText(null), "Trade coverage unknown.");
});

test("a 'complete' status without full coverage is never shown as complete", () => {
  const t = userCoverageText({ status: "complete", in_period_count: 3, requested_period: { from: "2026-12-01T00:00:00Z", to: "2026-12-01T01:00:00Z" }, observed: {}, coverage: { fraction: 0.5, fully_covered: false, covered_seconds: 1800, gap_count: 1 } });
  assert.match(t, /50\.0% of the requested 60 minutes period is covered/);
  assert.doesNotMatch(t, /full requested/);
});

test("other partial reasons keep their evidence meaning", () => {
  const base = { in_period_count: 10, requested_period: { from: "2026-12-01T00:00:00Z", to: "2026-12-01T01:00:00Z" }, observed: { earliest: "2026-12-01T00:30:00Z", latest: "2026-12-01T01:00:00Z" }, coverage: { fraction: 0.5, fully_covered: false, covered_seconds: 1800, gap_count: 2 } };
  assert.match(userCoverageText({ ...base, status: "partial_error", stop_reason: "provider_bounds_violation" }), /provider returned records outside the requested bounds/);
  assert.match(userCoverageText({ ...base, status: "partial_error", stop_reason: "slice_errors" }), /because of a provider error/);
  const timed = userCoverageText({ ...base, status: "partial_time", stop_reason: "time_budget" });
  assert.match(timed, /at a retrieval limit before the whole period was covered: 50\.0% .* with 2 uncovered gaps/);
  for (const s of ["partial_error", "partial_time", "partial_cap"]) assert.doesNotMatch(userCoverageText({ ...base, status: s, stop_reason: "call_budget" }), INTERNAL);
});

test("budget and credit wording in pool errors and limitations is shown in user terms; liquidity facts are kept", () => {
  const cases = [
    ["Not queried: the per-investigation provider-call budget was exhausted.", "Not queried: an application limit was reached."],
    ["The Helius call budget of this investigation was reached.", "An application limit was reached."],
    ["The Helius credit budget of this investigation was reached.", "An application limit was reached."],
    ["The daily Helius credit cap of this server was reached.", "A daily application limit was reached."],
    ["Stopped after 4 scan pages (page limit); older transactions in the period were not scanned.", "Stopped at an application limit; older transactions in the period were not scanned."],
    ["Trade retrieval error: retrieval budget reached: call_budget", "Trade retrieval error: a retrieval limit was reached"]
  ];
  for (const [from, to] of cases) assert.equal(userText(from), to);
  const dlmm = "The Helius scan has no time filter. It is paged newest first, and a pool that stops early (page, call, credit or time limit) is marked incomplete with the oldest point actually scanned.";
  assert.equal(userText(dlmm), "The Helius scan has no time filter. It is paged newest first, and a pool that stops early (an application limit) is marked incomplete with the oldest point actually scanned.");
  const kept = ["Liquidity-event coverage through this integration is limited to PumpSwap, Meteora DAMM v2 pools on Solana. Pools on other DEXs have unavailable LP-event data, which is not evidence that nothing happened.",
    "Meteora DLMM events carry no USD value because no reliable valuation exists for them; USD totals of liquidity events cover only events from other sources.",
    "Pool X has LP-event coverage but was not queried (pool limit of 8).",
    "The investigation hit its hard time limit (55 s) and in-flight requests were cancelled. The results are partial."];
  for (const k of kept) assert.equal(userText(k), k);
  assert.equal(userText("2 time slice(s) stopped because the provider's pagination made no progress (repeated cursor or empty page with a cursor)."), "Part of the period stopped early because the provider's pagination made no progress.");
});

test("app.js: pages no longer render API-call, slice, provider-call or credit accounting", () => {
  assert.ok(!/function retrievalLine/.test(app), "the retrieval-accounting line is gone");
  assert.ok(!/inv\.provider_calls|helius_usage|\.retrieval\b|tm\.retrieval/.test(app), "no page reads the accounting fields");
  assert.ok(!/esc\(tm\.coverage_text\)|\$\{tm\.coverage_text\}/.test(app), "coverage is shown through the user wording");
  assert.ok(!/esc\(f\.text\)|\$\{f\.text\}/.test(app), "findings are shown through the user wording");
  assert.ok(!/inv\.limitations \|\| \[\]\)\.(map|forEach)/.test(app), "limitations are shown through the user wording");
  assert.match(app, /tm\.is_partial \? "Partial trade data\. " : "Trade coverage\. "/, "the partial-data warning is still shown");
  assert.match(app, /Narrowing the period may improve coverage but does not guarantee complete retrieval\./);
  assert.match(app, /Statistics from \$\{s\.trade_count\.toLocaleString\(\)\} retrieved records/, "record count statement kept");
});

test("the JSON download is the user version of the investigation; the in-memory result keeps the full diagnostics", () => {
  assert.match(app, /JSON\.stringify\(exportPayload\(state\.inv\)/, "the download serialises exportPayload(state.inv)");
  const body = app.slice(app.indexOf("function exportPayload"), app.indexOf("\n}\n", app.indexOf("function exportPayload")));
  assert.match(body, /\n\s*\.\.\.userInvestigation\(inv\)\n/, "exportPayload spreads userInvestigation(inv), which leaves out the request accounting");
  // The rendered download itself is checked in tests/ui.pages.test.js.
});
