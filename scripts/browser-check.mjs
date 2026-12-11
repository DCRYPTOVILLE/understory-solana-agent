// End-to-end browser check using Microsoft Edge/Chrome over the DevTools protocol (no extra dependencies).
// Usage: node scripts/browser-check.mjs   (server must be running on http://localhost:3000)
// Writes screenshots to docs/screenshots/ and prints PASS/FAIL lines. Never reads or prints credentials.
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync, mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BROWSER = [process.env.BROWSER_PATH, "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe", "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe", "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"].find(p => p && existsSync(p));
if (!BROWSER) { console.error("No Edge/Chrome found. Set BROWSER_PATH."); process.exit(2); }
const APP = "http://localhost:3000/";
const PORT = 9333;
const MINT = "So11111111111111111111111111111111111111112";
const shots = join(process.cwd(), "docs", "screenshots");
mkdirSync(shots, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, extra = "") => { console.log((ok ? "PASS " : "FAIL ") + name + (extra ? "  " + extra : "")); if (!ok) fails++; };

const proc = spawn(BROWSER, ["--headless=new", "--disable-gpu", `--remote-debugging-port=${PORT}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "us-"))}`, "--no-first-run", "--window-size=1280,900", "about:blank"], { stdio: "ignore" });
let targets;
for (let i = 0; i < 50; i++) { try { targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json(); if (targets.length) break; } catch { /* starting */ } await sleep(200); }
const page = targets.find(t => t.type === "page");
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener("open", r));
let id = 0; const pending = new Map(); const consoleErrors = [];
ws.addEventListener("message", ev => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  if (m.method === "Runtime.exceptionThrown") consoleErrors.push("exception: " + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
  if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") consoleErrors.push("console.error: " + m.params.args.map(a => a.value ?? a.description).join(" "));
  if (m.method === "Log.entryAdded" && m.params.entry.level === "error" && !/favicon|\/api\/ask/.test(m.params.entry.url || "")) consoleErrors.push("log: " + m.params.entry.text + " " + (m.params.entry.url || ""));
});
const send = (method, params = {}) => new Promise(res => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async expr => { const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }); if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || "eval failed"); return r.result.result.value; };
const until = async (expr, ms = 120000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await ev(expr)) return true; await sleep(300); } return false; };
const shot = async name => { const r = await send("Page.captureScreenshot", { format: "png" }); writeFileSync(join(shots, name), Buffer.from(r.result.data, "base64")); };
const go = async hash => { await ev(`location.hash = ${JSON.stringify(hash)}`); await sleep(250); };
const viewport = (w, h, mobile) => send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile });

await send("Runtime.enable"); await send("Page.enable"); await send("Log.enable");
await send("Browser.grantPermissions", { permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] }).catch(() => {});

/* ---- desktop ---- */
await viewport(1280, 900, false);
await send("Page.navigate", { url: APP });
await until("document.readyState === 'complete' && !!window.__understory");
check("frontend loads", await ev("!!document.querySelector('h1') && document.title.includes('Understory')"));
check("attribution visible on dashboard", await ev("document.querySelector('.attrib')?.textContent.includes('GeckoTerminal') && !!document.querySelector('.attrib a[href*=\"geckoterminal.com\"]')"));
check("footer disclaims endorsement", await ev("document.querySelector('.foot')?.textContent.includes('Not endorsed by CoinGecko')"));
await shot("01-dashboard.png");

// navigation items
const routes = ["dashboard", "token", "liquidity", "sells", "timeline", "report", "methodology"];
for (const r of routes) {
  await go("#/" + r);
  const ok = await ev(`document.querySelector('.nav a.active')?.dataset.route === ${JSON.stringify(r)} && document.querySelector('#main').innerText.length > 40`);
  check(`nav (no investigation): ${r}`, ok);
}
// empty states
await go("#/liquidity"); check("empty state shown without investigation", await ev("document.querySelector('.empty h2')?.textContent.includes('No investigation loaded')"));

// invalid input
await go("#/dashboard");
await ev(`(() => { document.querySelector('#mintInput').value = 'not-a-mint'; document.querySelector('#searchForm').requestSubmit(); })()`);
await sleep(300);
check("invalid address rejected with error state", await ev("document.querySelector('.note.err')?.textContent.includes('valid Solana')"));

// search flow (24h period)
await ev(`document.querySelector('[data-preset="24h"]').click()`);
await ev(`(() => { document.querySelector('#mintInput').value = ${JSON.stringify(MINT)}; document.querySelector('#searchForm').requestSubmit(); })()`);
await sleep(500);
check("loading state shown", await ev("!!document.querySelector('.loading .spin') && document.querySelector('#steps')?.children.length === 5"));
const done = await until("window.__understory.state.loading === false && !!window.__understory.state.inv || !!window.__understory.state.error");
check("investigation completes", done && await ev("!!window.__understory.state.inv"), await ev("window.__understory.state.error || ''"));
const inv = await ev("JSON.parse(JSON.stringify(window.__understory.state.inv))");
check("route moved to token view", await ev("location.hash === '#/token'"));
check("token view lists pools with LP status", await ev("document.querySelectorAll('#main table tbody tr').length > 0 && document.querySelector('#main').innerText.includes('UNSUPPORTED DEX')"));
check("price attribution near price data", await ev("document.querySelector('#main').innerText.includes('Price data by CoinGecko')"));
check("top status says retrieved, not totals", await ev("/retrieved: \\d+ LP events, [\\d,]+ swap records/.test(document.querySelector('#topStatus').textContent)"));
if (inv.trades_meta.is_partial) check("top status flags partial window", await ev("document.querySelector('#topStatus').textContent.includes('partial window')"));
await shot("02-token.png");

for (const r of routes.slice(1)) {
  await go("#/" + r);
  const ok = await ev(`document.querySelector('.nav a.active')?.dataset.route === ${JSON.stringify(r)} && !document.querySelector('#main').innerText.includes('could not be displayed') && document.querySelector('#main').innerText.length > 100`);
  check(`view renders with data: ${r}`, ok);
  if (r !== "methodology") check(`requested period + coverage shown: ${r}`, await ev(`document.querySelector('#main').innerText.includes('Requested period') && document.querySelector('#main').innerText.includes('trade records retrieved')`) || r === "token");
}

// sells page
await go("#/sells");
check("sell-flow page shows retrieval accounting (calls, slices, analysed vs returned)", await ev("(() => { const t = document.querySelector('#main').innerText; return t.includes('Retrieval:') && /slices:/.test(t) && /analysed/.test(t) && /stopped:/.test(t); })()"));
check("sell-flow page states measured coverage of the requested period", await ev("/% of the requested .* period is covered|full requested .* period is covered/.test(document.querySelector('#main').innerText)"));
if (inv.trades_meta.is_partial) {
  check("sell-flow page shows partial warning with real numbers", await ev(`(() => { const t = document.querySelector('#main').innerText; return t.includes('Partial trade data') && t.includes('Statistics from') && t.includes('retrieved records'); })()`));
  check("chart axis labelled as observed interval", await ev("document.querySelector('#main').innerText.includes('observed trade interval only')"));
}
await shot("03-sell-flow.png");

// liquidity page + filters
await go("#/liquidity");
check("liquidity page has pool coverage table", await ev("document.querySelector('#main').textContent.includes('Pool coverage')"));
check("combined USD label present", inv.liquidity.events.length === 0 || await ev("document.querySelector('#main').textContent.includes('Combined USD (both assets)')"));
if (inv.liquidity.events.length) {
  const n0 = await ev("document.querySelectorAll('tr.row').length");
  await ev("document.querySelector('[data-lqkind=\"remove\"]').click()");
  const nRem = await ev("document.querySelectorAll('tr.row.remove').length");
  const nAdd = await ev("document.querySelectorAll('tr.row.add').length");
  check("filter: removals only", nAdd === 0 && nRem === inv.liquidity.events.filter(e => e.category === "LP_REMOVE").length, `rows ${n0} -> ${nRem}`);
  await ev("document.querySelector('[data-lqkind=\"all\"]').click()");
  await ev("document.querySelector('tr.row').click()");
  check("row expands with both assets and transaction link", await ev("(() => { const d = document.querySelector('tr.detail'); return !!d && d.innerText.includes('Base asset') && d.innerText.includes('Quote asset') && !!d.querySelector('a[href^=\"https://solscan.io/tx/\"]'); })()"));
}
await shot("04-liquidity.png");

// timeline
await go("#/timeline");
if (inv.payload && inv.payload.bounded) check("timeline discloses that it shows a subset of the analysed records", await ev("(() => { const t = document.querySelector('#main').innerText; return t.includes('This timeline shows a subset') && t.includes('analysed'); })()"));
check("payload counts reconcile in the browser", await ev("(() => { const i = window.__understory.state.inv; return i.payload.records_returned === i.trades.length && i.payload.records_analysed === i.stats.trade_count; })()"));
check("timeline discloses different observation windows", await ev("document.querySelector('#main').innerText.includes('Different observation windows')"));
const rowsBefore = await ev("document.querySelectorAll('tr.row').length");
await ev("document.querySelector('[data-tlcat=\"SWAP_SELL\"]').click()");
const rowsAfter = await ev("document.querySelectorAll('tr.row').length");
check("timeline category filter changes rows", rowsAfter !== rowsBefore || rowsBefore === 0, `${rowsBefore} -> ${rowsAfter}`);
await ev("document.querySelector('[data-tlcat=\"SWAP_SELL\"]').click()");
if (await ev("!!document.querySelector('#tlMore')")) {
  const a = await ev("document.querySelectorAll('tr.row').length");
  await ev("document.querySelector('#tlMore').click()");
  check("timeline 'show more' adds rows", await ev("document.querySelectorAll('tr.row').length") > a);
}
const order = await ev("(() => { const t = [...document.querySelectorAll('tr.row td:nth-child(2)')].map(td => td.textContent); return t.every((x, i) => !i || t[i - 1] >= x); })()");
check("timeline is newest-first", order);

// report, copy, json
await go("#/report");
check("report lists additions and removals sections", await ev("document.querySelector('#main').textContent.includes('Removals') && document.querySelector('#main').textContent.includes('Additions')"));
check("report states data limitations", await ev("document.querySelector('#main').textContent.includes('Data limitations')"));
const reportCopy = await ev("window.__understory.reportText(window.__understory.state.inv)");
check("copied report keeps coverage limits", reportCopy.includes("Trade coverage:") && reportCopy.includes("Liquidity coverage:") && reportCopy.includes("DATA LIMITATIONS") && reportCopy.includes("GeckoTerminal"));
await ev("document.querySelector('#copyReport').click()"); await sleep(400);
check("copy report gives feedback", await ev("document.querySelector('#toast').textContent.length > 0"));
const exp = await ev("(() => { const e = window.__understory.exportPayload(window.__understory.state.inv); return { keys: Object.keys(e), hasSnap: 'snapshot_id' in e, meta: Object.keys(e.trades_meta), str: JSON.stringify(e).length, leak: /api[_-]?key|x-cg-pro|authorization|bearer/i.test(JSON.stringify(e)) }; })()");
check("JSON export has period, observed window, retrieval status, LP coverage, findings, limitations", ["period", "trades_meta", "liquidity", "stats", "findings", "limitations", "export_meta", "payload"].every(k => exp.keys.includes(k)) && ["requested_period", "observed", "status", "is_partial", "anomalous", "coverage", "retrieval"].every(k => exp.meta.includes(k)));
check("JSON export has no credentials or snapshot id", !exp.leak && !exp.hasSnap);
await shot("05-report.png");

// AI explanation + stale-response guard
await ev("document.querySelector('#explainBtn').click()");
check("AI loading state", await ev("!!document.querySelector('.ai-out, .loading .spin, .note.err')"));
const aiDone = await until("!window.__understory.state.ai.loading", 180000);
const ai = await ev("({ text: window.__understory.state.ai.text, error: window.__understory.state.ai.error })");
check("AI explanation returned (or an honest error is displayed)", aiDone && (!!ai.text || !!ai.error), ai.error ? "provider error: " + ai.error : "");
if (ai.text) check("AI text acknowledges partial coverage", !inv.trades_meta.is_partial || /partial|only|retrieved|cap/i.test(ai.text));
// stale guard: start an AI call, then start a new investigation; old answer must not attach to the new one
await ev("document.querySelector('#explainBtn').click()");
await go("#/dashboard");
await ev(`(() => { document.querySelector('[data-preset="24h"]').click(); document.querySelector('#mintInput').value = ${JSON.stringify(MINT)}; document.querySelector('#searchForm').requestSubmit(); })()`);
await until("window.__understory.state.loading === false", 180000);
await sleep(45000);
const stale = await ev("({ forId: window.__understory.state.ai.forId, snap: window.__understory.state.inv?.snapshot_id, text: !!window.__understory.state.ai.text, loading: window.__understory.state.ai.loading })");
check("delayed AI response is not attached to a different investigation", !stale.text && !stale.loading && stale.forId === null, JSON.stringify(stale));

check("no console errors on desktop", consoleErrors.length === 0, consoleErrors.slice(0, 3).join(" | "));

/* ---- mobile ---- */
await viewport(390, 844, true);
await send("Page.navigate", { url: APP + "#/dashboard" }); await until("!!window.__understory");
await sleep(500);
const hb = await ev("({ d: getComputedStyle(document.querySelector('#menuBtn')).display, r: document.querySelector('#nav').getBoundingClientRect().right, w: window.innerWidth })");
check("mobile: hamburger visible, sidebar hidden", hb.d !== 'none' && hb.r <= 0, JSON.stringify(hb));
await ev("document.querySelector('#menuBtn').click()"); await sleep(300);
check("mobile: menu opens", await ev("document.querySelector('#nav').classList.contains('open')"));
await ev("document.querySelector('#nav a[data-route=\"methodology\"]').click()"); await sleep(300);
check("mobile: menu navigates and closes", await ev("location.hash === '#/methodology' && !document.querySelector('#nav').classList.contains('open')"));
await ev(`(() => { document.querySelector('[data-preset="24h"]').click?.(); })()`).catch(() => {});
for (const r of ["dashboard", "methodology"]) {
  await go("#/" + r);
  const w = await ev("({ sw: document.documentElement.scrollWidth, iw: window.innerWidth })");
  check(`mobile: no horizontal overflow on ${r}`, w.sw <= 390, `scrollWidth ${w.sw} vs ${w.iw}`);
}
await go("#/dashboard"); await shot("mobile-dashboard.png");
// mobile with data
await ev(`(() => { document.querySelector('[data-preset="24h"]').click(); document.querySelector('#mintInput').value = ${JSON.stringify(MINT)}; document.querySelector('#searchForm').requestSubmit(); })()`);
await until("window.__understory.state.loading === false", 180000);
for (const r of ["token", "liquidity", "sells", "timeline", "report"]) {
  await go("#/" + r);
  const w = await ev("({ sw: document.documentElement.scrollWidth, iw: window.innerWidth, wide: [...document.querySelectorAll('#main > *')].filter(e => e.getBoundingClientRect().right > window.innerWidth + 1 && !e.querySelector('.tbl-wrap') && !e.classList.contains('tbl-wrap')).length })");
  check(`mobile: page does not overflow on ${r}`, w.sw <= 390 && w.wide === 0, `scrollWidth ${w.sw} vs ${w.iw}, wide blocks ${w.wide}`);
  await shot(`mobile-${r}.png`);
}
check("no console errors overall", consoleErrors.length === 0, consoleErrors.slice(0, 3).join(" | "));

ws.close(); proc.kill();
console.log(fails ? `\n${fails} browser check(s) FAILED` : "\nAll browser checks passed");
process.exit(fails ? 1 : 0);
