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

## The problem

When a token's liquidity and price deteriorate, the usual tools show a falling chart. They do not show what happened underneath: were liquidity providers withdrawing, were there more sells, how many distinct addresses were selling, and did these happen in the same window? Understory answers those questions from records, and states plainly what it could not see.

## Core workflow

1. Enter a Solana mint address and a period (up to 30 days).
2. Understory discovers the token's pools, queries liquidity events for pools on supported DEXs, and retrieves swap trades across all pools.
3. It normalises the records and calculates statistics (buy/sell counts and volume, distinct buyers and sellers, seller concentration, size distribution, activity over time).
4. It merges liquidity events and swaps into one timeline and writes a descriptive report.
5. Optionally, an AI model explains the findings. It receives a compact evidence packet and is instructed not to invent data or give advice.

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
| `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_MODEL` | OpenAI-compatible provider (OpenRouter by default) for the AI explanation. |
| `OPENAI_MAX_TOKENS` | Optional. Default 1200. Raise it for reasoning models. |
| `PORT` | Optional. Default 3000. Hosting platforms set this; the server listens on it on all interfaces. |
| `INVESTIGATE_BUDGET_MS` | Optional. Default 40000. Trade retrieval stops after this long and the dataset is marked partial, so a response lands before typical proxy timeouts. |
| `INVESTIGATE_MAX_CALLS` | Optional. Default 300. Maximum CoinGecko calls (retries included) per investigation. About 1 credit per call. |
| `INVESTIGATE_MAX_RECORDS` | Optional. Default 60000. Retrieval stops starting new calls once this many unique trades are held. |
| `INVESTIGATE_CONCURRENCY` | Optional. Default 5, maximum 5. Parallel time slices. |
| `INVESTIGATE_BROWSER_TRADES` | Optional. Default 3000. Trade records sent to the browser; statistics always use every analysed record. |
| `INVESTIGATE_MAX_CONCURRENT` | Optional. Default 2. Investigations running at once before new ones get HTTP 503. |
| `RATE_LIMIT_INVESTIGATE_PER_MIN`, `RATE_LIMIT_ASK_PER_MIN`, `RATE_LIMIT_TOKEN_PER_MIN` | Optional. Per-client limits (defaults 6, 6, 20). Behind a proxy set `TRUST_PROXY=1` (Render is detected automatically). |
| `MEMORY_SOFT_LIMIT_MB` | Optional. Default 400. New investigations are refused above this resident memory. |

Keys are read only by the Node server. The browser never receives them, and the JSON export and copied report contain no credentials.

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

- **Liquidity events** are available through this integration only for **PumpSwap** and **Meteora DAMM v2** pools, from May 2026 onwards. Pools on other DEXs are shown as unsupported. That is a coverage gap, not evidence that no liquidity was withdrawn.
- Per-pool LP status is one of: unsupported DEX, not queried (application limit), not queried (pool does not contain the mint), query failed, queried with no events, queried with events, queried but incomplete. A supported DEX does not mean the pool was queried.
- Pool discovery reads only the first page of pools returned by the provider. At most 8 supported pools are queried (highest reported liquidity first), up to 300 events each.
- **Trades:** a request spans at most 30 days. Retrieval uses cursor pagination in **adaptive parallel time slices** (at most 5 at once) inside a budget of API calls, records and time. If every slice finishes, the dataset is **complete**. If a budget is reached or a slice fails, it is marked **partial** and every view states the measured coverage (percentage of the requested period, uncovered gaps, observed start and end, slices complete/partial/failed, why retrieval stopped). Statistics, seller shares and findings use every analysed record; only a bounded subset (the largest sellers' transactions, the largest trades and the newest trades) is sent to the browser, and the timeline says so. Example from a live run: *10,920 trade records retrieved before the API-call budget of 40 calls was reached. 86.0% of the requested 3.0 hours period is covered.* Narrowing the period may improve coverage but does not guarantee complete retrieval.
- **USD values:** missing valuations are counted and never treated as zero. Totals are marked partial or unavailable when needed. A liquidity event's USD value is the combined value of both pool assets.
- **Anomalous trades:** requested with `include_anomalous=false` (the documented default). The provider does not report how many it withheld, so that count is shown as unknown. Any flagged record returned anyway is excluded and counted separately.
- Sender addresses are transaction signers, not verified owners. Timing proximity is not causation.
- All data is provider-reported and not independently verified on-chain.

## Testing

```powershell
npm test                                                   # 35 automated tests (node:test), no network or keys needed
node --env-file=.env scripts/live-check.mjs <mint> 24      # live CoinGecko check: mapped fields vs raw API response
node scripts/browser-check.mjs                             # headless Edge/Chrome end-to-end + mobile layout check (server must be running)
```

The tests use fixtures shaped like the documented CoinGecko responses. They never replace live integration. `live-check.mjs` and `browser-check.mjs` use the real API and a real browser. `browser-check.mjs` also rewrites the screenshots in `docs/screenshots/`.

## Project layout

```
server.js               HTTP server, CoinGecko client, /api/token, /api/investigate, /api/ask, static files
lib/investigate.js      Pool/LP/trade retrieval, normalisation, statistics, payload bounding, findings, AI evidence packet
lib/retrieval.js        Budgeted time-sliced trade retrieval engine (retry, Retry-After, coverage accounting)
public/core.js          Pure helpers shared by server, browser and tests (timeline merge, USD sums, coverage text)
public/index.html|app.js|styles.css   Frontend (no framework, no build step)
tests/                  Automated tests and fixtures
scripts/                Live and browser verification scripts
backup/index.original.html            Copy of the original frontend before the rebuild
```

## Existing-project disclosure (hackathon eligibility)

Understory began as **"Understory — Solana Token Context Agent"**: a token-info and pool-snapshot Q&A tool (`/api/token`, `/api/ask`, and a single-page UI). Its files carry a Windows creation timestamp of 1 December 2026, 23:56. This folder is not a Git repository, so there is no commit history to confirm dates.

The **qualifying new, clearly separate feature** is **Exit Forensics**, built on 9 December 2026 (per the file timestamps of the new files):

- `lib/investigate.js`, `public/core.js`, `tests/`, `scripts/`: new.
- Liquidity-provider event retrieval and pool coverage model.
- Swap trade retrieval with partial-coverage tracking and exact time boundaries.
- Deterministic sell-flow statistics, exit timeline, evidence report and exports.
- A rebuilt multi-view interface and AI explanation grounded in the evidence packet.

**Owner action:** confirm these dates against your own records (for example the first commit once the repository is created) before submitting. This README does not establish them independently.

## Known limitations and owner actions

- **AI model:** the AI explanation is optional and the investigation never depends on it. The model in the current `.env` (`liquid/lfm-3-1.7b:free`) is a mandatory-reasoning 1.7B model. It either hits OpenRouter's upstream free-tier rate limit (HTTP 429) or spends the 1,200-token default on reasoning and returns no answer. `nvidia/nemotron-3.5-lightning:free` with `OPENAI_MAX_TOKENS=8000` produced coherent, hedged answers in testing, but free models can still be rate-limited. When the provider fails, the report page says the AI explanation is unavailable and that nothing else depends on it.
- Not yet provided: a deployment URL, repository URL and demo video. These need to be created by the owner.
- This folder is not a Git repository. Before publishing, run `git init`, confirm `.env` is not staged (it is in `.gitignore`), and decide whether to include `content/` (a separate clone of CoinGecko guides that has its own `.git`; it is not used by Understory).
- Wallet relationship or funding analysis is not implemented. No coordination claims are made.
- Liquidity events for unsupported DEXs are unavailable.
