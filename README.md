# Understory — Solana Exit Forensics

> Don't just watch the price collapse. Investigate how the exit happened.

Understory is a Solana on-chain investigation workstation. Give it a token mint address and a time period. It retrieves the observable **liquidity-provider events** and **swap trades** for that token from the CoinGecko API (GeckoTerminal on-chain data), then shows them side by side with deterministic statistics, an exit timeline and an evidence report.

It presents records and calculations. It is not a trading bot, a rug-pull detector, a safety score, a wallet blacklist or investment advice. A fragmented selling pattern is an observable pattern, not proof of coordination.

Track: **Analytics, Data & Media** — CoinGecko × Superteam Long Tail Hackathon 2026.

![Dashboard](docs/screenshots/01-dashboard.png)
![Sell-flow analysis with partial-coverage disclosure](docs/screenshots/03-sell-flow.png)
![Liquidity events](docs/screenshots/04-liquidity.png)
![Investigation report](docs/screenshots/05-report.png)

*Screenshots were captured from a live query of Wrapped SOL, used only as an example input. They are not an exit event.*

*The sell-flow, liquidity and report screenshots (03 to 05) were taken with the call budget deliberately limited to 20 calls (`INVESTIGATE_MAX_CALLS=20`) on a very dense token and a 24-hour window. They show an intentionally constrained, unusually partial retrieval (under 0.1% of the period covered, 5 uncovered gaps, budget reached) to demonstrate the partial-coverage disclosures. A typical investigation of a quieter token or a shorter window with the default budget covers far more. Screenshot 01 is the empty dashboard.*

## The problem

When a token's liquidity and price deteriorate, the usual tools show a falling chart. They do not show what happened underneath: were liquidity providers withdrawing, were there more sells, how many distinct addresses were selling, and did these happen in the same window? Understory answers those questions from records, and states plainly what it could not see.

## Core workflow

1. Enter a Solana mint address and a period (up to 30 days).
2. Understory discovers the token's pools, queries liquidity events for pools on supported DEXs, and retrieves swap trades across all pools.
3. It normalises the records and calculates statistics (buy/sell counts and volume, distinct buyers and sellers, seller concentration, size distribution, activity over time).
4. It merges liquidity events and swaps into one timeline and writes a descriptive report.

Every figure is labelled **API** (returned by the provider), **CALC** (calculated by Understory from retrieved records) or **N/A** (unavailable, never treated as zero).

## Install and run (Windows / PowerShell)

Requires Node.js 20.12 or newer. There are no npm dependencies to install.

```powershell
Copy-Item .env.example .env      # then edit .env and add your own keys
npm start                        # = node server.js (loads .env when present; real environment variables always win)
# equivalent local command:  node --env-file=.env server.js
```

Open http://localhost:3000. Health check: http://localhost:3000/api/health.

### Configuration (`.env.example`)

| Variable | Purpose |
| --- | --- |
| `COINGECKO_API_KEY` | CoinGecko API key. Used server-side only. |
| `HELIUS_API_KEY` | Optional. Helius API key (a free key works). Enables Meteora DLMM liquidity events; without it DLMM pools stay "unsupported" and nothing else changes. Used server-side only: it is sent in a request header, never in a URL, a log line or a response. See *Meteora DLMM liquidity events (Helius)*. |
| `HELIUS_DAILY_CREDIT_CAP` | Optional. Default 20000; `0` disables. Helius credits this process may use per UTC day. **Held in memory: a restart resets it.** The Free plan allows 1,000,000 credits per month. |
| `HELIUS_MAX_CALLS`, `HELIUS_MAX_CREDITS` | Optional. Defaults 24 and 500. Per-investigation ceilings on Helius requests and credits (retries included). |
| `HELIUS_MIN_CALL_GAP_MS` | Optional. Default 150. Process-wide gap between Helius request starts (the Free plan allows 10 requests per second). |
| `PORT` | Optional. Default 3000. Hosting platforms set this; the server listens on it on all interfaces. |
| `INVESTIGATE_BUDGET_MS` | Optional. Default 40000. Trade retrieval stops after this long and the dataset is marked partial, so a response lands before typical proxy timeouts. |
| `INVESTIGATE_MAX_CALLS` | Optional. Default 300. **Per-investigation total** of CoinGecko calls that were actually sent, across token snapshot, trades and liquidity events, retries included (about 1 credit per call). A call that is cancelled while it waits in the request gate is not sent and is not counted. The total is returned as `provider_calls`. Very small values are allowed; see *Small call budgets* below. |
| `INVESTIGATE_HARD_TIMEOUT_MS` | Optional. Default `INVESTIGATE_BUDGET_MS` + 15000 (clamped 1000 to 180000). At this point the investigation is cancelled: in-flight provider requests and retry waits are aborted, no new request starts, and the concurrency slot is released only after the work has stopped. Partial results are returned with a limitation line, or HTTP 504 if the token snapshot did not finish. `INVESTIGATE_ABORT_GRACE_MS` (default 3000) is how long the server waits for cancelled work to settle before answering 504. |
| `CG_MIN_CALL_GAP_MS` | Optional. Default 150 (about 400 requests per minute). **Process-wide** minimum gap between CoinGecko request starts, shared by every investigation and every endpoint (snapshot, trades, liquidity events, retries). The documented limit for this plan is 500 requests per minute. A 429 pauses the gate for the Retry-After time (at most 30 s). |
| `CG_CLOCK_SKEW_MS` | Optional. Default 5000. A requested end later than now minus this allowance is moved back to it, because CoinGecko rejects a future `to`. Historical windows are unchanged. When the end was moved, the response (`period`) carries `end_moved_back_for_clock_skew_ms` (the actual adjustment: the requested end minus the end used) and `clock_skew_allowance_ms` (this setting). **The web interface does not display this adjustment separately.** It shows the end that was actually used as the requested period end, and the same fields are in the downloaded JSON. |
| `INVESTIGATE_MAX_RECORDS` | Optional. Default 60000. Retrieval stops starting new calls once this many unique trades are held. |
| `INVESTIGATE_CONCURRENCY` | Optional. Default 5, maximum 5. Parallel time slices. |
| `INVESTIGATE_BROWSER_TRADES` | Optional. Default 3000. Trade records sent to the browser; statistics always use every analysed record. |
| `INVESTIGATE_MAX_CONCURRENT` | Optional. Default 2. Investigations running at once before new ones get HTTP 503. |
| `RATE_LIMIT_INVESTIGATE_PER_MIN`, `RATE_LIMIT_TOKEN_PER_MIN` | Optional. Per-client limits (defaults 6, 20). See **Client identification** below. |
| `TRUSTED_PROXY_HOPS` | Optional. Default 0: the socket address is used and `X-Forwarded-For` is ignored. Set N only after verifying that exactly N trusted proxies append to `X-Forwarded-For` in front of this process. The client is then the Nth entry from the right. |
| `CLIENT_IP_HEADER` | Optional. Name of a single-value header written by a trusted edge. Use only if the app cannot be reached except through that edge. |
| `CLIENT_IP_DIAGNOSTICS` | Optional. `1` logs the socket address and `X-Forwarded-For` of the first 20 requests, to verify the hop count. |
| `CG_DAILY_CALL_CAP` | Optional. Default **5000**; `0` disables. CoinGecko requests this process may send per UTC day, across all visitors. **Held in memory: a restart resets it** (see *Usage protection*). Must be at least `INVESTIGATE_MAX_CALLS`, or every investigation is refused (the server warns at startup). |
| `CG_MONTHLY_RESERVE_CALLS` | Optional. Default **0 = off**. When above 0, new work is refused while the account's remaining monthly credits (read from CoinGecko's `/key`) would fall below this many. This is the check that survives restarts. **Set it for any public deployment.** Starting value to tune: `250000` on a 500,000-credit allowance. |
| `CG_KEY_REFRESH_SECONDS` | Optional. Default 600 (5 to 86400). How often `/key` may be read while there is traffic. Each read is a CoinGecko request, counted in the daily counter. |
| `CG_KEY_MAX_STALE_SECONDS` | Optional. Default 1800 (60 to 86400). If `/key` cannot be read and the last good reading is older than this, new work is refused. |
| `BASIC_AUTH_USER`, `BASIC_AUTH_PASS` | Optional. When both are set, every route except `/api/health` requires HTTP Basic authentication. The password must be at least 12 characters and the user must not contain a colon. Setting only one, or a weak password, stops the server from starting. Use only over HTTPS (Render provides it). |
| `CSP_MODE` | Optional. `enforce` (default), `report-only` or `off`. The Content-Security-Policy sent with every response. |
| `MEMORY_SOFT_LIMIT_MB` | Optional. Default 400. New investigations are refused above this resident memory. |

Keys are read only by the Node server. The browser never receives them, and the JSON export and copied report contain no credentials.


### Budgets, request rate and client identification

- **Per-investigation budget** (`INVESTIGATE_MAX_CALLS`): one total for every CoinGecko call an investigation sends (3 snapshot calls, trade pages, liquidity-event pages), retries included. A call is charged when it leaves the process, and concurrent callers cannot overshoot the total. The response reports it as `provider_calls` (`total`, `by_kind`, `retries`, `rate_limited`). Default budgets were not raised in V1.1.1 or V1.1.2, so a dense window has slightly fewer trade calls than before because the snapshot now counts.
- **Process-wide gate** (`CG_MIN_CALL_GAP_MS`): one request-start gate inside the single function that calls CoinGecko, so concurrent investigations and `/api/token` share one rate (about 400 per minute at the default, below the documented 500). It limits the rate; it does not limit the total. Several investigations still each spend their own budget. Callers wait in a queue and leave one at a time, at least the gap apart. After an HTTP 429 the whole queue is delayed for the Retry-After time (at most 30 s) and then drains at the same spacing, so there is no burst when the pause ends.
- **Small call budgets:** trades and liquidity events run together and draw on the same ceiling. After the 3 snapshot calls, each is protected about half of the remaining calls while the other is still running (liquidity events are held back at most their need of 6 pages per pool). The trade share is handed back when trade retrieval ends, and the liquidity share is released pool by pool as queries finish, so unused calls flow to the other side. Trade retrieval waits for a held-back share instead of stopping. Examples: with `INVESTIGATE_MAX_CALLS=30` and 8 eligible pools, a dense window sends 3 snapshot, 8 liquidity (one page per pool) and 19 trade calls. With 9, only some pools get a liquidity query; the rest are labelled "not queried (application limit)", which is not evidence of absence. With 4, only 1 call remains after the snapshot and whichever side asks first uses it. Values below 3 cannot complete the token snapshot. Budgets this small always produce a partial retrieval.
- **Cancellation:** the hard timeout aborts every in-flight request, retry wait and gate wait of that investigation. No provider call starts after cancellation. If the work still has not settled after `INVESTIGATE_ABORT_GRACE_MS`, the client receives HTTP 504 and the concurrency slot stays taken until the work really stops.
- **Client identification:** the leftmost `X-Forwarded-For` entry is written by the client and is never used. Render's documentation does not state the header order or the number of proxies in front of a web service, so none is assumed. **On Render, until `TRUSTED_PROXY_HOPS` is verified, every client shares one rate-limit bucket (the proxy's address) and a log warning says so. Keep such a deployment restricted** (for example a private demo link or an access gate). To verify: deploy with `CLIENT_IP_DIAGNOSTICS=1`, send a request with a known forged `X-Forwarded-For: 1.2.3.4` from a known address, read the logged header, and count how many entries the platform appended after your forged one. `TRUST_PROXY` from earlier versions is ignored.

### Meteora DLMM liquidity events (Helius)

CoinGecko does not track liquidity events for Meteora DLMM pools (it answers HTTP 400). When `HELIUS_API_KEY` is set, Understory finds them in decoded Solana transactions from Helius Parsed Events instead (`lib/helius.js`, `lib/dlmmscan.js`, `lib/dlmm.js`).

- **Pool identity.** A CoinGecko dex id of `meteora` is only a candidate. One `getMultipleAccounts` call confirms that each pool account is owned by the DLMM program `LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo`. Other owners are reported as unsupported with the owner address.
- **Discovery.** `POST /v1/parsed-events/scan` filters server-side on the DLMM program and its add, remove and rebalance instructions for the pool, newest first, and returns the decoded transactions with token balances. Pages follow the `paginationToken` until the period is passed, the history ends, or a limit is reached (4 pages per pool, 6 pools, the call and credit ceilings above, the investigation time budget). The scan has no time filter, so a pool that stops early is marked incomplete with the oldest point actually scanned (`covered_from`).
- **Classification (net flows, not instruction names).** Each token transfer into or out of the pool's reserve vaults is attributed to the nearest enclosing DLMM instruction of that pool. Vaults are the token accounts owned by the pool, which also covers one-sided instructions. **ADD** = liquidity instructions moved tokens only into the vaults. **REMOVE** = only out. **REBALANCE** = both in one transaction (the net is recorded; it is never counted as an addition or a removal). **ZERO_AMOUNT** = a liquidity instruction that moved nothing (bot calls). Without a liquidity instruction: **FEE_CLAIM**, **REWARD_CLAIM**, **SWAP**. A fee claim in the same transaction as a removal is reported separately and is not part of the removed amount.
- **Verification.** For every vault, the transfers attributed to the instructions must equal the vault's post-minus-pre balance from the transaction metadata. If any vault disagrees (Token-2022 transfer fees, hidden transfers, mis-attribution) the transaction is `UNVERIFIED` and is never counted. Failed transactions are never counted.
- **What the app shows.** Verified ADD and REMOVE appear as ordinary `LP_ADD` / `LP_REMOVE` events (same shape as the CoinGecko events) with the signature, block time, slot, pool, exact raw and decimal amounts of both tokens, the decoded instructions with their vault flows, and the vault check. Everything that was retrieved but not counted (rebalances, swaps, fee claims, zero-amount calls, unverified) is listed under `liquidity.dlmm.not_counted_as_liquidity` with its signature and reason.
- **USD.** Never invented: DLMM events carry `usd_value: null` and `usd_value_status: "unavailable"`. USD totals of liquidity events therefore cover only events from other sources and are marked partial.
- **Accounting.** Helius is metered apart from CoinGecko: `helius_usage` in the response (calls by kind, retries, 429s, credits charged as reported by the scan, credits estimated for RPC calls, ceilings) next to `provider_calls`. A separate request gate, per-investigation ceilings and a daily credit cap apply. Helius calls never use the CoinGecko call budget, gate or usage cap. A Helius failure leaves the CoinGecko results intact.
- **Not covered.** Reward claims and swap-plus-liquidity ("zap") transactions are classified by the same rules but were not seen in the verification samples. A removal amount can include fees paid out with it. DLMM pools outside the first CoinGecko pool page are not found. Orca, Raydium and other DEXs remain unsupported.

### Usage protection (CoinGecko allowance)

**What it does**
- **Hard counter.** Every request that leaves the server is counted once, at the single place where requests are sent (`cg()`), including retries, failed requests and the `/key` reads themselves. It is never decremented.
- **Daily reserve and settle.** Before an investigation (up to `INVESTIGATE_MAX_CALLS` calls) or a token lookup (up to 12) starts, its worst case is reserved from the day's cap. When the work settles, **only the calls that were reserved but never sent** are released. Calls already sent can never be refunded: not after a provider error, a timeout, the hard time limit, a client that disconnects, or a 504. Work keeps its reservation until it has really stopped.
- **Hard stop.** Once the day's cap is reached, no further request is sent at all, whatever the reservations say.
- **Refusals** answer HTTP 503 with a `Retry-After` header and a JSON body (`error`, `reason`, `retry_after_seconds`). `reason` is `daily_cap` (retry after 00:00 UTC), `monthly_reserve` (3600 s) or `monthly_unverified` (60 s). An invalid mint address is rejected with 400 before anything is reserved or read.
- **Monthly allowance check** (`CG_MONTHLY_RESERVE_CALLS` above 0): reads `/key` (account-level remaining credits) at most every `CG_KEY_REFRESH_SECONDS`. The estimate is the last reading minus every request sent since then (the `/key` read included, because it may cost a credit) minus a margin of 100 for provider lag, minus the unsent part of running work and the new request. It must stay at or above the reserve. If `/key` cannot be read, or the answer is unusable, the last good reading is used for up to `CG_KEY_MAX_STALE_SECONDS`; after that, or if there never was one, new work is refused (fail closed). `/key` is not assumed to be free or exactly current.

**The restart limitation**
- The daily counter is **not persistent**. It lives in the memory of the Node process, and the process restarts on every deploy, on every crash (an uncaught error exits the process on purpose, see below), whenever Render restarts the instance, and after every spin-down following 15 minutes without traffic. Each restart starts the day at zero.
- I looked for a durable, zero-cost place to keep it and did not implement one. A file on a Render free web service is lost on every restart, redeploy and spin-down, and free services cannot attach a persistent disk. Render's free Postgres expires after 30 days and needs a database client library. Render's free Key Value store is in memory only and loses its data when it restarts. An external free Redis would work but adds an account, credentials and a new failure mode.
- **What the monthly check does about it.** CoinGecko keeps its own counter, so after any restart the next admission reads the credits that are really left. With `CG_MONTHLY_RESERVE_CALLS` set, repeated restarts cannot push the account's remaining credits below the reserve (apart from work already in flight). What it does **not** do is restore the daily pacing: after a restart another full `CG_DAILY_CALL_CAP` is available, so the worst case is one daily cap per restart, down to the reserve. Without the monthly check there is no protection that survives a restart.
- Restarts cannot normally be forced by a visitor: a service receiving traffic is not spun down, the memory guard refuses new investigations before memory runs out, and errors inside a request are caught per request. Treat that as a reason the risk is small, not as a guarantee.

**Authentication, headers and crashes**
- Optional HTTP Basic authentication (above). `/api/health` stays open so platform health checks work; it reveals only whether the CoinGecko key is configured.
- Every response carries `X-Content-Type-Options`, `X-Frame-Options: DENY`, `Referrer-Policy`, `Permissions-Policy`, cross-origin isolation headers and a Content-Security-Policy (`script-src 'self'`, no inline scripts). `Strict-Transport-Security` is added when the proxy reports HTTPS. The policy was derived from reading the frontend and is checked by a test that fails if the frontend gains an inline script or event handler. **It has not been verified in a real browser.** If the interface misbehaves after deployment, set `CSP_MODE=report-only` or `off` and check the browser console. One inline `onerror` attribute (the token logo) was replaced by an equivalent event listener so the policy does not block it.
- A fatal error (uncaught exception or unhandled promise rejection) is logged with secrets redacted and the process **exits with status 1** so the platform restarts it. Nothing is swallowed. SIGTERM and SIGINT close the server gracefully (up to 25 s).

**Deploying on Render Free: required settings**
1. Build command: none (`npm install` is harmless; there are no dependencies). Start command: `npm start`. Node 20.12 or newer. Health check path: `/api/health`.
2. Secrets only in the Render dashboard: `COINGECKO_API_KEY`.
3. Access: `BASIC_AUTH_USER` and `BASIC_AUTH_PASS` (long and random). Give the credentials to judges in the submission notes.
4. Protection: `CG_MONTHLY_RESERVE_CALLS` (a starting value of `250000`), `CG_DAILY_CALL_CAP` (default `5000` or lower).
5. Conservative limits: `INVESTIGATE_MAX_CALLS=100`, `INVESTIGATE_MAX_CONCURRENT=1`, `CG_MIN_CALL_GAP_MS=300`. Leave `TRUSTED_PROXY_HOPS` at 0 until verified.
6. After the first start, check the log. It prints one `Usage protection:` line with the effective settings, and a `Deployment warning:` line if the daily cap is disabled, the monthly check is off, or authentication is missing. Make a first investigation: a `monthly_unverified` refusal means `/key` could not be read.
7. Watch the CoinGecko dashboard for the first days. The provider's own per-key credit limits are not available on this plan.

**Is it safe for unrestricted public use?** No. With authentication on, the monthly reserve set and the limits above, the remaining exposure is bounded and documented: one daily cap per restart, never below the reserve. Without `CG_MONTHLY_RESERVE_CALLS` a restart resets the only effective protection, so do not expose the service publicly without it.

### Frontend on Cloudflare Workers (optional)

The investigation engine does **not** run on Cloudflare. It needs far more than a Workers Free invocation allows (10 ms of CPU time and 50 subrequests per invocation; measured offline in Node, a small investigation used about 100 ms of CPU and a dense one needed more than 50 CoinGecko requests), and its usage protection keeps state in one long-lived process. So the Node backend (`server.js`, for example on Render) keeps the CoinGecko key, the engine and the usage cap, and Cloudflare serves only the frontend:

- `wrangler.jsonc` serves `public/` as static assets and runs `worker/index.js` first for `/api/*`.
- The Worker forwards exactly three routes (`/api/health`, `/api/investigate`, `/api/token`; GET and HEAD only) to the backend. It forwards only the `Accept` and `Authorization` headers, never cookies, refuses anything else under `/api/`, never follows redirects, and takes the upstream origin only from configuration. It adds the same security headers as the backend (`lib/headers.js`) and holds no CoinGecko key.
- An unreachable backend answers 502, a slow one 504 (after 75 s), and a missing or unsafe `BACKEND_URL` answers 503. The frontend itself still loads in every case.
- If the backend has Basic authentication on, the browser's login prompt works through the Worker, because the challenge and the credentials are passed along. The static frontend itself is public.
- The backend sees the Worker's address, not each visitor's, so its per-client rate limits collapse to one shared bucket. Its daily cap, monthly reserve and per-investigation budgets are unaffected.

To deploy (after the backend is running and reachable over https):

```powershell
npx wrangler secret put BACKEND_URL     # paste the backend origin only, for example https://your-service.onrender.com
npx wrangler deploy
```

`name` in `wrangler.jsonc` must match your existing Worker, or a new Worker is created. `wrangler` is run through `npx` and is not a project dependency. Check `/api/health` on the Worker's URL first, then run one small investigation.

## How CoinGecko API is used

CoinGecko API data is the product's only evidence source. All requests are made server-side with the `x-cg-pro-api-key` header.

| Endpoint | Used for |
| --- | --- |
| `/onchain/networks/solana/tokens/{mint}/info` | Token name, symbol, authorities, holder count |
| `/onchain/networks/solana/tokens/{mint}/pools` | Pool discovery (first page), DEX, liquidity, 24 h stats, base/quote token symbols |
| `/onchain/simple/networks/solana/token_price/{mint}` | Token price and 24 h change |
| `/onchain/networks/solana/tokens/{mint}/trades/range` | Swap trades across all pools for the requested period (UNIX-second boundaries, `include_anomalous=false`, cursor pagination) |
| `/onchain/networks/solana/pools/{pool}/liquidity_events` | Liquidity ADD and REMOVE events for supported pools (cursor pagination) |

Attribution: the interface shows "On-chain data provided by GeckoTerminal" and "Powered by CoinGecko API" next to the data, and "Price data by CoinGecko" next to price data, as text links following the [attribution guide](https://brand.coingecko.com/resources/attribution-guide). Understory is an independent project and is not endorsed by CoinGecko.

## How Solana is used

Understory's Solana integration is its use of real Solana on-chain data through CoinGecko's on-chain API:

- Network identifier `solana` on every request.
- Solana token mint addresses as the input, validated as base58.
- Solana DEX pool identification (pool addresses, DEX ids, base/quote mints).
- Solana swap records, with direction computed relative to the investigated mint.
- Solana liquidity-provider ADD/REMOVE events with both pool assets.
- Transaction signatures and addresses link to Solscan.

It has no wallet connection, program or payment features.

## Data coverage and limitations

- **Liquidity events** are available through this integration for **PumpSwap** and **Meteora DAMM v2** pools (CoinGecko, from May 2026 onwards) and, when `HELIUS_API_KEY` is set, **Meteora DLMM** pools (Helius decoded transactions, verified against vault balances; no USD value). Pools on other DEXs are shown as unsupported. That is a coverage gap, not evidence that no liquidity was withdrawn.
- Per-pool LP status is one of: unsupported DEX, not queried (application limit), not queried (pool does not contain the mint), query failed, queried with no events, queried with events, queried but incomplete. A supported DEX does not mean the pool was queried.
- Pool discovery reads only the first page of pools returned by the provider. At most 8 supported pools are queried (highest reported liquidity first), up to 300 events each.
- **Trades:** a request spans at most 30 days. Retrieval uses cursor pagination in **adaptive parallel time slices** (at most 5 at once) inside a budget of API calls, records and time. If every slice finishes, the dataset is **complete**. If a budget is reached or a slice fails, it is marked **partial** and every view states the measured coverage (percentage of the requested period, uncovered gaps, observed start and end, slices complete/partial/failed, why retrieval stopped). Statistics, seller shares and findings use every analysed record; only a bounded subset (the largest sellers' transactions, the largest trades and the newest trades) is sent to the browser, and the timeline says so. A run is reported as 100% only when it is complete; otherwise the figure is capped at 99.9% and the gap count is kept. Record accounting separates provider duplicates, our own slice-boundary re-fetches, malformed records and out-of-window records. Example from a live run: *10,920 trade records retrieved before the API-call budget of 40 calls was reached. 86.0% of the requested 3.0 hours period is covered.* Narrowing the period may improve coverage but does not guarantee complete retrieval.
- **USD values:** missing valuations are counted and never treated as zero. Totals are marked partial or unavailable when needed. A liquidity event's USD value is the combined value of both pool assets.
- **Anomalous trades:** requested with `include_anomalous=false` (the documented default). The provider does not report how many it withheld, so that count is shown as unknown. Any flagged record returned anyway is excluded and counted separately.
- Sender addresses are transaction signers, not verified owners. Timing proximity is not causation.
- All data is provider-reported and not independently verified on-chain.

## Testing

```powershell
npm test                                                   # 303 automated tests (node:test), no network or keys needed
node --env-file=.env scripts/live-check.mjs <mint> 24      # live CoinGecko check: mapped fields vs raw API response
node --env-file=.env scripts/live-check.mjs 8eV23vBiARH2QEWmC2F1EQPV8An69FQCXQXBUdBu8fA1 --from=2026-12-09T02:45 --to=2026-12-09T03:00 --server-budget=20 --max-total-calls=25
node scripts/browser-check.mjs                             # headless Edge/Chrome end-to-end + mobile layout check (server must be running)
```

`live-check.mjs` accounts for every CoinGecko call involved, in two separate parts. **Server calls** are the investigation's own calls (token snapshot, trades, liquidity events, retries), reported by the server as `provider_calls` and limited by the server's `INVESTIGATE_MAX_CALLS`. **Direct comparison calls** are the script's own requests (two `/key` credit reads, one trades comparison page, and one liquidity-events page per queried pool). They bypass the server's gate and budget, so the script counts them itself. The script prints the complete `provider_calls` object, a breakdown of server calls, direct calls and the combined total, and checks that the server total is within its budget, that the per-kind counts sum to the total, and that the trade engine's call count agrees with the trade calls reported. Two options control the limits:

- `--server-budget=N`: the `INVESTIGATE_MAX_CALLS` value the server was started with. The script checks what the server reports against it and refuses to start if the overall ceiling cannot cover `N` plus the script's minimum 3 direct calls.
- `--max-total-calls=N`: the overall ceiling for server calls plus direct calls together (default 40). The script never starts a direct call that would exceed it, lists any skipped comparison as a failure, and fails clearly if the combined total is over it.

The credit-balance change is printed only as secondary corroboration. It is not proof of a call count, because the counter can lag and also counts any other use of the key. The server must be running on `http://localhost:3000`.

The tests use fixtures shaped like the documented CoinGecko responses. They never replace live integration. `live-check.mjs` and `browser-check.mjs` use the real API and a real browser. `browser-check.mjs` also rewrites the screenshots in `docs/screenshots/`.

## Project layout

```
server.js               HTTP server, CoinGecko client, /api/token, /api/investigate, static files
lib/investigate.js      Pool/LP/trade retrieval, normalisation, statistics, payload bounding, findings
lib/retrieval.js        Budgeted time-sliced trade retrieval engine (retry, Retry-After, coverage accounting, cursor-progress checks)
lib/callbudget.js      Per-investigation total call budget and cancellation signal
lib/supervise.js       Hard timeout, cancellation and slot release for one investigation
lib/headers.js         Security headers and Content-Security-Policy, shared by the server and the Worker
worker/index.js        Cloudflare Worker: serves the frontend, forwards /api/* to the backend
wrangler.jsonc         Cloudflare Workers configuration (static assets + the Worker)
lib/gate.js            Process-wide CoinGecko request-start gate
lib/clientip.js       Client identification for rate limiting
lib/usagecap.js       Daily reserve-and-settle accounting, hard send counter, monthly allowance check
lib/security.js       Basic authentication, security headers, process-level error handling
lib/helius.js         Helius client: header-only key, own request gate, per-investigation and daily accounting
lib/dlmmscan.js       Meteora DLMM pool verification (account owner) and paginated Helius scan
lib/dlmm.js           Meteora DLMM transaction classification and vault-balance verification (pure functions)
public/core.js          Pure helpers shared by server, browser and tests (timeline merge, USD sums, coverage text)
public/index.html|app.js|styles.css   Frontend (no framework, no build step)
tests/                  Automated tests and fixtures (tests/fixtures/dlmm-real.json: real Meteora DLMM transactions from Helius)
scripts/                Live and browser verification scripts
```

## Existing-project disclosure (hackathon eligibility)

Understory began as **"Understory — Solana Token Context Agent"**: a token-info and pool-snapshot Q&A tool (`/api/token`, `/api/ask`, and a single-page UI). The `/api/ask` AI route has since been removed from the application. Its files carry a Windows creation timestamp of 1 December 2026, 23:56. This folder is not a Git repository, so there is no commit history to confirm dates.

The **qualifying new, clearly separate feature** is **Exit Forensics**, built on 9 December 2026 (per the file timestamps of the new files):

- `lib/investigate.js`, `public/core.js`, `tests/`, `scripts/`: new.
- Liquidity-provider event retrieval and pool coverage model.
- Swap trade retrieval with partial-coverage tracking and exact time boundaries.
- Deterministic sell-flow statistics, exit timeline, evidence report and exports.
- A rebuilt multi-view interface.

**Owner action:** confirm these dates against your own records (for example the first commit once the repository is created) before submitting. This README does not establish them independently.

## Known limitations and owner actions

- Not yet provided: a deployment URL, repository URL and demo video. These need to be created by the owner.
- This folder is a Git repository (`master`). `.env` is in `.gitignore` and must never be committed; `content/` (a separate clone of CoinGecko guides that is not used by Understory) and `backup/` are ignored too. Before publishing, confirm that `git status` shows no `.env` and decide whether to publish the screenshots in `docs/screenshots/`.
- **The daily CoinGecko cap is in memory and resets on every restart.** A daily cap and an optional monthly-reserve check exist (see *Usage protection*), but a restart (deploy, crash, Render restart, spin-down) resets the daily counter. Only the monthly-reserve check, which reads CoinGecko's own counter, survives a restart, and it is off unless `CG_MONTHLY_RESERVE_CALLS` is set. Per-client rate limits are not a substitute for a global cap. Do not expose a deployment without authentication and the monthly reserve.
- Wallet relationship or funding analysis is not implemented. No coordination claims are made.
- Liquidity events for unsupported DEXs are unavailable.
