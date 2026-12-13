/* Understory frontend. Talks only to this server's /api/* routes; no credentials live here. */
import { LP_STATUS_LABEL, formatCoveragePercent, fmtDuration, mergeTimeline, pageSlice, reportEvidence, summarizeLpCoverage } from "/core.js";

const EXAMPLE_MINT = "So11111111111111111111111111111111111111112";
const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const DAY = 86400000;
const RECENT_KEY = "understory.recent.v1";
const PAGE = 100;
const UTM = "?utm_source=understory&utm_medium=referral";

const state = {
  mint: "",
  preset: "7d",
  from: "", to: "",            // datetime-local strings (UTC)
  inv: null, loading: false, error: null, step: 0, reqSeq: 0,
  lq: { kind: "all", pool: "all", win: "all", page: 1 },
  tl: { cats: { LP_ADD: true, LP_REMOVE: true, SWAP_SELL: true, SWAP_BUY: false }, win: "all", limit: PAGE },
  ai: { loading: false, text: null, error: null, meta: null, forId: null },
  open: new Set()
};

/* ---------- helpers ---------- */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const isNum = v => typeof v === "number" && Number.isFinite(v);
const short = a => a ? (a.length > 12 ? a.slice(0, 5) + "…" + a.slice(-5) : a) : null;
const NA = '<span class="dim">unavailable</span>';

function fmtNum(v, max = 4) {
  if (!isNum(v)) return NA;
  const a = Math.abs(v);
  if (a >= 1e9) return (v / 1e9).toFixed(2) + "B";
  if (a >= 1e6) return (v / 1e6).toFixed(2) + "M";
  if (a >= 1e4) return v.toLocaleString("en-US", { maximumFractionDigits: 0 });
  if (a === 0) return "0";
  if (a < 0.0001) return v.toExponential(2);
  return v.toLocaleString("en-US", { maximumFractionDigits: a < 1 ? 6 : max });
}
function fmtUsd(v, digits = 0) {
  if (!isNum(v)) return NA;
  return "$" + v.toLocaleString("en-US", { maximumFractionDigits: v < 100 ? 2 : digits });
}
const fmtPct = v => isNum(v) ? (v * 100).toFixed(1) + "%" : NA;
function fmtTs(iso) {
  if (!iso) return NA;
  return esc(iso.replace("T", " ").replace(/\.\d+Z$/, "").replace("Z", "")) + '<span class="dim"> UTC</span>';
}
const fmtTsPlain = iso => iso ? iso.replace("T", " ").replace(/\.\d+Z$/, "Z") : "unavailable";
const toLocalInput = ms => new Date(ms).toISOString().slice(0, 16);
const plainText = html => String(html).replace(/<[^>]+>/g, "");

/** USD valuation object ({sum, valued, missing, total, status}) -> html with its own completeness label. */
function fmtVal(v) {
  if (!v || v.status === "none") return '<span class="dim">no records</span>';
  if (v.status === "unavailable") return NA;
  const base = fmtUsd(v.sum);
  return v.status === "partial" ? `${base} <span class="tag warn" title="${v.valued} of ${v.total} records carry a USD value">PARTIAL ${v.valued}/${v.total}</span>` : base;
}
const valSub = v => !v || v.status === "none" ? "" : v.status === "complete" ? `all ${v.total} valued` : `${v.valued} of ${v.total} valued; missing valuations are not zero`;

function addr(a, kind = "account") {
  if (!a) return NA;
  const href = `https://solscan.io/${kind}/${encodeURIComponent(a)}`;
  return `<span class="addr mono"><a class="ext" href="${href}" target="_blank" rel="noopener noreferrer" title="${esc(a)}">${esc(short(a))}</a><button class="copy" data-copy="${esc(a)}" aria-label="Copy address" title="Copy">⧉</button></span>`;
}
function txRef(h) {
  if (!h) return NA;
  return `<span class="addr mono"><a class="ext" href="https://solscan.io/tx/${encodeURIComponent(h)}" target="_blank" rel="noopener noreferrer" title="${esc(h)}">${esc(short(h))}</a><button class="copy" data-copy="${esc(h)}" aria-label="Copy transaction hash" title="Copy">⧉</button></span>`;
}
function tag(kind, text) { return `<span class="tag ${kind}">${esc(text)}</span>`; }
function stat(label, value, prov, sub = "", cls = "") {
  const p = prov === "api" ? tag("api", "API") : prov === "calc" ? tag("calc", "CALC") : tag("na", "N/A");
  return `<div class="stat ${cls}"><div class="k"><span>${esc(label)}</span>${p}</div><div class="v">${value}</div>${sub ? `<div class="s">${sub}</div>` : ""}</div>`;
}
function toast(msg) {
  const t = $("#toast"); t.textContent = msg; t.classList.add("show");
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove("show"), 1600);
}
const CAT = {
  LP_ADD: { label: "LP ADD", cls: "add" },
  LP_REMOVE: { label: "LP REMOVE", cls: "remove" },
  SWAP_SELL: { label: "SELL", cls: "sell" },
  SWAP_BUY: { label: "BUY", cls: "buy" }
};
const catTag = c => CAT[c] ? tag(CAT[c].cls, CAT[c].label) : tag("na", c);

/* CoinGecko / GeckoTerminal attribution (text form, per the official attribution guide). */
const attrib = (kind = "chain") => kind === "price"
  ? `<div class="attrib">Price data by <a class="ext" href="https://www.coingecko.com${UTM}" target="_blank" rel="noopener noreferrer">CoinGecko</a></div>`
  : `<div class="attrib">On-chain data provided by <a class="ext" href="https://www.geckoterminal.com${UTM}" target="_blank" rel="noopener noreferrer">GeckoTerminal</a> · Powered by <a class="ext" href="https://www.coingecko.com/en/api/${UTM}" target="_blank" rel="noopener noreferrer">CoinGecko API</a></div>`;

function recent() { try { return JSON.parse(localStorage.getItem(RECENT_KEY)) || []; } catch { return []; } }
function pushRecent(inv) {
  const list = recent().filter(r => r.mint !== inv.mint);
  list.unshift({ mint: inv.mint, name: inv.token?.name || null, symbol: inv.token?.symbol || null, at: inv.generated_at, from: inv.period?.from, to: inv.period?.to });
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, 8))); } catch { /* storage unavailable */ }
}

/* ---------- evidence-context helpers (all read server-computed fields) ---------- */
const lpSummary = inv => inv.liquidity?.summary || summarizeLpCoverage(inv.liquidity?.coverage || []);
const lpEvents = inv => inv.liquidity?.events || [];
const lpCoverage = inv => inv.liquidity?.coverage || [];
const tradeMeta = inv => inv.trades_meta || { status: "error", coverage_text: "Trade coverage unknown.", observed: {}, requested_period: inv.period };
const symOf = (sym, mintAddr) => sym ? esc(sym) : esc(short(mintAddr) || "?");

/* ---------- period ---------- */
function setPreset(p) {
  state.preset = p;
  if (p !== "custom") {
    const days = p === "24h" ? 1 : p === "7d" ? 7 : 30;
    const now = Date.now();
    state.to = toLocalInput(now);
    state.from = toLocalInput(now - days * DAY);
  }
}
setPreset("7d");

function periodError() {
  const f = Date.parse(state.from + ":00Z"), t = Date.parse(state.to + ":00Z");
  if (!Number.isFinite(f) || !Number.isFinite(t)) return "Enter both a start and an end time.";
  if (f >= t) return "The start must be before the end.";
  if (t - f > 30 * DAY) return "Trade history requests support at most 30 days per request.";
  if (t > Date.now() + 60000) return "The end of the period cannot be in the future.";
  return null;
}

function periodControls() {
  const err = periodError();
  return `<div class="period">
    <div class="field">Requested investigation period (UTC)
      <div class="seg" role="group" aria-label="Period presets">
        ${["24h", "7d", "30d", "custom"].map(p => `<button type="button" data-preset="${p}" class="${state.preset === p ? "on" : ""}">${p === "custom" ? "Custom" : "Last " + p}</button>`).join("")}
      </div>
    </div>
    <label class="field">From<input type="datetime-local" id="pFrom" value="${esc(state.from)}" ${state.preset === "custom" ? "" : "disabled"}></label>
    <label class="field">To<input type="datetime-local" id="pTo" value="${esc(state.to)}" ${state.preset === "custom" ? "" : "disabled"}></label>
  </div>${err ? `<div class="note warn" style="margin-top:10px" role="alert">${esc(err)}</div>` : ""}
  <p class="dim" style="font-size:12px;margin:8px 0 0">Trades are retrieved in parallel time slices inside a call, record and time budget. A busy token may not be covered end to end, and every page states exactly what was covered.</p>`;
}

function bindPeriod(root) {
  $$("[data-preset]", root).forEach(b => b.onclick = () => { setPreset(b.dataset.preset); render(); });
  const f = $("#pFrom", root), t = $("#pTo", root);
  if (f) f.onchange = () => { state.from = f.value; render(); };
  if (t) t.onchange = () => { state.to = t.value; render(); };
}

/* ---------- API ---------- */
const STEPS = ["Looking up token and pools", "Checking liquidity-event coverage", "Retrieving liquidity events", "Retrieving swap trades (parallel time slices, budgeted)", "Calculating statistics"];

async function investigate(mint) {
  mint = (mint || "").trim();
  if (!MINT_RE.test(mint)) { state.error = "Enter a valid Solana token mint address (base58, 32–44 characters)."; state.inv = null; render(); return; }
  const pe = periodError();
  if (pe) { state.error = pe; render(); return; }
  const seq = ++state.reqSeq;
  state.mint = mint; state.loading = true; state.error = null; state.step = 0;
  state.ai = { loading: false, text: null, error: null, meta: null, forId: null };
  state.open.clear(); state.lq.page = 1; state.tl.limit = PAGE; state.inv = null;
  location.hash = "#/token";
  render();
  const tick = setInterval(() => { state.step = Math.min(state.step + 1, STEPS.length - 1); if (state.loading) updateSteps(); }, 2500);
  try {
    const q = new URLSearchParams({ address: mint, from: state.from + ":00Z", to: state.to + ":00Z" });
    const res = await fetch("/api/investigate?" + q);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (HTTP ${res.status})`);
    if (seq !== state.reqSeq) return;                 // a newer investigation superseded this one
    state.inv = data; pushRecent(data);
  } catch (e) {
    if (seq !== state.reqSeq) return;
    state.inv = null; state.error = e.message || "Request failed.";
  } finally {
    clearInterval(tick);
    if (seq === state.reqSeq) { state.loading = false; render(); }
  }
}

async function explain() {
  const inv = state.inv;
  if (!inv?.snapshot_id) return;
  const id = inv.snapshot_id;
  state.ai = { loading: true, text: null, error: null, meta: null, forId: id }; render();
  let next;
  try {
    const res = await fetch("/api/ask", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        snapshot_id: id,
        question: "Explain this investigation: first state exactly what trade and liquidity data was and was not retrieved, then what liquidity activity and selling activity the retrieved records show, how concentrated or distributed the sellers are, and what cannot be concluded. Do not speculate beyond the records."
      })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (HTTP ${res.status})`);
    next = { loading: false, text: data.answer, error: null, meta: { model: data.model }, forId: id };
  } catch (e) {
    next = { loading: false, text: null, error: e.message, meta: null, forId: id };
  }
  if (state.inv?.snapshot_id !== id) return;          // the user moved to another investigation
  state.ai = next; render();
}

/* ---------- shared view pieces ---------- */
function noInvestigation(what) {
  if (state.loading) return loadingView();
  return `<div class="panel empty"><h2>No investigation loaded</h2><p>${esc(what)} Enter a token mint address on the dashboard to begin.</p><a class="btn" href="#/dashboard" style="text-decoration:none;display:inline-block">Go to search</a></div>${state.error ? `<div class="note err" role="alert">${esc(state.error)}</div>` : ""}`;
}
function loadingView() {
  return `<div class="panel"><div class="loading"><div class="spin"></div><div><b>Investigating ${esc(short(state.mint))}</b><ul class="steps" id="steps">${STEPS.map((s, i) => `<li class="${i <= state.step ? "on" : ""}">${i < state.step ? "✓" : i === state.step ? "…" : "·"} ${esc(s)}</li>`).join("")}</ul></div></div></div>`;
}
function updateSteps() {
  const el = $("#steps"); if (!el) return;
  el.innerHTML = STEPS.map((s, i) => `<li class="${i <= state.step ? "on" : ""}">${i < state.step ? "✓" : i === state.step ? "…" : "·"} ${esc(s)}</li>`).join("");
}

/** Requested period + what trade data really covers. Shown on every investigation view. */
/** One line of retrieval accounting: calls, slices, records analysed vs returned, why retrieval stopped. */
function retrievalLine(inv) {
  const r = inv.trades_meta?.retrieval, p = inv.payload;
  if (!r) return "";
  const sl = r.slices || {};
  const reason = { complete: "the whole period was covered", time_budget: "time budget reached or cancelled", provider_bounds_violation: "provider returned records outside the requested slice", call_budget: "API-call budget reached", record_budget: "record cap reached", slice_errors: "API errors on some slices", error: "API error", incomplete: "retrieval incomplete" }[r.stop_reason] || r.stop_reason;
  const bits = [
    `${r.calls} API call${r.calls === 1 ? "" : "s"} in ${(r.elapsed_ms / 1000).toFixed(1)} s${r.retries ? ` (${r.retries} retried${r.rate_limited ? `, ${r.rate_limited} rate-limited` : ""})` : ""}`,
    `slices: ${sl.total} (${sl.completed} complete, ${sl.split} split, ${sl.partial} partial, ${sl.failed} failed, ${sl.not_started} not started)`,
    p ? `records: ${p.records_analysed.toLocaleString()} analysed, ${p.records_returned.toLocaleString()} returned to this browser` : null,
    inv.provider_calls ? `provider calls (all endpoints, retries included): ${inv.provider_calls?.total ?? r.calls} of ${inv.provider_calls?.max_calls ?? "?"} allowed` : null,
    `stopped: ${reason}`
  ].filter(Boolean);
  return `<br><span class="dim">Retrieval: ${esc(bits.join(" · "))}.</span>`;
}
function periodBanner(inv) {
  const tm = tradeMeta(inv);
  const cls = tm.is_partial || tm.status === "error" ? "warn" : "";
  return `<div class="note ${cls}">
    <b>Requested period:</b> <span class="mono">${esc(fmtTsPlain(inv.period?.from))}</span> → <span class="mono">${esc(fmtTsPlain(inv.period?.to))}</span> (UTC)<br>
    <b>${tm.is_partial ? "Partial trade data. " : "Trade coverage. "}</b>${esc(tm.coverage_text)}
    ${tm.is_partial ? `<br><span class="dim">Narrowing the period may improve coverage but does not guarantee complete retrieval.</span>` : ""}
    ${retrievalLine(inv)}
  </div>`;
}
function inWindow(iso, win, inv) {
  if (win === "all") return true;
  const end = Date.parse(inv.period.to);
  const span = { "1h": 3600e3, "6h": 6 * 3600e3, "24h": DAY, "7d": 7 * DAY }[win];
  return Date.parse(iso) >= end - span;
}
function winSelect(id, val) {
  const opts = [["all", "Entire requested period"], ["7d", "Last 7 days of period"], ["24h", "Last 24 h of period"], ["6h", "Last 6 h of period"], ["1h", "Last 1 h of period"]];
  return `<label class="field">Time window<select id="${id}">${opts.map(([v, l]) => `<option value="${v}" ${v === val ? "selected" : ""}>${l}</option>`).join("")}</select></label>`;
}
const lpStatusTag = s => ({
  queried_complete: tag("add", "QUERIED · EVENTS"), queried_empty: tag("add", "QUERIED · NONE IN PERIOD"), queried_partial: tag("warn", "QUERIED · INCOMPLETE"),
  query_failed: tag("remove", "QUERY FAILED"), not_queried_limit: tag("warn", "NOT QUERIED · LIMIT"), not_queried_pool_mismatch: tag("warn", "NOT QUERIED · MISMATCH"), unsupported_dex: tag("na", "UNSUPPORTED DEX")
}[s] || tag("na", s));

/* ---------- views ---------- */
function viewDashboard() {
  const rec = recent();
  return `
  <section class="hero">
    <div class="eyebrow">Solana exit forensics</div>
    <h1>Understory</h1>
    <p class="tagline">Don't just watch the price collapse. Investigate how the exit happened.</p>
    <p class="lede">Understory retrieves observable liquidity-provider events and token swaps for a Solana token, then lays them out side by side. It presents records and calculations. It does not issue accusations, scores or trading advice.</p>
  </section>

  <form class="panel" id="searchForm" autocomplete="off">
    <h3>Token investigation</h3>
    <div class="search">
      <input id="mintInput" name="mint" spellcheck="false" placeholder="Paste a Solana token mint address" value="${esc(state.mint)}" aria-label="Solana token mint address">
      <button class="btn" type="submit" ${state.loading ? "disabled" : ""}>Investigate</button>
    </div>
    ${state.error ? `<div class="note err" style="margin-top:10px" role="alert">${esc(state.error)}</div>` : ""}
    ${periodControls()}
    <div class="chips"><span>Example input (not an exit event):</span><button type="button" class="chip" id="exampleBtn">Wrapped SOL · ${esc(short(EXAMPLE_MINT))}</button></div>
  </form>

  <div class="grid g2">
    <div class="panel">
      <h3>The question</h3>
      <p><b>When liquidity and market conditions deteriorate, what observable activity is taking place?</b></p>
      <ul class="q-list">
        <li>Are liquidity withdrawals observable?</li>
        <li>Are sell transactions increasing?</li>
        <li>How many distinct wallets are selling?</li>
        <li>Is selling concentrated or spread across many wallets?</li>
        <li>Do liquidity events and selling fall in the same period?</li>
      </ul>
    </div>
    <div class="panel">
      <h3>What Understory is not</h3>
      <ul class="q-list">
        <li>Not a trading bot or a buy/sell/hold signal.</li>
        <li>Not a rug-pull detector or a safety score.</li>
        <li>Not a wallet blacklist.</li>
        <li>Fragmented selling is an observable pattern, not proof of coordination.</li>
      </ul>
    </div>
  </div>

  <div class="grid g2">
    <div class="panel flush">
      <div class="panel-head"><h3 style="margin:0">Recent investigations</h3>${tag("na", "stored in this browser")}</div>
      <div class="recent">${rec.length ? rec.map(r => `<button data-recent="${esc(r.mint)}"><span><b>${esc(r.symbol || "Unknown")}</b> <span class="muted">${esc(r.name || "")}</span><br><span class="mono dim">${esc(short(r.mint))}</span></span><span class="dim mono">${esc((r.at || "").slice(0, 16).replace("T", " "))}</span></button>`).join("") : `<div class="empty" style="padding:24px">No investigations yet. Results appear here after your first search.</div>`}</div>
    </div>
    <div class="panel">
      <h3>Supported data coverage</h3>
      <ul class="plain">
        <li>Network: Solana, via CoinGecko API on-chain (GeckoTerminal) data.</li>
        <li><b>Liquidity events:</b> PumpSwap and Meteora DAMM v2 pools only. All other DEX pools are marked <i>unavailable</i>.</li>
        <li><b>Swap trades:</b> up to 30 days per request, retrieved in parallel time slices within a call, record and time budget. If a budget is reached the result is labelled partial and the uncovered parts are shown.</li>
        <li>Liquidity-event history starts May 2026.</li>
      </ul>
      <a href="#/methodology">Read the full methodology →</a>
      ${attrib("chain")}
    </div>
  </div>`;
}

function viewToken() {
  if (state.loading || !state.inv) return noInvestigation("Token details appear here once an investigation has run.");
  const inv = state.inv, t = inv.token || {}, p = inv.price || {};
  const pools = inv.pools || [];
  const gapNotes = Object.entries(inv.data_gaps || {}).filter(([, v]) => v).map(([k, v]) => `${k}: ${v.message}`);
  const sum = lpSummary(inv);
  return `
  <div class="page-head"><div><div class="eyebrow">Token investigation</div>
    <h1 style="font-size:30px;display:flex;gap:12px;align-items:center">${t.image_url ? `<img src="${esc(t.image_url)}" alt="" width="34" height="34" style="border-radius:50%" referrerpolicy="no-referrer" data-hide-on-error>` : ""}${t.name ? esc(t.name) : "Name unavailable"} <span class="muted" style="font-weight:500">${t.symbol ? esc(t.symbol) : ""}</span></h1></div>
    <button class="btn ghost" id="rerun">Re-run investigation</button></div>
  ${periodBanner(inv)}
  ${gapNotes.length ? `<div class="note warn"><b>Some provider requests failed:</b><ul class="plain">${gapNotes.map(n => `<li>${esc(n)}</li>`).join("")}</ul></div>` : ""}
  <div class="grid g4" style="margin-bottom:6px">
    ${stat("Token name", t.name ? esc(t.name) : NA, t.name ? "api" : "na")}
    ${stat("Symbol", t.symbol ? esc(t.symbol) : NA, t.symbol ? "api" : "na")}
    ${stat("Network", "Solana", "api")}
    ${stat("Pools returned", pools.length ? String(pools.length) : NA, "api", "first page of provider results only")}
    ${stat("Price (USD)", isNum(p.price) ? "$" + fmtNum(p.price, 6) : NA, isNum(p.price) ? "api" : "na")}
    ${stat("24h price change", isNum(p.price_24h_change) ? p.price_24h_change.toFixed(2) + "%" : NA, isNum(p.price_24h_change) ? "api" : "na")}
    ${stat("Holders", isNum(t.holders) ? t.holders.toLocaleString() : NA, isNum(t.holders) ? "api" : "na", "provider-reported count")}
    ${stat("Requested period", `<span style="font-size:13px">${esc(fmtTsPlain(inv.period?.from).slice(0, 16))}<br>→ ${esc(fmtTsPlain(inv.period?.to).slice(0, 16))}</span>`, "calc", "UTC")}
  </div>
  <div style="margin-bottom:16px">${attrib("price")}${attrib("chain")}</div>
  <div class="panel"><h3>Mint address</h3><div class="mono" style="word-break:break-all">${addr(inv.mint, "token")} <span class="dim">${esc(inv.mint)}</span></div>
    <div class="grid g2" style="margin-top:12px"><div class="kv"><dt>Mint authority</dt><dd>${esc(t.mint_authority || "Not supplied")}</dd><dt>Freeze authority</dt><dd>${esc(t.freeze_authority || "Not supplied")}</dd></div></div></div>
  <div class="note ${sum.severity}"><b>Liquidity-event coverage.</b> ${esc(sum.text)}</div>
  <div class="panel flush"><div class="panel-head"><h3 style="margin:0">Pools</h3>${tag("api", "API")}<span class="dim" style="font-size:12px">${inv.pool_discovery?.may_be_incomplete ? "First provider page only; more pools may exist." : ""}</span></div>
    ${pools.length ? `<div class="tbl-wrap"><table><thead><tr><th>Pool</th><th>DEX / type</th><th>Pool address</th><th>LP-event coverage</th><th>Investigated mint is</th><th class="num">Liquidity</th><th class="num">24h volume</th><th class="num">Buys / Sells 24h</th><th class="num">Sellers 24h</th></tr></thead><tbody>
    ${pools.map(pl => {
      const c = lpCoverage(inv).find(x => x.pool_address === pl.pool_address);
      return `<tr><td>${esc(pl.name || "—")}</td><td class="mono">${esc(pl.dex || "—")}</td><td>${addr(pl.pool_address, "account")}</td><td>${c ? lpStatusTag(c.status) : tag("na", "UNKNOWN")}</td><td>${esc(pl.searched_token_role || "Not identified")}</td><td class="num">${fmtUsd(pl.liquidity_usd)}</td><td class="num">${fmtUsd(pl.volume_24h_usd)}</td><td class="num">${isNum(pl.buys_24h) ? pl.buys_24h : NA} / ${isNum(pl.sells_24h) ? pl.sells_24h : NA}</td><td class="num">${isNum(pl.unique_sellers_24h) ? pl.unique_sellers_24h : NA}</td></tr>`;
    }).join("")}</tbody></table></div>` : `<div class="empty">The provider returned no pools for this token.</div>`}
  </div>
  <div class="grid g3">
    <a class="btn ghost" style="text-align:center;text-decoration:none" href="#/liquidity">Liquidity events →</a>
    <a class="btn ghost" style="text-align:center;text-decoration:none" href="#/sells">Sell-flow analysis →</a>
    <a class="btn ghost" style="text-align:center;text-decoration:none" href="#/timeline">Exit timeline →</a>
  </div>`;
}

function expandRow(id, cols, html) {
  return state.open.has(id) ? `<tr class="detail"><td colspan="${cols}">${html}</td></tr>` : "";
}
function detailKV(pairs) {
  return `<dl class="kv">${pairs.filter(Boolean).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join("")}</dl>`;
}
const assetLine = (amount, sym, mintAddr) => `${fmtNum(amount)} <b>${symOf(sym, mintAddr)}</b> <span class="dim">${addr(mintAddr, "token")}</span>`;
function lpDetail(e) {
  return detailKV([
    ["Event ID", `<span class="mono">${esc(e.id)}</span>`],
    ["Transaction", `<span class="mono">${esc(e.tx_hash || "unavailable")}</span> ${txRef(e.tx_hash)}`],
    ["Block", e.block_number ?? "unavailable"],
    ["Base asset", assetLine(e.base_amount, e.base_symbol, e.base_token_address)],
    ["Quote asset", assetLine(e.quote_amount, e.quote_symbol, e.quote_token_address)],
    ["Investigated mint is", `the pool's <b>${esc(e.investigated_role || "unknown")}</b> asset`],
    ["Combined USD value", `${fmtUsd(e.usd_value)} <span class="dim">value of both assets together, as reported; not the investigated token alone</span>`],
    ["DEX", esc(e.dex || "unavailable")],
    ["Source", esc(e.source)]
  ]);
}
function swapDetail(e, inv) {
  return detailKV([
    ["Trade ID", `<span class="mono">${esc(e.id)}</span>`],
    ["Transaction", `<span class="mono">${esc(e.tx_hash || "unavailable")}</span> ${txRef(e.tx_hash)}`],
    ["Block", e.block_number ?? "unavailable"],
    ["Sent", `${fmtNum(e.from_amount)} · ${addr(e.from_token_address, "token")}`],
    ["Received", `${fmtNum(e.to_amount)} · ${addr(e.to_token_address, "token")}`],
    ["Investigated-token amount", `${fmtNum(e.token_amount)} ${esc(inv?.token?.symbol || "")}`],
    ["USD value", isNum(e.usd_value) ? fmtUsd(e.usd_value) : "unavailable (no valuation supplied; not zero)"],
    ["Provider `kind`", `${esc(e.provider_kind || "unavailable")} <span class="dim">(relative to the pool's base token; direction here is relative to the investigated mint)</span>`],
    ["DEX", esc(e.dex || "unavailable")],
    ["Source", esc(e.source)]
  ]);
}
const lpAmountCell = e => `${fmtNum(e.investigated_amount)} <b>${symOf(state.inv?.token?.symbol, e.investigated_role === "base" ? e.base_token_address : e.quote_token_address)}</b> <span class="dim">+</span> ${fmtNum(e.other_amount)} <b>${symOf(e.other_symbol, e.other_token_address)}</b>`;

function viewLiquidity() {
  if (state.loading || !state.inv) return noInvestigation("Liquidity events appear here once an investigation has run.");
  const inv = state.inv, f = state.lq;
  const sum = lpSummary(inv);
  const all = lpEvents(inv), cov = lpCoverage(inv);
  const rows = all.filter(e =>
    (f.kind === "all" || e.category === (f.kind === "add" ? "LP_ADD" : "LP_REMOVE")) &&
    (f.pool === "all" || e.pool_address === f.pool) && inWindow(e.timestamp, f.win, inv))
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  const pages = Math.max(1, Math.ceil(rows.length / PAGE));
  const page = Math.min(f.page, pages);
  const slice = rows.slice((page - 1) * PAGE, page * PAGE);
  const rem = rows.filter(r => r.category === "LP_REMOVE"), add = rows.filter(r => r.category === "LP_ADD");
  const usdSum = a => { const v = a.filter(r => isNum(r.usd_value)); return v.length ? fmtUsd(v.reduce((s, r) => s + r.usd_value, 0)) + (v.length < a.length ? ` (partial ${v.length}/${a.length})` : "") : (a.length ? "unavailable" : "$0"); };
  const queried = sum.queried;

  return `
  <div class="page-head"><div><div class="eyebrow">Liquidity events</div><h1 style="font-size:30px">Liquidity-provider activity</h1>
    <p class="lede" style="margin:0">ADD and REMOVE events for pools with documented coverage. Each event shows both pool assets. Swaps are never counted as liquidity withdrawals.</p></div></div>
  ${periodBanner(inv)}
  <div class="note ${sum.severity}"><b>Liquidity coverage.</b> ${esc(sum.text)}</div>
  <div class="grid g4" style="margin-bottom:6px">
    ${stat("Pools queried", queried ? String(queried) : NA, queried ? "calc" : "na", `of ${sum.total} returned`)}
    ${stat("Removals (filtered)", queried ? String(rem.length) : NA, queried ? "calc" : "na", queried ? "combined value: " + usdSum(rem) : "no pool was queried")}
    ${stat("Additions (filtered)", queried ? String(add.length) : NA, queried ? "calc" : "na", queried ? "combined value: " + usdSum(add) : "no pool was queried")}
    ${stat("Events retrieved", queried ? String(all.length) : NA, queried ? "api" : "na", "from queried pools only")}
  </div>
  <div style="margin-bottom:14px">${attrib("chain")}</div>
  <div class="panel flush"><div class="panel-head"><h3 style="margin:0">Pool coverage</h3>${tag("calc", "CALC")}</div>
    ${cov.length ? `<div class="tbl-wrap"><table><thead><tr><th>Pool</th><th>DEX</th><th>DEX supported</th><th>Status</th><th>Mint role</th><th class="num">Events</th><th>Covers from</th><th>Detail</th></tr></thead><tbody>
    ${cov.map(c => `<tr><td>${addr(c.pool_address)}</td><td class="mono">${esc(c.dex || "—")}</td><td>${c.dex_supported ? "yes" : "no"}</td><td>${lpStatusTag(c.status)}</td><td>${esc(c.investigated_role || "unknown")}</td><td class="num">${isNum(c.events_in_period) ? c.events_in_period : NA}</td><td class="mono">${c.covered_from ? esc(fmtTsPlain(c.covered_from)) : NA}</td><td class="muted" style="white-space:normal">${esc(c.error?.message || LP_STATUS_LABEL[c.status] || "")}${c.truncated ? " · truncated" : ""}</td></tr>`).join("")}
    </tbody></table></div>` : `<div class="empty">No pools were returned for this token.</div>`}
  </div>
  <div class="panel flush">
    <div class="panel-head"><div class="filters">
      <div class="field">Event type<div class="seg" role="group">${[["all", "All"], ["add", "Additions"], ["remove", "Removals"]].map(([v, l]) => `<button data-lqkind="${v}" class="${f.kind === v ? "on" : ""}">${l}</button>`).join("")}</div></div>
      <label class="field">Pool<select id="lqPool"><option value="all">All pools</option>${cov.map(c => `<option value="${esc(c.pool_address)}" ${f.pool === c.pool_address ? "selected" : ""} ${c.queried ? "" : "disabled"}>${esc(short(c.pool_address))} · ${esc(c.dex || "?")}${c.queried ? "" : " (not queried)"}</option>`).join("")}</select></label>
      ${winSelect("lqWin", f.win)}
    </div><span class="muted">${rows.length} event(s)</span></div>
    ${!rows.length ? `<div class="empty"><h2>${queried ? "No matching liquidity events" : "Liquidity events unavailable"}</h2><p>${queried ? "No ADD/REMOVE events were returned for the queried pools with these filters. This does not describe pools that were not queried or failed." : "No pool was successfully queried for liquidity events. Nothing can be concluded about liquidity withdrawals."}</p></div>` : `
    <div class="tbl-wrap"><table><thead><tr><th>Type</th><th>Timestamp</th><th>Wallet / sender</th><th>Pool</th><th class="num">Investigated asset + other asset</th><th class="num" title="Combined reported value of both assets">Combined USD (both assets)</th><th>Transaction</th></tr></thead><tbody>
    ${slice.map(e => `<tr class="row ${CAT[e.category]?.cls || ""}" data-row="${esc(e.id)}"><td>${catTag(e.category)}</td><td class="mono">${fmtTs(e.timestamp)}</td><td>${addr(e.wallet)}</td><td>${addr(e.pool_address)}</td><td class="num">${lpAmountCell(e)}</td><td class="num">${fmtUsd(e.usd_value)}</td><td>${txRef(e.tx_hash)}</td></tr>${expandRow(e.id, 7, lpDetail(e))}`).join("")}
    </tbody></table></div>
    <div class="pager"><span>Page ${page} of ${pages}</span><span><button class="btn ghost sm" data-lqpage="${page - 1}" ${page <= 1 ? "disabled" : ""}>Previous</button> <button class="btn ghost sm" data-lqpage="${page + 1}" ${page >= pages ? "disabled" : ""}>Next</button></span></div>`}
  </div>`;
}

/* charts */
function volumeChart(series, stepMs) {
  const W = 760, H = 220, L = 46, B = 28, T = 10, R = 8;
  const n = series.length;
  if (!n) return "";
  const max = Math.max(1, ...series.map(s => Math.max(s.buy_usd, s.sell_usd)));
  const bw = (W - L - R) / n;
  const y = v => T + (H - T - B) * (1 - v / max);
  const fmtAx = v => v >= 1e6 ? (v / 1e6).toFixed(1) + "M" : v >= 1e3 ? (v / 1e3).toFixed(v >= 1e4 ? 0 : 1) + "k" : Math.round(v);
  const ticks = [0, .25, .5, .75, 1].map(f => max * f);
  const labelEvery = Math.max(1, Math.ceil(n / 8));
  const fmtLbl = iso => stepMs < 60e3 ? iso.slice(11, 19) : stepMs < DAY ? iso.slice(5, 10) + " " + iso.slice(11, 16) : iso.slice(5, 10);
  const usd = v => plainText(fmtUsd(v));
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Buy and sell USD volume over the covered interval">
    ${ticks.map(v => `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="#232b28"/><text x="${L - 6}" y="${y(v) + 3}" text-anchor="end">$${fmtAx(v)}</text>`).join("")}
    ${series.map((s, i) => {
      const x = L + i * bw, w = Math.max(1, bw * .38);
      const shade = s.coverage === "none" ? `<rect x="${x}" y="${T}" width="${bw}" height="${H - B - T}" fill="#2b302e" opacity=".55"/>` : s.coverage === "partial" ? `<rect x="${x}" y="${T}" width="${bw}" height="${H - B - T}" fill="#2b302e" opacity=".25"/>` : "";
      const gapNote = s.coverage === "none" ? "\nNo records were retrieved for this part of the period." : s.coverage === "partial" ? "\nOnly part of this interval was retrieved." : "";
      return `<g>${shade}<title>${esc(fmtTsPlain(s.t))}${esc(gapNote)}\nSells: ${s.sells} (valued ${s.sell_valued}; ${usd(s.sell_usd)}), ${s.sellers} distinct sellers\nBuys: ${s.buys} (valued ${s.buy_valued}; ${usd(s.buy_usd)})\nBars sum only records that carry a USD value.</title>
      <rect x="${x + bw * .1}" y="${y(s.buy_usd)}" width="${w}" height="${H - B - y(s.buy_usd)}" fill="#7fb2ff" opacity=".85"/>
      <rect x="${x + bw * .1 + w + 1}" y="${y(s.sell_usd)}" width="${w}" height="${H - B - y(s.sell_usd)}" fill="#f0a35c"/>
      ${i % labelEvery === 0 ? `<text x="${x + bw / 2}" y="${H - 10}" text-anchor="middle">${esc(fmtLbl(s.t))}</text>` : ""}</g>`;
    }).join("")}
  </svg>`;
}
function sizeChart(bins) {
  const max = Math.max(1, ...bins.flatMap(b => [b.buys, b.sells]));
  return bins.map(b => `<div class="bar-row"><span>${esc(b.label)}</span>
    <div><div class="bar" title="Sells ${b.sells}"><span style="width:${b.sells / max * 100}%;background:var(--sell)"></span></div><div class="bar" style="margin-top:3px" title="Buys ${b.buys}"><span style="width:${b.buys / max * 100}%;background:var(--buy)"></span></div></div>
    <span class="mono dim" style="text-align:right">${b.sells}/${b.buys}</span></div>`).join("");
}

function viewSells() {
  if (state.loading || !state.inv) return noInvestigation("Sell-flow analysis appears here once an investigation has run.");
  const inv = state.inv, s = inv.stats, tm = tradeMeta(inv);
  if (!s) return `${periodBanner(inv)}<div class="note err" role="alert"><b>Trade data unavailable.</b> ${esc(tm.error?.message || "No trade data was returned.")}</div>`;
  const sc = s.seller_concentration || {};
  const ls = sc.largest_seller;
  const pools = (inv.pools || []).filter(p => isNum(p.sells_24h) || isNum(p.buys_24h));
  const basis = tm.is_partial ? "retrieved records only (partial)" : "retrieved records";
  const win = s.evidence_window || {};
  return `
  <div class="page-head"><div><div class="eyebrow">Sell-flow analysis</div><h1 style="font-size:30px">Swap activity</h1>
    <p class="lede" style="margin:0">Direction is measured against the investigated mint: a <b>sell</b> sends the token, a <b>buy</b> receives it. Provider-flagged anomalous trades are excluded${tm.anomalous?.returned_flagged_and_excluded_by_app ? ` (${tm.anomalous.returned_flagged_and_excluded_by_app} flagged records excluded by Understory)` : ""}.</p></div></div>
  ${periodBanner(inv)}
  ${s.trade_count === 0 ? `<div class="panel empty"><h2>No swap records returned</h2><p>The provider returned no trades for this token in the requested period. Missing records are not the same as zero trading.</p></div>` : `
  <div class="note ${tm.is_partial ? "warn" : ""}"><b>Statistics from ${s.trade_count.toLocaleString()} retrieved records</b> (every analysed record${inv.payload?.bounded ? `; only ${inv.payload.records_returned.toLocaleString()} were sent to this browser` : ""})${win.from ? `, observed ${tm.coverage && tm.is_partial ? "between" : "covering"} <span class="mono">${esc(fmtTsPlain(win.from))}</span> → <span class="mono">${esc(fmtTsPlain(win.to))}</span> (${esc(fmtDuration(win.duration_ms))})` : ""}. ${tm.coverage ? `${formatCoveragePercent(tm.coverage.fraction, tm.coverage.fully_covered)} of the requested period is covered${tm.coverage.fully_covered ? "" : ` (partial: ${tm.coverage.gap_count} uncovered gap${tm.coverage.gap_count === 1 ? "" : "s"}${tm.coverage.gap_count ? "" : ", retrieval not completed"})`}.` : ""} ${tm.is_partial ? "These figures describe only the covered parts, not the whole requested period." : ""}</div>
  <div class="grid g4" style="margin-bottom:12px">
    ${stat("Buy transactions", s.buy_count.toLocaleString(), "calc", basis)}
    ${stat("Sell transactions", s.sell_count.toLocaleString(), "calc", basis)}
    ${stat("Buy volume (USD)", fmtVal(s.buy_volume), s.buy_volume?.status === "unavailable" || s.buy_volume?.status === "none" ? "na" : "calc", valSub(s.buy_volume))}
    ${stat("Sell volume (USD)", fmtVal(s.sell_volume), s.sell_volume?.status === "unavailable" || s.sell_volume?.status === "none" ? "na" : "calc", valSub(s.sell_volume))}
    ${stat("Distinct sellers", s.distinct_sellers.toLocaleString(), "calc", "unique sender addresses in retrieved records")}
    ${stat("Distinct buyers", s.distinct_buyers.toLocaleString(), "calc", "unique sender addresses in retrieved records")}
    ${stat("Largest seller share", isNum(ls?.share_of_observed_sell_volume) ? fmtPct(ls.share_of_observed_sell_volume) : NA, isNum(ls?.share_of_observed_sell_volume) ? "calc" : "na", ls ? `of observed sell volume · ${short(ls.wallet)}` : "no valued sells")}
    ${stat("Top 5 sellers share", isNum(sc.top5_share) ? fmtPct(sc.top5_share) : NA, isNum(sc.top5_share) ? "calc" : "na", `top 3: ${isNum(sc.top3_share) ? fmtPct(sc.top3_share) : "unavailable"}`)}
  </div>
  <div class="note ${sc.status === "partial" || sc.status === "unavailable" ? "warn" : ""}">Seller shares use only sell records that carry a USD value and a sender address (${sc.valued_sell_count ?? 0} of ${sc.sell_count ?? 0} sells; ${isNum(sc.observed_sell_volume_usd) ? fmtUsd(sc.observed_sell_volume_usd) : "no"} observed). ${sc.status === "partial" ? "Missing valuations are not zero; shares are partial." : ""} Sender address is the transaction signer, not a verified owner. ${s.unclassified_count ? `${s.unclassified_count} record(s) could not be classified as buy or sell.` : ""}</div>
  <div class="panel"><h3>Buy and sell volume over the covered interval ${tag("calc", "CALC")}</h3>
    <div class="legend"><span><i style="background:var(--buy)"></i>Buy volume (USD)</span><span><i style="background:var(--sell)"></i>Sell volume (USD)</span><span class="dim">${esc(s.series_window?.basis === "observed_interval" ? "Axis spans the observed trade interval only, not the requested period." : "Axis spans the requested period.")} Bar width = ${esc(fmtDuration(s.time_bucket_ms))}. Hover for counts. Bars sum valued records only. Shaded columns: not retrieved.</span></div>
    ${volumeChart(s.series || [], s.time_bucket_ms)}</div>
  <div class="grid g2">
    <div class="panel"><h3>Transaction-size distribution ${tag("calc", "CALC")}</h3>
      <div class="legend"><span><i style="background:var(--sell)"></i>Sells</span><span><i style="background:var(--buy)"></i>Buys</span><span class="dim">count per bucket (sells/buys), valued records only</span></div>
      ${sizeChart(s.size_distribution || [])}${s.size_distribution_unvalued ? `<p class="dim" style="font-size:12px">${s.size_distribution_unvalued} record(s) without a USD value are not placed in any bucket.</p>` : ""}</div>
    <div class="panel flush"><div class="panel-head"><h3 style="margin:0">Largest sellers by USD volume</h3>${tag("calc", "CALC")}</div>
      <div class="tbl-wrap"><table><thead><tr><th>Wallet</th><th class="num">Valued sells</th><th class="num">USD volume</th><th class="num">Share</th></tr></thead><tbody>
      ${(sc.top_sellers || []).map(t => `<tr><td>${addr(t.wallet)}</td><td class="num">${t.sell_count}</td><td class="num">${fmtUsd(t.usd_volume)}</td><td class="num">${fmtPct(t.share_of_observed_sell_volume)}</td></tr>`).join("") || `<tr><td colspan="4" class="muted">No sell records with a USD value.</td></tr>`}
      </tbody></table></div></div>
  </div>`}
  <div class="panel flush"><div class="panel-head"><h3 style="margin:0">Provider-reported 24-hour pool stats</h3>${tag("api", "API")}<span class="dim" style="font-size:12px">Rolling 24 h from retrieval time; independent of the requested period.</span></div>
    ${pools.length ? `<div class="tbl-wrap"><table><thead><tr><th>Pool</th><th>DEX</th><th class="num">Buys</th><th class="num">Sells</th><th class="num">Unique buyers</th><th class="num">Unique sellers</th></tr></thead><tbody>
    ${pools.map(p => `<tr><td>${esc(p.name || short(p.pool_address))}</td><td class="mono">${esc(p.dex || "—")}</td><td class="num">${isNum(p.buys_24h) ? p.buys_24h : NA}</td><td class="num">${isNum(p.sells_24h) ? p.sells_24h : NA}</td><td class="num">${isNum(p.unique_buyers_24h) ? p.unique_buyers_24h : NA}</td><td class="num">${isNum(p.unique_sellers_24h) ? p.unique_sellers_24h : NA}</td></tr>`).join("")}</tbody></table></div>` : `<div class="empty">No pool-level 24-hour stats were supplied.</div>`}
  </div>${attrib("chain")}`;
}

function timelineEvents(inv) {
  return mergeTimeline(lpEvents(inv), inv.trades || []);
}

function viewTimeline() {
  if (state.loading || !state.inv) return noInvestigation("The exit timeline appears here once an investigation has run.");
  const inv = state.inv, f = state.tl, tm = tradeMeta(inv), sum = lpSummary(inv);
  const allEvents = timelineEvents(inv);
  const catCount = Object.fromEntries(Object.keys(CAT).map(k => [k, allEvents.filter(e => e.category === k).length]));
  const events = allEvents.filter(e => f.cats[e.category] && inWindow(e.timestamp, f.win, inv));
  const hidden = Object.keys(CAT).filter(k => !f.cats[k] && catCount[k]).map(k => `${CAT[k].label} (${catCount[k].toLocaleString()})`);
  const pg = pageSlice(events, f.limit);
  const symbol = inv.token?.symbol || "token";
  const amt = e => e.category.startsWith("LP") ? lpAmountCell(e)
    : (isNum(e.token_amount) ? `${fmtNum(e.token_amount)} <b>${esc(symbol)}</b>` : NA);
  return `
  <div class="page-head"><div><div class="eyebrow">Exit timeline</div><h1 style="font-size:30px">Chronological activity</h1>
    <p class="lede" style="margin:0">Liquidity events and swaps merged by timestamp, newest first (ties: higher block, removals before additions before sells before buys). Proximity in time does not establish causation.</p></div></div>
  ${periodBanner(inv)}
  <div class="note ${sum.severity}"><b>Different observation windows.</b> ${inv.payload?.bounded ? "" : ""}Liquidity events: ${esc(sum.text)} Swaps: ${tm.observed?.earliest ? `retrieved records span <span class="mono">${esc(fmtTsPlain(tm.observed.earliest))}</span> → <span class="mono">${esc(fmtTsPlain(tm.observed.latest))}</span>${tm.is_partial ? ", which is only part of the requested period; an absence of swaps outside that span is not evidence of no swaps" : ""}.` : "no swap records were retrieved."}</div>
  ${inv.payload?.bounded ? `<div class="note warn"><b>This timeline shows a subset.</b> ${inv.payload.records_returned.toLocaleString()} of ${inv.payload.records_analysed.toLocaleString()} analysed trade records were sent to your browser (${esc(inv.payload.bound_rule)}). Statistics, seller shares and findings use all ${inv.payload.records_analysed.toLocaleString()}. Missing rows here are not missing from the analysis.</div>` : ""}
  <div class="panel flush">
    <div class="panel-head"><div class="filters">
      ${Object.entries(CAT).map(([k, v]) => `<label class="chk"><input type="checkbox" data-tlcat="${k}" ${f.cats[k] ? "checked" : ""}> ${tag(v.cls, v.label)} <span class="dim">${catCount[k].toLocaleString()}</span></label>`).join("")}
      ${winSelect("tlWin", f.win)}
    </div><span class="muted">${events.length.toLocaleString()} of ${allEvents.length.toLocaleString()} ${inv.payload?.bounded ? "returned" : "retrieved"} events match the filters${hidden.length ? `<br><span class="dim">Hidden by filter: ${esc(hidden.join(", "))}</span>` : ""}</span></div>
    ${!events.length ? `<div class="empty"><h2>No events match</h2><p>Adjust the categories or time window. Absence of rows reflects only the retrieved records and the filters applied.</p></div>` : `
    <div class="tbl-wrap"><table><thead><tr><th>Category</th><th>Timestamp</th><th>Wallet / sender</th><th class="num">Amount (investigated + other for LP)</th><th class="num">USD value</th><th>Pool</th><th>Transaction</th></tr></thead><tbody>
    ${pg.items.map(e => `<tr class="row ${CAT[e.category]?.cls || ""}" data-row="${esc(e.id)}"><td>${catTag(e.category)}</td><td class="mono">${fmtTs(e.timestamp)}</td><td>${addr(e.wallet)}</td><td class="num">${amt(e)}</td><td class="num">${fmtUsd(e.usd_value)}${e.category.startsWith("LP") ? ' <span class="dim" title="combined value of both assets">(both)</span>' : ""}</td><td>${addr(e.pool_address)}</td><td>${txRef(e.tx_hash)}</td></tr>${expandRow(e.id, 7, e.category.startsWith("LP") ? lpDetail(e) : swapDetail(e, inv))}`).join("")}
    </tbody></table></div>
    <div class="pager"><span>Showing ${pg.shown.toLocaleString()} of ${pg.total.toLocaleString()}</span>${pg.hasMore ? `<button class="btn ghost sm" id="tlMore">Show ${Math.min(PAGE, pg.total - pg.shown)} more</button>` : ""}</div>`}
  </div>${attrib("chain")}`;
}

/* ---------- report ---------- */
function reportText(inv) {
  const tm = tradeMeta(inv), sum = lpSummary(inv), s = inv.stats;
  const L = [];
  L.push("UNDERSTORY INVESTIGATION REPORT",
    `Token: ${inv.token?.name || "unavailable"} (${inv.token?.symbol || "unavailable"})`, `Mint: ${inv.mint}`, "Network: Solana",
    `Requested period (UTC): ${inv.period?.from} to ${inv.period?.to}`,
    `Trade coverage: ${tm.coverage_text}`,
    tm.retrieval ? `Trade retrieval: ${tm.retrieval.calls} API calls, slices ${tm.retrieval.slices.total} (${tm.retrieval.slices.completed} complete, ${tm.retrieval.slices.partial} partial, ${tm.retrieval.slices.failed} failed, ${tm.retrieval.slices.not_started} not started), stopped: ${tm.retrieval.stop_reason}` : null,
    inv.payload ? `Records: ${inv.payload.records_analysed} analysed, ${inv.payload.records_returned} returned to the browser${inv.payload.bounded ? ` (${inv.payload.bound_rule}); statistics use all analysed records` : ""}` : null,
    tm.coverage ? `Coverage: ${formatCoveragePercent(tm.coverage.fraction, tm.coverage.fully_covered)} of the requested period; fully covered: ${tm.coverage.fully_covered ? "yes" : "no"}; uncovered gaps: ${tm.coverage.gap_count}; status: ${tm.status}` : null,
    inv.provider_calls ? `Provider calls (snapshot + trades + liquidity, retries included): ${inv.provider_calls.total} of ${inv.provider_calls.max_calls}; by kind ${JSON.stringify(inv.provider_calls.by_kind)}` : null,
    `Liquidity coverage: ${sum.text}`,
    `Generated: ${inv.generated_at}`, "");
  L.push("LIQUIDITY POOL STATUS");
  lpCoverage(inv).forEach(c => L.push(`- ${c.pool_address} [${c.dex || "?"}] ${LP_STATUS_LABEL[c.status] || c.status}${isNum(c.events_in_period) ? ` (${c.events_in_period} events)` : ""}${c.error ? ` - ${c.error.message}` : ""}`));
  if (s) {
    L.push("", `TRADE STATISTICS (${tm.is_partial ? "PARTIAL: retrieved records only" : "retrieved records"})`,
      `- Buys ${s.buy_count}, sells ${s.sell_count}; distinct buyers ${s.distinct_buyers}, distinct sellers ${s.distinct_sellers}`,
      `- Buy volume USD: ${plainText(fmtVal(s.buy_volume))} (${s.buy_volume.valued}/${s.buy_volume.total} valued)`,
      `- Sell volume USD: ${plainText(fmtVal(s.sell_volume))} (${s.sell_volume.valued}/${s.sell_volume.total} valued)`);
  }
  L.push("", "FINDINGS"); (inv.findings || []).forEach(f => L.push(`- [${f.kind}] ${f.text}`));
  L.push("", "DATA LIMITATIONS"); (inv.limitations || []).forEach(x => L.push(`- ${x}`));
  if (state.ai.text && state.ai.forId === inv.snapshot_id) L.push("", "AI EXPLANATION (generated text from the records above; not evidence)", state.ai.text);
  L.push("", "On-chain data provided by GeckoTerminal (https://www.geckoterminal.com). Powered by CoinGecko API (https://www.coingecko.com/en/api/).");
  return L.join("\n");
}

function viewReport() {
  if (state.loading || !state.inv) return noInvestigation("The investigation report appears here once an investigation has run.");
  const inv = state.inv, s = inv.stats, tm = tradeMeta(inv), sum = lpSummary(inv);
  const ev = lpEvents(inv);
  const { removals: removes, additions: adds, timeline_total, reconciles } = reportEvidence(inv);
  const firstRem = removes.length ? removes[removes.length - 1] : null;      // events are newest-first
  const firstSell = s?.sell_window ? { timestamp: s.sell_window.earliest } : null;   // from every analysed record, not the browser subset
  const kindTag = k => k === "observation" ? tag("add", "OBSERVATION") : k === "calculation" ? tag("calc", "CALCULATION") : tag("na", "UNKNOWN");
  const sumVal = a => { const v = a.filter(e => isNum(e.usd_value)); return v.length ? fmtUsd(v.reduce((x, e) => x + e.usd_value, 0)) + (v.length < a.length ? ` <span class="tag warn">PARTIAL ${v.length}/${a.length}</span>` : "") : (a.length ? NA : "—"); };
  const lpRow = e => `<tr><td>${catTag(e.category)}</td><td class="mono">${esc(fmtTsPlain(e.timestamp))}</td><td>${addr(e.wallet)}</td><td class="num">${lpAmountCell(e)}</td><td class="num">${fmtUsd(e.usd_value)}</td><td>${txRef(e.tx_hash)}</td></tr>`;
  const lpTable = (a, label) => a.length ? `<div class="tbl-wrap"><table><thead><tr><th>${label}</th><th>Time</th><th>Sender</th><th class="num">Investigated + other asset</th><th class="num">Combined USD</th><th>Tx</th></tr></thead><tbody>${a.slice(0, 25).map(lpRow).join("")}</tbody></table></div>${a.length > 25 ? `<p class="dim" style="font-size:12px">Showing 25 of ${a.length}. See Liquidity events for all.</p>` : ""}` : `<p class="muted">${sum.queried ? `None returned for the queried pools in the period.` : "Unavailable: no pool was queried."}</p>`;
  const refs = (tm.observed?.earliest) ? `Trade records: ${tm.in_period_count.toLocaleString()} analysed, ${(inv.trades || []).length.toLocaleString()} returned to the browser; LP events ${ev.length}; timeline entries in this view ${timeline_total.toLocaleString()} (= ${ev.length} + ${(inv.trades || []).length}${reconciles ? "" : "; DOES NOT RECONCILE"})${inv.payload?.bounded ? `; ${inv.timeline_total_analysed?.toLocaleString()} when all analysed records are counted` : ""}.` : `LP events ${ev.length}; no trade records.`;
  return `
  <div class="page-head"><div><div class="eyebrow">Investigation report</div><h1 style="font-size:30px">Evidence summary</h1>
    <p class="lede" style="margin:0">Descriptive findings generated deterministically from the retrieved records. They are not accusations, scores or recommendations.</p></div>
    <div style="display:flex;gap:8px"><button class="btn ghost" id="copyReport">Copy report</button><button class="btn ghost" id="dlJson">Download JSON</button></div></div>
  ${periodBanner(inv)}
  <div class="panel report-sec"><h3>1 · Investigation overview</h3>
    <div class="kv"><dt>Token</dt><dd>${esc(inv.token?.name || "unavailable")} ${inv.token?.symbol ? `(${esc(inv.token.symbol)})` : ""}</dd><dt>Mint</dt><dd>${addr(inv.mint, "token")} <span class="mono dim">${esc(inv.mint)}</span></dd><dt>Network</dt><dd>Solana</dd><dt>Requested period</dt><dd class="mono">${esc(fmtTsPlain(inv.period?.from))} → ${esc(fmtTsPlain(inv.period?.to))}</dd><dt>Trade interval observed</dt><dd class="mono">${tm.observed?.earliest ? esc(fmtTsPlain(tm.observed.earliest) + " → " + fmtTsPlain(tm.observed.latest)) : "none"}</dd><dt>Pools returned</dt><dd>${(inv.pools || []).length} (first provider page)</dd><dt>Generated</dt><dd class="mono">${esc(fmtTsPlain(inv.generated_at))}</dd></div></div>
  <div class="panel report-sec"><h3>2 · Findings</h3>
    ${(inv.findings || []).map(f => `<div class="finding">${kindTag(f.kind)}<div>${esc(f.text)}</div></div>`).join("")}</div>
  <div class="panel report-sec"><h3>3 · Liquidity activity</h3>
    <p class="muted">${esc(sum.text)}</p>
    <p>Removals: ${sum.queried ? `<b>${removes.length}</b> (combined value ${sumVal(removes)})` : NA} · Additions: ${sum.queried ? `<b>${adds.length}</b> (combined value ${sumVal(adds)})` : NA}</p>
    <p class="dim" style="font-size:12px">Combined value = reported USD value of both pool assets together, not the investigated token alone.</p>
    ${lpTable(removes, "Removals")}${lpTable(adds, "Additions")}
    <a href="#/liquidity">All liquidity events →</a></div>
  <div class="panel report-sec"><h3>4 · Buy / sell activity ${tm.is_partial ? tag("warn", "PARTIAL") : ""}</h3>
    ${s ? `<p>${esc(tm.coverage_text)}</p><p>Buys <b>${s.buy_count}</b> (${fmtVal(s.buy_volume)}) · Sells <b>${s.sell_count}</b> (${fmtVal(s.sell_volume)})</p><p class="muted">Statistics describe every analysed record${tm.is_partial ? ", which cover only part of the requested period" : ""}${inv.payload?.bounded ? `; ${inv.payload.records_returned.toLocaleString()} of ${inv.payload.records_analysed.toLocaleString()} records were sent to the browser` : ""}.</p>` : `<p>${NA}</p><p class="muted">${esc(tm.coverage_text)}</p>`}
    <a href="#/sells">Sell-flow analysis →</a></div>
  <div class="panel report-sec"><h3>5 · Seller distribution</h3>
    ${s && s.sell_count ? `<p>${s.distinct_sellers.toLocaleString()} distinct sender addresses in the retrieved records. Largest sender: ${fmtPct(s.seller_concentration?.largest_seller?.share_of_observed_sell_volume)} of observed sell volume. Top 3: ${fmtPct(s.seller_concentration?.top3_share)}. Top 5: ${fmtPct(s.seller_concentration?.top5_share)}.</p><p class="muted">Shares cover ${s.seller_concentration?.valued_sell_count}/${s.seller_concentration?.sell_count} sells that carry a USD value. A fragmented or concentrated pattern describes the retrieved records. It is not evidence that addresses are related or coordinated.</p>` : `<p>${NA}</p>`}</div>
  <div class="panel report-sec"><h3>6 · Chronological observations</h3>
    <ul class="plain">
      <li>Liquidity window: ${esc(sum.text)}</li>
      <li>Swap window: ${esc(tm.coverage_text)}</li>
      ${firstRem ? `<li>Earliest retrieved liquidity removal: <span class="mono">${esc(fmtTsPlain(firstRem.timestamp))}</span></li>` : ""}
      ${firstSell ? `<li>Earliest retrieved sell: <span class="mono">${esc(fmtTsPlain(firstSell.timestamp))}</span></li>` : ""}
    </ul><p class="muted">The two datasets can cover different spans. Order of events is shown for reference and does not imply one caused another. <a href="#/timeline">Open timeline →</a></p></div>
  <div class="panel report-sec"><h3>7 · Data limitations</h3><ul class="plain">${(inv.limitations || []).map(x => `<li>${esc(x)}</li>`).join("")}</ul></div>
  <div class="panel report-sec"><h3>8 · Evidence references</h3>
    <p class="muted">${esc(refs)} Every table row links to its transaction on Solscan where a signature was supplied. Sender addresses are transaction signers, not verified owners.</p>
    <p class="muted">Sources: ${(inv.sources || []).map(esc).join(" · ")}.</p>${attrib("chain")}</div>
  <div class="panel"><h3>AI explanation ${tag("warn", "GENERATED TEXT")}</h3>
    <p class="muted">Optional. The model receives a compact packet of this investigation (period, retrieval status, coverage, findings, limitations) and is instructed not to invent data, accuse wallets or give investment advice. Treat it as a reading aid, not evidence.</p>
    ${state.ai.loading ? `<div class="loading"><div class="spin"></div>Generating explanation…</div>` : state.ai.text ? `<div class="ai-out">${esc(state.ai.text)}</div><p class="dim" style="font-size:12px;margin-top:10px">Model: ${esc(state.ai.meta?.model || "unknown")}</p>` : ""}
    ${state.ai.error ? `<div class="note err" role="alert"><b>The AI explanation is unavailable.</b> ${esc(state.ai.error)}<br><span class="dim">The investigation, statistics, findings and exports above do not depend on it.</span></div>` : ""}
    <button class="btn" id="explainBtn" ${state.ai.loading ? "disabled" : ""}>${state.ai.text ? "Regenerate" : "Explain findings"}</button></div>`;
}

function viewMethodology() {
  return `
  <div class="page-head"><div><div class="eyebrow">Data coverage &amp; methodology</div><h1 style="font-size:30px">What this tool can and cannot see</h1></div></div>
  <div class="note warn"><b>Limitations are never hidden.</b> Missing coverage is shown as <i>unavailable</i>, not as zero.</div>
  <div class="grid g2">
    <div class="panel"><h3>Liquidity events</h3><ul class="plain">
      <li>Endpoint: CoinGecko API <span class="mono">/onchain/networks/solana/pools/{pool}/liquidity_events</span>.</li>
      <li>Documented support is limited to <b>PumpSwap</b> and <b>Meteora DAMM v2</b> pools.</li>
      <li>Pools on any other DEX are <b>UNSUPPORTED</b>. This is not evidence that no liquidity was removed.</li>
      <li>Per-pool states: unsupported DEX · not queried (limit / mint mismatch) · query failed · queried with no events · queried with events · queried but incomplete. A supported DEX does not guarantee a pool was queried.</li>
      <li>Pool discovery reads the first provider page. Up to 8 supported pools are queried (highest reported liquidity first), up to 300 events each. Pagination follows the provider cursor and stops early only if every record seen was newest-first and the page already reached before the period.</li>
      <li>Event history is documented from May 2026 onwards.</li>
      <li>Each event has two assets. The reported USD value is the combined value of both.</li></ul></div>
    <div class="panel"><h3>Swap trades</h3><ul class="plain">
      <li>Endpoint: CoinGecko API <span class="mono">/onchain/networks/solana/tokens/{mint}/trades/range</span>, across all pools, requested with UNIX-second boundaries.</li>
      <li>A request may span at most <b>30 days</b>.</li>
      <li>Each cursor chain returns records newest first. After a few pages the rest of the window is split into disjoint time slices sized from the observed trade density and retrieved in parallel (at most 5), with retries for 429/5xx that honour <span class="mono">Retry-After</span>.</li>
      <li>Retrieval stops when the window is covered or a budget (API calls, records, time) is exhausted, or on an API error. Anything but full coverage marks the dataset <b>partial</b> and the app states the measured coverage and the uncovered gaps.</li>
      <li>Statistics, seller shares and findings use every analysed record. Only a bounded subset of records (the largest sellers' transactions, the largest trades and the newest trades) is sent to your browser.</li>
      <li>Records outside the requested period and duplicate ids are removed. Anomalous trades are excluded (include_anomalous=false).</li>
      <li>Direction: sell = investigated mint is sent; buy = it is received.</li>
      <li>Missing USD values are counted separately and never treated as zero.</li></ul></div>
    <div class="panel"><h3>Labels</h3><ul class="plain">
      <li>${tag("api", "API")} value returned by the provider.</li>
      <li>${tag("calc", "CALC")} calculated by Understory from retrieved records.</li>
      <li>${tag("na", "N/A")} unavailable; never treated as zero.</li>
      <li>${tag("warn", "PARTIAL")} a total built from only some records.</li>
      <li>Percentages are shown only when their denominator exists.</li></ul></div>
    <div class="panel"><h3>Interpretation</h3><ul class="plain">
      <li>Findings are descriptive: liquidity removal observed, sell pressure observed, mixed activity observed, selling distributed, insufficient evidence.</li>
      <li>No safety score, no recommendation, no wallet blacklist.</li>
      <li>Wallet addresses are transaction signers and do not prove ownership or relationships.</li>
      <li>Close timing of events is not causation.</li>
      <li>Data is provider-reported and not independently verified on-chain.</li></ul></div>
  </div>
  <div class="panel"><h3>Integration status</h3><div class="tbl-wrap"><table><tbody>
    <tr><td>Token lookup &amp; pool discovery</td><td>${tag("add", "LIVE")}</td><td class="muted">/api/investigate</td></tr>
    <tr><td>Liquidity events</td><td>${tag("add", "LIVE")}</td><td class="muted">PumpSwap, Meteora DAMM v2 only</td></tr>
    <tr><td>Token trades</td><td>${tag("add", "LIVE")}</td><td class="muted">30-day window, budgeted parallel slices, bounded browser payload</td></tr>
    <tr><td>AI explanation</td><td>${tag("add", "LIVE")}</td><td class="muted">server-side OpenAI-compatible client (OpenRouter)</td></tr>
    <tr><td>Unsupported-DEX LP events</td><td>${tag("na", "UNAVAILABLE")}</td><td class="muted">awaiting a data source</td></tr>
    <tr><td>Wallet relationship / funding analysis</td><td>${tag("na", "NOT IMPLEMENTED")}</td><td class="muted">no coordination claims are made</td></tr>
  </tbody></table></div>${attrib("chain")}</div>`;
}

/* ---------- router ---------- */
const ROUTES = { dashboard: viewDashboard, token: viewToken, liquidity: viewLiquidity, sells: viewSells, timeline: viewTimeline, report: viewReport, methodology: viewMethodology };

function route() { const r = (location.hash.replace(/^#\//, "") || "dashboard").split("?")[0]; return ROUTES[r] ? r : "dashboard"; }

function statusText() {
  if (state.loading) return "Investigating…";
  const inv = state.inv;
  if (!inv) return "";
  const tm = tradeMeta(inv);
  const lp = lpEvents(inv).length;
  const analysed = inv.payload?.records_analysed ?? (inv.trades || []).length;
  const returned = inv.payload?.records_returned ?? analysed;
  return `${inv.token?.symbol || short(inv.mint)} · retrieved: ${lp} LP events, ${analysed.toLocaleString()} swap records analysed${returned < analysed ? ` (${returned.toLocaleString()} in this view)` : ""}${tm.is_partial ? " (partial window)" : ""}`;
}

function render() {
  const r = route();
  const main = $("#main");
  const y = window.scrollY;
  let html;
  try { html = ROUTES[r](); }
  catch (e) { console.error(e); html = `<div class="note err" role="alert"><b>This view could not be displayed.</b> ${esc(e.message)}</div>`; }
  main.innerHTML = html + `<footer class="foot">Understory is an independent project. On-chain data provided by <a class="ext" href="https://www.geckoterminal.com${UTM}" target="_blank" rel="noopener noreferrer">GeckoTerminal</a>, powered by <a class="ext" href="https://www.coingecko.com/en/api/${UTM}" target="_blank" rel="noopener noreferrer">CoinGecko API</a>. Not endorsed by CoinGecko. Figures are provider-reported and not investment advice.</footer>`;
  bind(main);
  $$(".nav a").forEach(a => { const on = a.dataset.route === r; a.classList.toggle("active", on); on ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current"); });
  $("#navInv").innerHTML = state.inv ? `Active: <b>${esc(state.inv.token?.symbol || short(state.inv.mint))}</b><br><span class="mono">${esc(short(state.inv.mint))}</span>` : state.loading ? "Investigating…" : "No active investigation";
  $("#topStatus").textContent = statusText();
  window.scrollTo(0, y);
}

function bind(root) {
  bindPeriod(root);
  const form = $("#searchForm", root);
  if (form) form.onsubmit = e => { e.preventDefault(); investigate($("#mintInput").value); };
  const ex = $("#exampleBtn", root); if (ex) ex.onclick = () => { state.mint = EXAMPLE_MINT; $("#mintInput").value = EXAMPLE_MINT; $("#mintInput").focus(); };
  $$("[data-recent]", root).forEach(b => b.onclick = () => { state.mint = b.dataset.recent; investigate(b.dataset.recent); });
  const rr = $("#rerun", root); if (rr) rr.onclick = () => investigate(state.inv.mint);

  $$("[data-lqkind]", root).forEach(b => b.onclick = () => { state.lq.kind = b.dataset.lqkind; state.lq.page = 1; render(); });
  const lp = $("#lqPool", root); if (lp) lp.onchange = () => { state.lq.pool = lp.value; state.lq.page = 1; render(); };
  const lw = $("#lqWin", root); if (lw) lw.onchange = () => { state.lq.win = lw.value; state.lq.page = 1; render(); };
  $$("[data-lqpage]", root).forEach(b => b.onclick = () => { state.lq.page = Number(b.dataset.lqpage); render(); window.scrollTo(0, 0); });

  $$("[data-tlcat]", root).forEach(c => c.onchange = () => { state.tl.cats[c.dataset.tlcat] = c.checked; state.tl.limit = PAGE; render(); });
  const tw = $("#tlWin", root); if (tw) tw.onchange = () => { state.tl.win = tw.value; state.tl.limit = PAGE; render(); };
  const more = $("#tlMore", root); if (more) more.onclick = () => { state.tl.limit += PAGE; render(); };

  const ex2 = $("#explainBtn", root); if (ex2) ex2.onclick = explain;
  const cr = $("#copyReport", root); if (cr) cr.onclick = () => copy(reportText(state.inv), "Report copied");
  const dj = $("#dlJson", root); if (dj) dj.onclick = downloadJson;
}

function exportPayload(inv) {
  const { snapshot_id, ...data } = inv;
  return {
    export_meta: {
      product: "Understory — Solana Exit Forensics",
      exported_at: new Date().toISOString(),
      notes: "trades_meta.requested_period is what the user asked for; trades_meta.observed is what the retrieved records actually cover. Statistics describe every analysed record (payload.records_analysed); the trades array holds only the records returned to the browser (payload.records_returned). trades_meta.coverage states which parts of the requested period were actually retrieved. Missing USD values are counted, never treated as zero.",
      attribution: "On-chain data provided by GeckoTerminal (https://www.geckoterminal.com). Powered by CoinGecko API (https://www.coingecko.com/en/api/)."
    },
    ...data,
    ai_explanation: state.ai.text && state.ai.forId === snapshot_id ? { generated_text_not_evidence: state.ai.text, model: state.ai.meta?.model || null } : null
  };
}
function downloadJson() {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(exportPayload(state.inv), null, 2)], { type: "application/json" }));
  a.download = `understory-${state.inv.mint.slice(0, 8)}.json`; a.click(); URL.revokeObjectURL(a.href);
}

async function copy(text, msg = "Copied") {
  try { await navigator.clipboard.writeText(text); toast(msg); }
  catch {
    const t = document.createElement("textarea"); t.value = text; document.body.append(t); t.select();
    try { document.execCommand("copy"); toast(msg); } catch { toast("Copy failed"); }
    t.remove();
  }
}

/* global delegated handlers */
document.addEventListener("click", e => {
  const c = e.target.closest(".copy");
  if (c) { e.stopPropagation(); copy(c.dataset.copy, "Copied to clipboard"); return; }
  if (e.target.closest("a")) return;
  const row = e.target.closest("tr.row");
  if (row) { const id = row.dataset.row; state.open.has(id) ? state.open.delete(id) : state.open.add(id); render(); }
});
$("#menuBtn").onclick = () => { const n = $("#nav"); const o = n.classList.toggle("open"); $("#menuBtn").setAttribute("aria-expanded", o); };
$("#nav").addEventListener("click", e => { if (e.target.closest("a")) { $("#nav").classList.remove("open"); $("#menuBtn").setAttribute("aria-expanded", "false"); } });
window.addEventListener("hashchange", () => { render(); window.scrollTo(0, 0); $("#main").focus({ preventScroll: true }); });

// Test hook (read-only access for the browser check script).
// A token logo that fails to load is removed. (A delegated listener replaces the former inline onerror attribute, which the Content-Security-Policy blocks. Image error events do not bubble, hence capture.)
document.addEventListener("error", e => { const t = e.target; if (t instanceof HTMLImageElement && t.hasAttribute("data-hide-on-error")) t.remove(); }, true);
window.__understory = { state, exportPayload, reportText };

render();
