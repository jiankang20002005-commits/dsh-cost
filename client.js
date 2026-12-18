/**
 * Client half of the token-cost bundle: one pill under the message composer.
 *
 * - Tokens: read live from the durable `tokenUsage` session projection (whole
 *   session log, so paging and compaction cannot change the number). No
 *   polling and no model request.
 * - Cost: the Host half folds every billed request of this Session with the
 *   model that produced it, the official rate period at its own timestamp and
 *   the rate snapshot that was in use when the request was recorded. Each
 *   sample is priced once and that amount is accumulated (and persisted), so a
 *   later price-table refresh never rewrites history. The Host serves the
 *   running total on /api/token-cost/session; the pill refreshes it while
 *   visible. No range and no client-side estimate.
 * - Balance: the DeepSeek account wallet through the injected account Remote.
 *   Metadata comes from DSH's own `accountUi.clientMetadata()` (the renderer
 *   has no `process`, so a linked bundle must not guess the client version).
 *   Refreshed every 60 seconds, on account changes, when the page becomes
 *   visible again, and on click; startup/transient failures retry quickly.
 */
window.__ModuleLoader__.load({
  id: '@local/token-cost',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'token-cost'
    const SESSION_ROUTE = '/api/token-cost/session'
    /**
     * Billed-amount re-read cadence. This is a local Host fold, so one read per
     * second is cheap; the token reading itself already updates live from the
     * session projection, so no extra polling is spent on it.
     */
    const COST_MS = 1_000
    const COST_RETRY_MS = 1_000
    const COST_RETRIES = 30
    /**
     * Wallet re-read cadence. The balance is a Platform query, so it stays slower
     * than the local readings; a click or a visible page always refreshes it.
     */
    const BALANCE_MS = 60_000
    /** Retry transient failures (account service still mounting, not-ready)
     * quickly before falling back to the regular 60-second cadence. */
    const BALANCE_RETRY_MS = 5_000
    const BALANCE_RETRIES = 6
    const PULSE_MS = 1_200

    const CSS = [
      '.tc-anchor{display:inline-flex;min-width:0;',
      'font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);',
      'line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));}',
      '.tc-pill{display:inline-flex;align-items:center;gap:6px;box-sizing:border-box;',
      'max-width:100%;padding:1px 8px;border:none;border-radius:var(--dsw-radius-sm,8px);',
      'background:transparent;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));',
      'font:inherit;font-variant-numeric:tabular-nums;line-height:inherit;',
      'white-space:nowrap;cursor:pointer;}',
      '@media (hover:hover){.tc-pill:hover{',
      'background:var(--dsw-alias-interactive-bg-hover,var(--dsw-alias-bg-layer-2));',
      'color:var(--dsw-alias-label-secondary);}}',
      '.tc-pill:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px;}',
      '.tc-pill[aria-busy="true"]{opacity:.65;}',
      '.tc-label{min-width:0;overflow:hidden;text-overflow:ellipsis;}',
      '.tc-sep{color:var(--dsw-alias-separator-primary,currentColor);opacity:.6;margin:0 6px;}',
      '.tc-pulse{opacity:.7;}',
    ].join('')

    const DICTIONARIES = {
      zh: {
        'balance.label': '余额 {value}',
        'period.peak': '高峰时段',
        'period.off': '空闲时段',
        'tip.tokens': '本任务累计 {total} tokens：输入 {input}（缓存命中 {hit}，未命中 {miss}），输出 {output}',
        'tip.cost': '计费：{cost}（每条请求按记录时的官方单价锁定金额，再按模型与时段累计；之后调价不会回改历史）',
        'tip.cost.partial': '计费：{cost}（每条请求按记录时的官方单价锁定累计；另有 {tokens} tokens 没有可用官方单价，未计入）',
        'tip.cost.pending': '正在读取计费…',
        'tip.cost.unavailable': '计费暂不可用：本会话未在宿主运行',
        'tip.cost.error': '计费刷新失败，稍后会自动重试',
        'tip.group': '{model} · {period} · {tokens} → {cost}',
        'tip.rates': '单价/百万 tokens：命中 {hit} · 未命中 {miss} · 输出 {out}',
        'tip.price': '已锁定单价：{source} · 版本 {version}',
        'source.live': '官方价格页',
        'source.builtin': '内置价格表',
        'tip.balance': '余额：充值 {recharge} · 赠送 {bonus}（{time} 更新）',
        'tip.balance.loading': '正在读取余额…',
        'tip.balance.signout': '余额：未登录（在「设置 → 账户」登录 DeepSeek 账号后可显示）',
        'tip.balance.error': '余额读取失败（{reason}），稍后会自动重试；也可点击胶囊重试',
        'balance.unknown': '未知错误',
        'tip.note': '只统计当前会话；累计金额与单价快照会持久化，重启后沿用。子智能体会话与后台任务不计入，中国法定节假日折扣未建模',
        'tip.hint': '点击刷新计费与余额',
      },
      en: {
        'balance.label': 'Bal {value}',
        'period.peak': 'peak',
        'period.off': 'off-peak',
        'tip.tokens': 'This session: {total} tokens — input {input} (cache hit {hit}, miss {miss}), output {output}',
        'tip.cost': 'Billed: {cost} (each request is priced once at the official rate in effect when it was recorded, then accumulated by model and period; later price changes never rewrite history)',
        'tip.cost.partial': 'Billed: {cost} (each request locked at its recorded official rate; {tokens} tokens have no official price and are not included)',
        'tip.cost.pending': 'Reading the billed amount…',
        'tip.cost.unavailable': 'Billed amount unavailable: this session is not live on the Host',
        'tip.cost.error': 'Billed-amount read failed; it retries automatically',
        'tip.group': '{model} · {period} · {tokens} → {cost}',
        'tip.rates': 'rate / 1M tokens: hit {hit} · miss {miss} · output {out}',
        'tip.price': 'Applied rate: {source} · version {version}',
        'source.live': 'official price page',
        'source.builtin': 'built-in price table',
        'tip.balance': 'Balance: recharge {recharge} · bonus {bonus} (updated {time})',
        'tip.balance.loading': 'Reading the balance…',
        'tip.balance.signout': 'Balance: signed out (sign in to the DeepSeek account in Settings → Account)',
        'tip.balance.error': 'Balance read failed ({reason}); it retries automatically, or click the pill to retry',
        'balance.unknown': 'unknown error',
        'tip.note': 'This session only; accumulated amounts and rate snapshots are persisted, so a restart keeps them. Subagent sessions and background jobs are not counted, and Chinese public holiday discounts are not modelled',
        'tip.hint': 'Click to refresh the billed amount and the balance',
      },
    }

    /** @param {number} tokens - count. @returns {string} millions with unit. */
    function formatMillions(tokens) {
      const millions = tokens / 1_000_000
      if (!(millions > 0)) return '0M'
      if (millions < 0.01) return '<0.01M'
      if (millions >= 100) return `${Math.round(millions)}M`
      if (millions >= 10) return `${millions.toFixed(1)}M`
      return `${millions.toFixed(2)}M`
    }

    /** @param {number} cost - CNY amount. @returns {string} bare amount. */
    function formatAmount(cost) {
      if (cost === 0) return '0'
      if (cost < 0.001) return '<0.001'
      if (cost < 1) return cost.toFixed(3)
      return cost.toFixed(2)
    }

    /** @param {number} value - exact count. @returns {string} grouped count. */
    function formatExact(value) {
      return Math.round(value).toLocaleString()
    }

    /**
     * Resolve the running DSH build version for the account metadata.
     *
     * DSH's own client bundles have `process.env.DSH_CLIENT_VERSION` replaced
     * at build time. A linked third-party bundle is loaded as raw JavaScript:
     * `process` is undefined in the renderer, so the old fallback always sent
     * the made-up version "1.0.0". Read the boot payload DSH injects into the
     * page instead, and only then keep the conservative fallback.
     * @returns {string} client build version.
     */
    function clientVersion() {
      try {
        if (typeof process !== 'undefined' && process !== null && process.env !== undefined && process.env !== null) {
          const value = process.env.DSH_CLIENT_VERSION
          if (typeof value === 'string' && value !== '') return value
        }
      } catch (_error) {
        // The renderer normally has no process object.
      }
      try {
        const boot = globalThis.__DSH_BOOT__
        const release = boot !== null && typeof boot === 'object' ? boot.release : undefined
        const value = release !== null && typeof release === 'object' ? release.version : undefined
        if (typeof value === 'string' && value !== '') return value
      } catch (_error) {
        // An older/minimal page may not expose the boot payload.
      }
      return '1.0.0'
    }

    /** @param {object} ctx - client plugin context. @returns {object|undefined} official account UI extension. */
    function accountUiOf(ctx) {
      try {
        const value = typeof ctx.get === 'function' ? ctx.get('accountUi') : undefined
        if (value !== undefined && value !== null) return value
      } catch (_error) {
        // Optional on minimal clients.
      }
      try {
        const value = ctx.accountUi
        return value === undefined ? undefined : value
      } catch (_error) {
        return undefined
      }
    }

    /**
     * Build the client metadata the account Remote expects. Prefer DSH's own
     * `accountUi.clientMetadata()`, which carries the version compiled into the
     * running official build, then fall back to the boot payload/timezone.
     * @param {object} ctx - client plugin context.
     * @param {string} locale - active UI locale.
     * @returns {{ version: string, locale: string, timezoneOffsetSeconds: number }} metadata.
     */
    function accountMetadata(ctx, locale) {
      const ui = accountUiOf(ctx)
      if (ui !== undefined && ui !== null && typeof ui.clientMetadata === 'function') {
        try {
          const metadata = ui.clientMetadata(locale)
          if (metadata !== null && typeof metadata === 'object'
            && typeof metadata.version === 'string' && metadata.version !== ''
            && typeof metadata.locale === 'string'
            && typeof metadata.timezoneOffsetSeconds === 'number' && Number.isFinite(metadata.timezoneOffsetSeconds)) {
            return metadata
          }
        } catch (_error) {
          // Fall through to the boot/timezone metadata below.
        }
      }
      return {
        version: clientVersion(),
        locale,
        // Date.getTimezoneOffset reports minutes west of UTC; the Platform wants seconds east.
        timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
      }
    }

    /** @param {object} ctx - client plugin context. @returns {string|undefined} active UI locale. */
    function activeLocale(ctx) {
      try {
        const locale = ctx.locale
        const snapshot = locale !== undefined && locale !== null && typeof locale.getSnapshot === 'function'
          ? locale.getSnapshot() : undefined
        if (snapshot !== null && snapshot !== undefined && typeof snapshot.active === 'string' && snapshot.active !== '') {
          return snapshot.active
        }
      } catch (_error) {
        // Fall back to English below.
      }
      return undefined
    }

    /**
     * Locate the account Remote namespace. With `remote.account` declared in the
     * plugin's inject list Cordis exposes it as `ctx.remote.account`; keep the
     * service lookup as a fallback for older hosts.
     * @param {object} ctx - client plugin context.
     * @returns {object|undefined} namespace exposing getBalance.
     */
    function accountRemoteOf(ctx) {
      try {
        const remote = ctx.remote
        const account = remote === undefined || remote === null ? undefined : remote.account
        if (account !== undefined && account !== null && typeof account.getBalance === 'function') return account
      } catch (_error) {
        // Try ctx.get below.
      }
      try {
        const account = typeof ctx.get === 'function' ? ctx.get('remote.account') : undefined
        if (account !== undefined && account !== null && typeof account.getBalance === 'function') return account
      } catch (_error) {
        // Account Remote is unavailable in this client.
      }
      return undefined
    }

    /** @param {object} ctx - client plugin context. @returns {string|undefined} official account view status. */
    function accountViewStatus(ctx) {
      try {
        const ui = accountUiOf(ctx)
        const snapshot = ui !== undefined && ui !== null && typeof ui.getSnapshot === 'function' ? ui.getSnapshot() : undefined
        const view = snapshot !== null && snapshot !== undefined ? snapshot.view : undefined
        if (view !== null && view !== undefined && typeof view.status === 'string') return view.status
      } catch (_error) {
        // Treat an unreadable view as unknown.
      }
      return undefined
    }

    /** @param {unknown} result - failed RemoteResult. @returns {string} bounded, non-secret diagnostic text. */
    function remoteFailureReason(result) {
      if (result === null || result === undefined) return 'empty response'
      if (typeof result === 'object') {
        const error = result.error
        if (typeof error === 'string' && error !== '') return error.slice(0, 120)
        if (error !== null && typeof error === 'object') {
          if (typeof error.code === 'string' && error.code !== '') return error.code.slice(0, 120)
          if (typeof error.message === 'string' && error.message !== '') return error.message.slice(0, 120)
        }
      }
      return 'invalid response'
    }

    /**
     * Contract the billed amount for one live Session from the Host fold.
     * @param {string|undefined} sessionId - the dock's Session identity.
     * @returns {[object, () => void]} state plus a manual refresh function.
     */
    function useSessionCost(sessionId) {
      const [state, setState] = React.useState({
        status: 'loading', cost: null, unpriced: 0, groups: [], priceVersions: [], pricing: null, readAt: 0, stale: false, seq: -1,
      })
      const alive = React.useRef(true)
      const runner = React.useRef(() => {})

      React.useEffect(() => {
        alive.current = true
        if (sessionId === undefined || sessionId === null || String(sessionId) === '') {
          setState({ status: 'unavailable', cost: null, unpriced: 0, groups: [], priceVersions: [], pricing: null, readAt: 0, stale: false, seq: -1 })
          return () => { alive.current = false }
        }
        let reading = false
        let retry = null
        let attempts = 0
        const schedule = () => {
          if (attempts >= COST_RETRIES) return
          attempts += 1
          if (retry !== null) clearTimeout(retry)
          retry = setTimeout(() => { void read() }, COST_RETRY_MS)
        }
        const read = async () => {
          if (reading) return
          reading = true
          try {
            const response = await fetch(`${SESSION_ROUTE}?session=${encodeURIComponent(String(sessionId))}`, {
              headers: { accept: 'application/json' },
            })
            const data = response.ok ? await response.json() : null
            if (!alive.current) return
            if (data === null || data.ok !== true) {
              setState((previous) => previous.status === 'ready'
                ? { ...previous, stale: true }
                : { status: 'unavailable', cost: null, unpriced: 0, groups: [], priceVersions: [], pricing: null, readAt: 0, stale: false, seq: -1 })
              schedule()
              return
            }
            attempts = 0
            const next = {
              status: 'ready',
              cost: typeof data.costCNY === 'number' && Number.isFinite(data.costCNY) ? data.costCNY : null,
              unpriced: typeof data.unpricedTokens === 'number' && Number.isFinite(data.unpricedTokens) ? data.unpricedTokens : 0,
              groups: Array.isArray(data.groups) ? data.groups : [],
              priceVersions: Array.isArray(data.priceVersions) ? data.priceVersions : [],
              pricing: data.pricing !== null && typeof data.pricing === 'object' ? data.pricing : null,
              readAt: Date.now(),
              stale: false,
              seq: typeof data.asOfSeq === 'number' ? data.asOfSeq : -1,
            }
            // One read per second must not re-render when the fold has not moved.
            setState((previous) => (previous.status === 'ready'
              && previous.stale === false
              && previous.cost === next.cost
              && previous.unpriced === next.unpriced
              && previous.seq === next.seq
              && JSON.stringify(previous.priceVersions) === JSON.stringify(next.priceVersions)
              && (previous.pricing === null) === (next.pricing === null)
              && (previous.pricing === null
                || (previous.pricing.checkedAt === next.pricing.checkedAt && previous.pricing.live === next.pricing.live))
              ? previous
              : next))
          } catch (_error) {
            if (!alive.current) return
            setState((previous) => (previous.status === 'ready'
              ? { ...previous, stale: true }
              : { status: 'error', cost: null, unpriced: 0, groups: [], priceVersions: [], pricing: null, readAt: 0, stale: false, seq: -1 }))
            schedule()
          } finally {
            reading = false
          }
        }
        runner.current = () => { attempts = 0; void read() }
        void read()
        const timer = setInterval(() => { void read() }, COST_MS)
        const onVisible = () => {
          if (document.visibilityState === 'visible') void read()
        }
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
        return () => {
          alive.current = false
          clearInterval(timer)
          if (retry !== null) clearTimeout(retry)
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
        }
      }, [sessionId])

      const refresh = React.useCallback(() => { runner.current() }, [])
      return [state, refresh]
    }

    /**
     * Spelled-out wallet summary for the currently displayed currency.
     * @param {object} balance - `AccountDetails['balance']` when ready.
     * @returns {{ currency: string, recharge: number, bonus: number, total: number }} summary.
     */
    function summarizeWallets(balance) {
      const collected = []
      const push = (list, kind) => {
        if (!Array.isArray(list)) return
        for (const item of list) {
          if (item === null || typeof item !== 'object') continue
          if (typeof item.balance !== 'string' && typeof item.balance !== 'number') continue
          const amount = Number(item.balance)
          if (!Number.isFinite(amount)) continue
          collected.push({ currency: item.currency === 'USD' ? 'USD' : 'CNY', kind, amount })
        }
      }
      push(balance.value, 'recharge')
      push(balance.bonusWallets, 'bonus')
      // A successful (`status: 'ready'`) balance query with no wallet rows is a
      // real zero for a signed-in account, not a read failure. The old code
      // returned null here, which made exactly-zero accounts show "—" forever.
      if (collected.length === 0) return { currency: 'CNY', recharge: 0, bonus: 0, total: 0 }
      const currency = collected.some((wallet) => wallet.currency === 'CNY') ? 'CNY' : collected[0].currency
      const same = collected.filter((wallet) => wallet.currency === currency)
      const recharge = same.filter((wallet) => wallet.kind === 'recharge').reduce((sum, wallet) => sum + wallet.amount, 0)
      const bonus = same.filter((wallet) => wallet.kind === 'bonus').reduce((sum, wallet) => sum + wallet.amount, 0)
      return { currency, recharge, bonus, total: recharge + bonus }
    }

    /** @param {{currency: string, total: number}} wallet - summary. @returns {string} money text. */
    function moneyText(wallet) {
      const symbol = wallet.currency === 'USD' ? '$' : '¥'
      return `${symbol}${wallet.total.toFixed(2)}`
    }

    /** @param {number} time - epoch milliseconds. @returns {string} HH:MM. */
    function clockText(time) {
      if (!(time > 0)) return '—'
      const date = new Date(time)
      return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
    }

    /**
     * Read the DeepSeek account wallet through the injected account Remote.
     *
     * The previous version had three concrete failure modes on fresh installs:
     * (1) the plugin did not declare `remote.account` in its Cordis inject list,
     * so the namespace could be missing depending on client load order;
     * (2) the renderer has no `process`, so the account metadata always sent the
     * wrong client version "1.0.0"; and (3) a null response during account
     * startup was finalised as "signed out" with no quick retry, while a ready
     * empty wallet list was finalised as failure/null. This hook fixes all
     * three, reads metadata from DSH's own accountUi extension when present,
     * retries transient failures quickly, and refreshes when the account view
     * changes (login/logout) or becomes visible again.
     * @param {object} ctx - client plugin context.
     * @returns {[object, () => void]} state plus a manual refresh function.
     */
    function useBalance(ctx) {
      const [state, setState] = React.useState({ status: 'loading', readAt: 0, wallet: null, reading: false, reason: '' })
      const alive = React.useRef(true)
      const runner = React.useRef(() => {})

      React.useEffect(() => {
        alive.current = true
        let disposed = false
        let retries = 0
        let retryTimer = null
        let reading = false
        let reread = false
        const detach = []

        const clearRetry = () => {
          if (retryTimer !== null) {
            clearTimeout(retryTimer)
            retryTimer = null
          }
        }

        const finish = (status, wallet, reason) => {
          reading = false
          if (!alive.current || disposed) return
          setState({
            status,
            readAt: Date.now(),
            wallet: wallet === undefined || wallet === null ? null : wallet,
            reading: false,
            reason: typeof reason === 'string' ? reason : '',
          })
        }

        const scheduleFastRetry = () => {
          if (disposed || retries >= BALANCE_RETRIES) return false
          retries += 1
          clearRetry()
          retryTimer = setTimeout(() => {
            retryTimer = null
            void read()
          }, BALANCE_RETRY_MS)
          return true
        }

        const read = async () => {
          if (reading || disposed) return
          const namespace = accountRemoteOf(ctx)
          if (namespace === undefined) {
            if (!scheduleFastRetry()) finish('unavailable', null, 'account service unavailable')
            return
          }
          reading = true
          if (alive.current) setState((previous) => (previous.reading ? previous : { ...previous, reading: true }))
          try {
            const locale = activeLocale(ctx)
            const result = await namespace.getBalance(accountMetadata(ctx, locale === undefined ? 'en' : locale))
            if (!alive.current || disposed) return
            if (result === null || result === undefined || result.ok !== true) {
              const reason = remoteFailureReason(result)
              if (!scheduleFastRetry()) finish('error', null, reason)
              return
            }
            const value = result.value
            if (value === null || value === undefined) {
              // null = signed out OR account/credential state still starting up.
              const view = accountViewStatus(ctx)
              if (view === 'signed-out' || (view === undefined && accountUiOf(ctx) === undefined)) {
                retries = 0
                finish('signed-out', null)
                return
              }
              if (view === 'credential-stored' || view === undefined) {
                if (!scheduleFastRetry()) finish('error', null, 'account not ready')
                return
              }
              retries = 0
              finish('signed-out', null)
              return
            }
            if (value.status !== 'ready') {
              if (!scheduleFastRetry()) finish('error', null, 'balance query failed')
              return
            }
            retries = 0
            finish('ready', summarizeWallets(value))
          } catch (error) {
            if (!alive.current || disposed) return
            const reason = error instanceof Error && typeof error.message === 'string' && error.message !== ''
              ? error.message.slice(0, 120) : 'balance read threw'
            if (!scheduleFastRetry()) finish('error', null, reason)
          } finally {
            reading = false
            if (alive.current && !disposed) {
              setState((previous) => (previous.reading ? { ...previous, reading: false } : previous))
            }
            if (reread && !disposed) {
              reread = false
              clearRetry()
              void read()
            }
          }
        }

        const requestRead = (fresh) => {
          if (fresh) {
            retries = 0
            clearRetry()
          }
          if (reading) {
            reread = true
            return
          }
          void read()
        }

        runner.current = () => { requestRead(true) }
        const onVisible = () => {
          if (document.visibilityState === 'visible') requestRead(true)
        }
        const onOnline = () => { requestRead(true) }
        const onAccountChange = () => { requestRead(true) }
        const onAccountRefresh = () => { requestRead(true) }

        try {
          if (typeof ctx.on === 'function') {
            for (const [name, listener] of [['account-ui/change', onAccountChange], ['account-ui/refresh', onAccountRefresh]]) {
              const dispose = ctx.on(name, listener)
              if (typeof dispose === 'function') detach.push(dispose)
            }
          }
        } catch (_error) {
          // Account UI events are an optimization; the 60-second poll still works.
        }
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('online', onOnline)
        }
        requestRead(true)
        const timer = setInterval(() => { requestRead(true) }, BALANCE_MS)
        return () => {
          disposed = true
          alive.current = false
          clearInterval(timer)
          clearRetry()
          for (const dispose of detach) {
            try { dispose() } catch (_error) { /* already disposed with the plugin */ }
          }
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
          if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener('online', onOnline)
          }
        }
      }, [])

      const refresh = React.useCallback(() => { runner.current() }, [])
      return [state, refresh]
    }

    /**
     * Build the dock component bound to one plugin context.
     * @param {object} ctx - client plugin context.
     * @returns {import('react').FunctionComponent<Record<string, unknown>>} the pill.
     */
    function createPill(ctx) {
      const useNothing = () => undefined

      function TokenCostPill(props) {
        const readProjection = typeof props.useProjection === 'function' ? props.useProjection : useNothing
        const usage = readProjection('tokenUsage')
        const translate = typeof props.t === 'function' ? props.t : (key) => key
        const [pulse, setPulse] = React.useState(false)
        const [cost, refreshCost] = useSessionCost(props.sessionId)
        const [balance, refreshBalance] = useBalance(ctx)

        React.useEffect(() => {
          if (!pulse) return undefined
          const timer = setTimeout(() => { setPulse(false) }, PULSE_MS)
          return () => { clearTimeout(timer) }
        }, [pulse])

        const billed = usage === null || usage === undefined
          ? null
          : usage.uncachedInputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + usage.outputTokens
        const tokensText = billed === null ? '—' : formatMillions(billed)
        const costValue = cost.cost === null ? '—' : `¥${formatAmount(cost.cost)}${cost.unpriced > 0 ? '+' : ''}`
        const balanceText = balance.wallet === null
          ? translate('balance.label', { value: '—' })
          : translate('balance.label', { value: moneyText(balance.wallet) })

        const lines = []
        if (billed === null) {
          lines.push(translate('tip.tokens', { total: '—', input: '—', hit: '—', miss: '—', output: '—' }))
        } else {
          lines.push(translate('tip.tokens', {
            total: formatMillions(billed),
            input: formatExact(usage.uncachedInputTokens + usage.cacheReadTokens + usage.cacheWriteTokens),
            hit: formatExact(usage.cacheReadTokens),
            miss: formatExact(usage.uncachedInputTokens + usage.cacheWriteTokens),
            output: formatExact(usage.outputTokens),
          }))
        }
        if (cost.status === 'ready') {
          lines.push(cost.cost !== null && cost.unpriced > 0
            ? translate('tip.cost.partial', { cost: `¥${formatAmount(cost.cost)}`, tokens: formatExact(cost.unpriced) })
            : translate('tip.cost', { cost: cost.cost === null ? '—' : `¥${formatAmount(cost.cost)}` }))
          for (const group of cost.groups.slice(0, 3)) {
            const tokens = typeof group.tokens === 'number' ? group.tokens : 0
            lines.push(translate('tip.group', {
              model: typeof group.model === 'string' ? group.model : '—',
              period: translate(group.period === 'peak' ? 'period.peak' : 'period.off'),
              tokens: formatMillions(tokens),
              cost: typeof group.costCNY === 'number' ? `¥${formatAmount(group.costCNY)}` : '—',
            }))
            if (group.rate !== null && group.rate !== undefined && typeof group.rate === 'object') {
              const rateNumber = (value) => (typeof value === 'number' && Number.isFinite(value) ? String(value) : '—')
              lines.push(translate('tip.rates', {
                hit: rateNumber(group.rate.cacheHit),
                miss: rateNumber(group.rate.cacheMiss),
                out: rateNumber(group.rate.output),
              }))
            }
          }
          const versions = Array.isArray(cost.priceVersions) ? cost.priceVersions : []
          if (versions.length > 0) {
            for (const snapshot of versions.slice(0, 4)) {
              if (snapshot === null || typeof snapshot !== 'object') continue
              lines.push(translate('tip.price', {
                source: translate(snapshot.live === true ? 'source.live' : 'source.builtin'),
                version: typeof snapshot.version === 'string' && snapshot.version !== '' ? snapshot.version.slice(0, 10) : '—',
              }))
            }
          } else if (cost.pricing !== null) {
            lines.push(translate('tip.price', {
              source: translate(cost.pricing.live === true ? 'source.live' : 'source.builtin'),
              version: typeof cost.pricing.checkedAt === 'string' && cost.pricing.checkedAt !== '' ? cost.pricing.checkedAt.slice(0, 10) : '—',
            }))
          }
        } else if (cost.status === 'loading') {
          lines.push(translate('tip.cost.pending'))
        } else if (cost.status === 'error') {
          lines.push(translate('tip.cost.error'))
        } else {
          lines.push(translate('tip.cost.unavailable'))
        }
        if (balance.status === 'ready' && balance.wallet !== null) {
          const symbol = balance.wallet.currency === 'USD' ? '$' : '¥'
          lines.push(translate('tip.balance', {
            recharge: `${symbol}${balance.wallet.recharge.toFixed(2)}`,
            bonus: `${symbol}${balance.wallet.bonus.toFixed(2)}`,
            time: clockText(balance.readAt),
          }))
        } else if (balance.status === 'loading') {
          lines.push(translate('tip.balance.loading'))
        } else if (balance.status === 'signed-out') {
          lines.push(translate('tip.balance.signout'))
        } else {
          const reason = typeof balance.reason === 'string' && balance.reason !== ''
            ? balance.reason
            : translate('balance.unknown')
          lines.push(translate('tip.balance.error', { reason }))
        }
        lines.push(translate('tip.note'))
        lines.push(translate('tip.hint'))

        const children = [
          h('span', { key: 'tokens' }, tokensText),
          h('span', { key: 'sep-cost', className: 'tc-sep', 'aria-hidden': true }, '·'),
          h('span', { key: 'cost' }, costValue),
          h('span', { key: 'sep-balance', className: 'tc-sep', 'aria-hidden': true }, '·'),
          pulse ? h('span', { key: 'pulse', className: 'tc-pulse', 'aria-hidden': true }, '↻') : null,
          h('span', { key: 'balance' }, balanceText),
        ].filter((child) => child !== null)

        return h(React.Fragment, null,
          h('style', { key: 'style' }, CSS),
          h('span', { key: 'anchor', className: 'tc-anchor' },
            h('button', {
              type: 'button',
              className: 'tc-pill',
              'data-composer-stat': 'token-cost',
              title: lines.join('\n'),
              'aria-label': lines.join(' · '),
              'aria-busy': balance.reading ? 'true' : 'false',
              onClick: () => {
                setPulse(true)
                refreshCost()
                refreshBalance()
              },
            },
            h('span', { key: 'label', className: 'tc-label' }, ...children))))
      }

      TokenCostPill.displayName = 'TokenCostPill'
      return TokenCostPill
    }

    return {
      // `remote.account` is a real Cordis service: declare it (and its parent
      // `remote`) so this plugin waits for it on a fresh client boot instead of
      // racing the account assembly and losing the namespace.
      inject: ['slots', 'locale', 'remote', 'remote.account'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, DICTIONARIES), 'token-cost: dictionaries')
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'token-cost',
          order: 2,
          locale: NS,
        }, createPill(ctx)))
      },
    }
  },
})
