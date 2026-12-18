# Token cost meter

Adds one pill to the composer dock below the message input: this session's cumulative tokens in millions, the cumulative amount those requests were billed in RMB, and the DeepSeek account balance, e.g. `0.42M · ¥0.53 · 余额 ¥12.34`.

## Where it appears

The pill sits in the same row as the shipped activity and usage readings under the message input. It is per session: switching sessions switches the numbers.

## What each figure is

- **Tokens** — the sum of the four billed buckets of the session's durable `tokenUsage` projection: uncached input, cache-read input, cache-write input, and output. It comes from the whole committed log, so paging and compaction cannot change it, and it updates live with no polling.
- **Billed amount** — how much the DeepSeek account was charged for this session, accumulated request by request. The Host half folds every settled request: the provider-reported usage, the model that produced it (`assistant/message` source, or the latest `request/header` for an attempt that settled no message), and the official rate period at that request's own timestamp (Beijing time Monday–Friday 09:00–12:00 and 14:00–18:00 is peak, everything else off-peak).
  - **Priced once, then frozen.** When a usage sample is recorded, the Host looks up the price table in use at that moment and stores a rate snapshot with the sample: canonical model id, cache-hit rate, cache-miss rate, output rate, table version and live/builtin flag. The sample's amount is computed once and added to its accumulator. The total is the sum of those stored amounts across models, peak/off-peak periods and price-table versions. Refreshing the official price table only changes the rates used for **new** samples; it never recomputes an existing group, so an unchanged token count keeps an unchanged amount.
  - **Retries replace, they do not double count.** A retried step replaces its previous sample (the replacement also follows `llm/retry-started`). The old sample is removed from the accumulator that was keyed by its own frozen rate snapshot; the surviving sample is priced with the table in use when it was recorded.
  - **Persisted, not just in memory.** The fold, including every frozen rate snapshot, group amount, `last` sample and last processed `seq`, is saved to `./.data/sessions/<session>.json` (the file name is URI-encoded, or a SHA-256 of long/awkward ids). On remount or app restart the Host restores that ledger and only applies session events after its `seq`; it does not reprice history with the newer table. The last good official table is cached in `./.data/pricing.json`, so a restart also keeps using the last fetched table before the first network refresh succeeds. Deleting `./.data/` resets this memory: the next fold will rebuild from the session log with whatever table is then in use.
  - Route: `GET /api/token-cost/session?session=<id>` returns `costCNY`, `pricedTokens`, `unpricedTokens`, the per-model/per-period groups (each with `tokens`, `costCNY`, the frozen `rate` and its `pricing` version), `priceVersions` (the applied table snapshots with their totals), `asOfSeq`, the latest table `pricing` (for new samples only) and `ledger.persisted`. The pill polls it every second, on page visibility, and on click; an unchanged fold does not re-render.
  - Prices: the Host re-reads the public price page `https://api-docs.deepseek.com/zh-cn/quick_start/pricing.md` at startup and every 12 hours (a failed attempt retries after 30 minutes) and serves the normalized table on `/api/token-cost/pricing`; before any live table exists it uses a built-in copy of the official table (version `2026-12-10`). The fetch time is used as the snapshot's `version`/`checkedAt` (the official page exposes no separate effective timestamp).
  - Only `deepseek*` provider routes are priced. The documented legacy ids `deepseek-v4-flash` and `deepseek-v4-flash-vision-exp` are billed as `deepseek-flash`.
  - If some tokens belong to a route without an official price, the amount shows a trailing `+` (for example `¥0.53+`) and the tooltip lists them; those tokens are never guessed. If a later table learns that model, only new samples use it; already recorded unpriced tokens stay unpriced (no retroactive re-pricing).
- **Balance** — the DeepSeek account wallet read through the app's existing `remote.account` Remote (recharge + bonus in the wallet currency). The plugin declares `remote` and `remote.account` in its Cordis `inject` list, so on a fresh client boot it waits for the account namespace instead of racing its mount, and it builds the request metadata with DSH's own `accountUi.clientMetadata(locale)` extension (the renderer has no `process`, so a raw linked bundle cannot read `process.env.DSH_CLIENT_VERSION`; the previous fallback always sent a made-up `1.0.0`). If `accountUi` is not available it reads the running version from DSH's `__DSH_BOOT__.release.version` and the browser timezone.
  - Transient failures (account still starting, Remote error, or a null result while the official account view is not signed out) retry every 5 seconds up to 6 times before settling on an error; a successful read restores the fast-retry budget. The hook also watches `account-ui/change` / `account-ui/refresh` events, page visibility and `online` so login/logout/returning to the app refresh promptly. The normal cadence is every 60 seconds and clicking the pill refreshes immediately.
  - A successful `status: 'ready'` balance with no wallet rows is treated as zero, not as a failed read; a zero-valued wallet (for example `{currency:'CNY', balance:'0'}`) also displays as `¥0.00`. Failure states show a bounded reason in the tooltip (for example `account not ready` or a Remote error code) instead of silently showing `—`. Without a signed-in account the pill shows `—` and the tooltip points to Settings → Account. The balance is a Platform query, so it is deliberately slower than the local readings; change `BALANCE_MS` in `client.js` to make it faster, at the cost of more Platform requests.

## Refresh cadence

| Reading | Cadence |
|---|---|
| Tokens | live from the session projection (no polling) |
| Billed amount | every second (local Host fold / ledger read) |
| Balance | every 60 seconds, on page visibility, and on click |
| Price table | every 12 hours (Host fetch of the public price page; 30-minute retry on failure) |
| Ledger write | coalesced, at most ~5 per second per changed session, plus a flush on plugin unload |

The Host half makes one plain HTTP GET of the public documentation page every 12 hours. The plugin makes no model request and registers no tool, prompt section, or agent-visible state.

## Known limits

- The billed amount is computed from provider-reported usage; it does not read the platform's billing records.
- Chinese public holidays bill as off-peak, which this plugin does not model, so a weekday-holiday request is priced as peak.
- A price change is attributed to when this plugin learned it (the fetch/cache time), since the official table gives no effective timestamp. Requests recorded before a refresh use the previous snapshot; requests recorded after it use the new one.
- The very first time this version sees a session that has no ledger, all existing history is folded with the table in use at that moment (the cached live table if present, otherwise built-in) and frozen from then on. Deleting `./.data/` has the same one-time re-base effect.
- Only the current session is counted. Subagent sessions and background jobs have their own logs and are excluded. A forked session inherits its source's history, so its amount includes the tokens of that inherited prefix (the shipped token-usage projection behaves the same way).
- A non-DeepSeek provider, or a model id with no official DeepSeek price, contributes no amount (shown as `+`).
- The wallet shown is the signed-in DeepSeek account balance, not an API-key-only balance.

## Files and version history

- `index.js` — Host: pricing fetch/cache, the pure price/fold/summary functions, the ledger store; exports `parsePricing`, `isPeakTime`, `resolveCard`, `priceUsage`, `createSessionCost`, `applyEvent`, `summarizeCost`, `serializeLedger`, `restoreSessionCost`, `ledgerFileName`, `createLedgerStore`.
- `client.js` — Client: the pill, its polling and tooltip; shows the locked rates and the applied price-table versions.
- `1.3.1` — balance fix for fresh installs: declare `remote`/`remote.account` inject services, use `accountUi.clientMetadata(locale)` (or the `__DSH_BOOT__` release) for the real DSH client version instead of the unreachable `process.env` fallback, quick-retry startup/transient failures, refresh on account changes/online, and treat ready zero/empty wallets as `¥0.00`; failure tooltip now includes a bounded reason.
- `1.3.0` — per-sample frozen rate snapshot + durable ledger + pricing cache; later price-table refreshes no longer reprice earlier requests, peak/off-peak and different price versions accumulate into the session total. Tooltip shows locked rates.
- `1.2.0` — 1-second cost polling, removed a stale clock tick state.
- `1.1.0` — Host per-request fold and single amount (removed the earlier range estimate).
- `1.0.0` — initial client-side estimate.
