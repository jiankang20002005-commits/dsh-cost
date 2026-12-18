/**
 * Host half of the token-cost bundle.
 *
 * Three jobs:
 *
 * 1. Price source: the browser half cannot read the official DeepSeek price
 *    page (cross-origin), so this half fetches the public price table at
 *    activation and every REFRESH_MS and keeps the last good copy on disk.
 * 2. Billing: it folds every Session's own `assistant/message`/`assistant/attempt`
 *    usage sample with the model that produced it and the official rate period
 *    at that event's timestamp. Each sample is priced once, with the table that
 *    was in use when the sample was recorded, and that rate snapshot is stored
 *    with the sample. Later price-table refreshes only affect new samples.
 * 3. Persistence: the fold (including the frozen rates and amounts) is saved to
 *    `./.data/sessions/<session>.json`, so remounting the plugin or restarting
 *    the app restores the already accumulated amount instead of repricing
 *    history with a newer table. The last good price table is cached in
 *    `./.data/pricing.json` for the same reason.
 *
 * No model request is ever made; the only network work is one plain HTTP GET
 * of the public documentation page every REFRESH_MS.
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Official Chinese price page as Markdown; the HTML page renders the same table. */
const PRICING_URL = 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing.md'
/** Same-origin route serving the normalized price table. Exact matches win over prefix routes. */
const PRICING_ROUTE = '/api/token-cost/pricing'
/** Same-origin route serving one live Session's billed amount. */
const SESSION_ROUTE = '/api/token-cost/session'
/** Daily-ish refresh: official prices change rarely, so this stays cheap. */
const REFRESH_MS = 12 * 60 * 60 * 1000
/** A failed fetch retries sooner than the full period. */
const RETRY_MS = 30 * 60 * 1000
/** Let the Host finish booting before the first outbound request. */
const START_DELAY_MS = 5000
const FETCH_TIMEOUT_MS = 15000
/** Beijing timezone offset used for the official peak window. */
const BEIJING_OFFSET_MS = 8 * 3_600_000
/** Coalesce bursts of session events into one ledger write. */
const PERSIST_DEBOUNCE_MS = 200
/** Ledger format version. Bump only together with a migration. */
const LEDGER_SCHEMA = 1
/** Where this bundle keeps its own durable state (inside the workspace package). */
const DEFAULT_DATA_DIR = fileURLToPath(new URL('./.data/', import.meta.url))

/** Official legacy ids the price page says are served and billed as Flash. */
const MODEL_ALIASES = {
  'deepseek-v4-flash': 'deepseek-flash',
  'deepseek-v4-flash-vision-exp': 'deepseek-flash',
}

/**
 * Official CNY list prices per 1M tokens, checked 2026-12-10 against
 * https://api-docs.deepseek.com/zh-cn/quick_start/pricing .
 * Used until (or unless) the live page has been fetched successfully.
 */
const BUILTIN_PRICING = {
  'deepseek-flash': {
    cacheHit: { peak: 0.04, offPeak: 0.02 },
    cacheMiss: { peak: 2, offPeak: 1 },
    output: { peak: 8, offPeak: 4 },
  },
  'deepseek-v4-pro': {
    cacheHit: { peak: 0.3, offPeak: 0.15 },
    cacheMiss: { peak: 9, offPeak: 4.5 },
    output: { peak: 27, offPeak: 13.5 },
  },
}
const BUILTIN_VERSION = '2026-12-10'
/** Pricing context used when no live table has ever been loaded. */
const BUILTIN_SNAPSHOT = { models: BUILTIN_PRICING, version: BUILTIN_VERSION, live: false }

/**
 * Split one Markdown table line into trimmed cells.
 * @param {string} line - raw line.
 * @returns {string[]} cells without the leading and trailing pipes.
 */
function tableCells(line) {
  const trimmed = line.trim()
  return trimmed.split('|').slice(1, -1).map((cell) => cell.trim())
}

/**
 * Parse the official Markdown price table into per-model CNY rates.
 *
 * The table has label columns (价格 / bucket / period) followed by one column
 * per model; the model ids sit in the 模型 header row. Only complete rows are
 * accepted, so a layout change degrades to "no live table" instead of a wrong
 * one.
 *
 * @param {string} markdown - page body.
 * @returns {Record<string, { cacheHit: { peak: number, offPeak: number }, cacheMiss: { peak: number, offPeak: number }, output: { peak: number, offPeak: number } }> | null}
 *   normalized rates per model id, or null when the table is not recognized.
 */
export function parsePricing(markdown) {
  if (typeof markdown !== 'string') return null
  const rows = []
  for (const line of markdown.split(/\r?\n/)) {
    if (!line.trim().startsWith('|')) continue
    const cells = tableCells(line)
    if (cells.length >= 4) rows.push(cells)
  }
  let columns = null
  for (const cells of rows) {
    // The label column is exactly 模型; rows such as 模型版本 must not be mistaken for the header.
    if (cells[0] !== '模型') continue
    const found = []
    for (let index = 1; index < cells.length; index += 1) {
      const id = cells[index].replace(/\(\d+\)/g, '').trim()
      if (/^[a-z][a-z0-9._-]+$/.test(id)) found.push({ id, index })
    }
    if (found.length > 0) {
      columns = found
      break
    }
  }
  if (columns === null) return null
  const models = {}
  for (const column of columns) {
    models[column.id] = {
      cacheHit: { peak: null, offPeak: null },
      cacheMiss: { peak: null, offPeak: null },
      output: { peak: null, offPeak: null },
    }
  }
  for (const cells of rows) {
    if (!cells[0].startsWith('价格')) continue
    const bucket = cells[1].includes('缓存命中')
      ? 'cacheHit'
      : cells[1].includes('缓存未命中')
        ? 'cacheMiss'
        : cells[1].includes('输出')
          ? 'output'
          : null
    const period = cells[2].includes('空闲')
      ? 'offPeak'
      : cells[2].includes('高峰')
        ? 'peak'
        : null
    if (bucket === null || period === null) continue
    for (const column of columns) {
      const cell = cells[column.index]
      if (cell === undefined) continue
      const match = cell.match(/([0-9]+(?:\.[0-9]+)?)\s*元/)
      if (match === null) continue
      const value = Number(match[1])
      if (Number.isFinite(value)) models[column.id][bucket][period] = value
    }
  }
  let complete = 0
  for (const id of Object.keys(models)) {
    const model = models[id]
    const accepted = ['cacheHit', 'cacheMiss', 'output'].every((bucket) =>
      ['peak', 'offPeak'].every((period) => {
        const value = model[bucket][period]
        return typeof value === 'number' && Number.isFinite(value) && value > 0 && value < 100000
      }))
    if (accepted) complete += 1
    else delete models[id]
  }
  return complete > 0 ? models : null
}

/**
 * Beijing-time peak check: Monday-Friday 09:00-12:00 and 14:00-18:00.
 * Chinese public holidays bill as off-peak but are not modelled.
 * @param {number} time - event epoch milliseconds.
 * @returns {boolean} whether the official peak rate applied to that request.
 */
export function isPeakTime(time) {
  const shifted = new Date(time + BEIJING_OFFSET_MS)
  const day = shifted.getUTCDay()
  if (day === 0 || day === 6) return false
  const minutes = shifted.getUTCHours() * 60 + shifted.getUTCMinutes()
  return (minutes >= 9 * 60 && minutes < 12 * 60) || (minutes >= 14 * 60 && minutes < 18 * 60)
}

/**
 * Resolve the official card for one recorded route.
 * @param {object|null} models - price table.
 * @param {string} provider - provider route of the request that produced the usage.
 * @param {string} model - model id of that request.
 * @returns {{ id: string, rates: object } | null} card, or null when the route has no official price.
 */
export function resolveCard(models, provider, model) {
  if (models === null || typeof models !== 'object') return null
  if (!/^deepseek/i.test(provider)) return null
  const alias = Object.prototype.hasOwnProperty.call(MODEL_ALIASES, model) ? MODEL_ALIASES[model] : model
  if (!Object.prototype.hasOwnProperty.call(models, alias)) return null
  return { id: alias, rates: models[alias] }
}

/**
 * The provider-reported usage of one settled step, if any.
 * @param {object} event - committed session event.
 * @returns {{ inputTokens: number, outputTokens: number, cacheReadTokens?: number, cacheWriteTokens?: number } | undefined} usage.
 */
function usageOf(event) {
  if (event.type === 'assistant/message' || event.type === 'assistant/attempt') {
    if (event.data.usage !== undefined) return event.data.usage
    const stream = event.data.stream
    if (!Array.isArray(stream)) return undefined
    for (let index = stream.length - 1; index >= 0; index -= 1) {
      const record = stream[index]
      if (record !== null && typeof record === 'object' && record.type === 'chunk'
        && record.chunk !== null && typeof record.chunk === 'object' && record.chunk.type === 'usage') {
        return record.chunk.usage
      }
    }
  }
  return undefined
}

/** @returns {object} an empty per-session billing fold. */
export function createSessionCost() {
  return {
    seq: -1,
    header: null,
    last: null,
    groups: new Map(),
    updatedAt: 0,
  }
}

/** @param {object} usage - provider usage. @returns {object} disjoint bucket counts. */
function bucketsOf(usage) {
  return {
    hit: Number(usage.cacheReadTokens ?? 0),
    miss: Number(usage.inputTokens) + Number(usage.cacheWriteTokens ?? 0),
    out: Number(usage.outputTokens),
  }
}

/** @param {object} pricing - { models, version, live }. @returns {object} validated pricing context. */
function normalizePricing(pricing) {
  if (pricing === null || typeof pricing !== 'object'
    || pricing.models === null || typeof pricing.models !== 'object') {
    return BUILTIN_SNAPSHOT
  }
  return {
    models: pricing.models,
    version: typeof pricing.version === 'string' && pricing.version !== '' ? pricing.version : BUILTIN_VERSION,
    live: pricing.live === true,
  }
}

/**
 * A group key that includes the frozen unit rates, so samples priced under
 * different table versions (or different periods) never share one accumulator.
 * @param {{ provider: string, model: string, period: string, rate: object|null }} group - sample or group.
 * @returns {string} map key.
 */
function groupKeyOf(group) {
  const rate = group.rate
  return JSON.stringify([
    group.provider,
    group.model,
    group.period,
    rate === null || rate === undefined
      ? null
      : [rate.cardId, rate.live === true, rate.version, rate.cacheHit, rate.cacheMiss, rate.output],
  ])
}

/**
 * Price one usage sample ONCE with the currently supplied table. The returned
 * rate snapshot is plain JSON and is what the ledger freezes for that sample.
 * @param {{ models: object, version: string, live: boolean }} pricing - table in use when the sample is recorded.
 * @param {string} provider - provider route.
 * @param {string} model - model id.
 * @param {'peak'|'offPeak'} period - official rate period at the event time.
 * @param {{ hit: number, miss: number, out: number }} buckets - token counts.
 * @returns {{ rate: object|null, costCNY: number|null }} frozen price.
 */
export function priceUsage(pricing, provider, model, period, buckets) {
  const context = normalizePricing(pricing)
  const card = resolveCard(context.models, provider, model)
  if (card === null) return { rate: null, costCNY: null }
  const cacheHit = card.rates.cacheHit[period]
  const cacheMiss = card.rates.cacheMiss[period]
  const output = card.rates.output[period]
  if (![cacheHit, cacheMiss, output].every((value) => typeof value === 'number' && Number.isFinite(value) && value >= 0)) {
    return { rate: null, costCNY: null }
  }
  const rate = {
    cardId: card.id,
    live: context.live,
    version: context.version,
    cacheHit,
    cacheMiss,
    output,
  }
  const costCNY = (buckets.hit * cacheHit + buckets.miss * cacheMiss + buckets.out * output) / 1_000_000
  return { rate, costCNY }
}

/**
 * Add one usage sample to its (provider, model, period, frozen-rate) group.
 * @param {object} state - session fold state.
 * @param {object} sample - one settled request with `buckets`, `rate` and `costCNY`.
 */
function addSample(state, sample) {
  const key = groupKeyOf(sample)
  let group = state.groups.get(key)
  if (group === undefined) {
    group = {
      provider: sample.provider,
      model: sample.model,
      period: sample.period,
      hit: 0,
      miss: 0,
      out: 0,
      rate: sample.rate === null ? null : { ...sample.rate },
      costCNY: sample.rate === null ? null : 0,
    }
    state.groups.set(key, group)
  }
  group.hit += sample.buckets.hit
  group.miss += sample.buckets.miss
  group.out += sample.buckets.out
  if (sample.costCNY !== null && group.costCNY !== null) group.costCNY += sample.costCNY
}

/**
 * Remove one previously added sample, mirroring the token-usage replacement rule.
 * The sample carries its own frozen rate, so removal always hits the accumulator
 * it was originally added to, even after a price-table refresh.
 * @param {object} state - session fold state.
 * @param {object} sample - the replaced request.
 */
function removeSample(state, sample) {
  const key = groupKeyOf(sample)
  const group = state.groups.get(key)
  if (group === undefined) return
  group.hit -= sample.buckets.hit
  group.miss -= sample.buckets.miss
  group.out -= sample.buckets.out
  if (sample.costCNY !== null && group.costCNY !== null) group.costCNY -= sample.costCNY
  if (group.hit + group.miss + group.out <= 0) state.groups.delete(key)
}

/**
 * Fold one committed event into a session's billing state.
 * Retries replace the previous sample of the same step, so a failed attempt that
 * never billed is not counted twice; the provider-reported usage is the billed one.
 * The third argument is the price table in use when this event is recorded; the
 * resulting rate snapshot is frozen into the sample and later table changes do
 * not alter it.
 * @param {object} state - session fold state.
 * @param {object} event - committed session event.
 * @param {{ models: object, version: string, live: boolean }} [pricing] - table currently in use.
 */
export function applyEvent(state, event, pricing) {
  if (typeof event.seq === 'number' && event.seq <= state.seq) return
  if (typeof event.seq === 'number') state.seq = event.seq
  state.updatedAt = Date.now()
  if (event.type === 'request/header') {
    const config = event.data === undefined || event.data.header === undefined ? undefined : event.data.header.config
    if (config !== undefined && config !== null
      && typeof config.provider === 'string' && typeof config.model === 'string') {
      state.header = { provider: config.provider, model: config.model }
    }
    return
  }
  if (event.type === 'llm/retry-started') {
    if (state.last !== null && state.last.turn === event.data.turn && state.last.step === event.data.step) {
      removeSample(state, state.last)
      state.last = null
    }
    return
  }
  if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return
  const usage = usageOf(event)
  if (usage === undefined) return
  const turn = event.data.turn
  const step = event.data.step
  if (state.last !== null && state.last.turn === turn && state.last.step === step) {
    removeSample(state, state.last)
    state.last = null
  }
  const source = event.type === 'assistant/message' && event.data.message !== undefined
    ? event.data.message.source
    : undefined
  const provider = source !== undefined && source !== null && typeof source.provider === 'string'
    ? source.provider
    : state.header === null ? '' : state.header.provider
  const model = source !== undefined && source !== null && typeof source.model === 'string'
    ? source.model
    : state.header === null ? '' : state.header.model
  const period = isPeakTime(event.time) ? 'peak' : 'offPeak'
  const buckets = bucketsOf(usage)
  const frozen = priceUsage(normalizePricing(pricing), provider, model, period, buckets)
  const sample = {
    turn,
    step,
    provider,
    model,
    period,
    seq: event.seq,
    time: event.time,
    buckets,
    rate: frozen.rate,
    costCNY: frozen.costCNY,
  }
  addSample(state, sample)
  state.last = sample
}

/**
 * Sum the already frozen amounts of every recorded group. This function never
 * looks up a price table: a later refresh cannot change an existing amount.
 * @param {object} state - session fold state.
 * @returns {{ costCNY: number|null, pricedTokens: number, unpricedTokens: number, groups: object[], priceVersions: object[] }} summary.
 */
export function summarizeCost(state) {
  let cost = 0
  let priced = 0
  let unpriced = 0
  let pricedGroups = 0
  const groups = []
  const versions = new Map()
  for (const group of state.groups.values()) {
    const tokens = group.hit + group.miss + group.out
    if (!(tokens > 0)) continue
    const rate = group.rate
    if (rate === null || rate === undefined) {
      unpriced += tokens
      groups.push({
        provider: group.provider,
        model: group.model,
        period: group.period,
        tokens,
        costCNY: null,
        rate: null,
        pricing: null,
      })
      continue
    }
    const amount = typeof group.costCNY === 'number' && Number.isFinite(group.costCNY) ? group.costCNY : 0
    cost += amount
    priced += tokens
    pricedGroups += 1
    groups.push({
      provider: group.provider,
      model: rate.cardId,
      period: group.period,
      tokens,
      costCNY: amount,
      rate: { cacheHit: rate.cacheHit, cacheMiss: rate.cacheMiss, output: rate.output },
      pricing: { live: rate.live === true, version: rate.version },
    })
    const versionKey = `${rate.live === true ? 'live' : 'builtin'}|${rate.version}`
    let entry = versions.get(versionKey)
    if (entry === undefined) {
      entry = { live: rate.live === true, version: rate.version, tokens: 0, costCNY: 0 }
      versions.set(versionKey, entry)
    }
    entry.tokens += tokens
    entry.costCNY += amount
  }
  groups.sort((left, right) => (right.costCNY ?? 0) - (left.costCNY ?? 0) || right.tokens - left.tokens)
  return {
    costCNY: pricedGroups === 0 ? null : cost,
    pricedTokens: priced,
    unpricedTokens: unpriced,
    groups: groups.slice(0, 6),
    priceVersions: [...versions.values()],
  }
}

/**
 * Map a session id to a safe, stable ledger file name.
 * @param {string} sessionId - session identity.
 * @returns {string} file name inside the sessions directory.
 */
export function ledgerFileName(sessionId) {
  const raw = String(sessionId)
  const encoded = encodeURIComponent(raw)
  if (encoded.length > 0 && encoded.length <= 120 && !encoded.endsWith('.')) return `s-${encoded}.json`
  const digest = createHash('sha256').update(raw).digest('hex')
  return `s-sha256-${digest}.json`
}

/** @param {unknown} value - candidate. @returns {boolean} whether it is a plain object. */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {unknown} value - candidate. @returns {boolean} finite non-negative number. */
function isCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/** @param {unknown} rate - candidate frozen rate. @returns {boolean} valid. */
function validRate(rate) {
  return isObject(rate)
    && typeof rate.cardId === 'string'
    && (rate.live === true || rate.live === false)
    && typeof rate.version === 'string' && rate.version !== ''
    && isCount(rate.cacheHit) && isCount(rate.cacheMiss) && isCount(rate.output)
}

/** @param {unknown} buckets - candidate counts. @returns {boolean} valid. */
function validBuckets(buckets) {
  return isObject(buckets) && isCount(buckets.hit) && isCount(buckets.miss) && isCount(buckets.out)
}

/** @param {unknown} period - candidate. @returns {boolean} valid rate period. */
function validPeriod(period) {
  return period === 'peak' || period === 'offPeak'
}

/** @param {unknown} sample - candidate last sample. @returns {boolean} valid. */
function validSample(sample) {
  if (!isObject(sample)) return false
  if (sample.turn === undefined || sample.step === undefined) return false
  if (typeof sample.provider !== 'string' || typeof sample.model !== 'string') return false
  if (!validPeriod(sample.period) || !validBuckets(sample.buckets)) return false
  if (sample.rate === null) return sample.costCNY === null
  return validRate(sample.rate) && typeof sample.costCNY === 'number' && Number.isFinite(sample.costCNY)
}

/** @param {unknown} group - candidate persisted group. @returns {boolean} valid. */
function validGroup(group) {
  if (!isObject(group)) return false
  if (typeof group.provider !== 'string' || typeof group.model !== 'string') return false
  if (!validPeriod(group.period)) return false
  if (!isCount(group.hit) || !isCount(group.miss) || !isCount(group.out)) return false
  if (group.rate === null) return group.costCNY === null
  return validRate(group.rate) && typeof group.costCNY === 'number' && Number.isFinite(group.costCNY)
}

/** @param {unknown} header - candidate request header. @returns {boolean} valid. */
function validHeader(header) {
  return header === null
    || (isObject(header) && typeof header.provider === 'string' && typeof header.model === 'string')
}

/** @param {unknown} value - parsed ledger. @param {string} sessionId - expected owner. @returns {boolean} valid. */
function validLedger(value, sessionId) {
  if (!isObject(value)) return false
  if (value.schema !== LEDGER_SCHEMA || value.sessionId !== sessionId) return false
  if (typeof value.seq !== 'number' || !Number.isFinite(value.seq)) return false
  if (!validHeader(value.header)) return false
  if (value.last !== null && !validSample(value.last)) return false
  if (!Array.isArray(value.groups) || !value.groups.every(validGroup)) return false
  return true
}

/** @param {unknown} models - candidate price table. @returns {boolean} valid. */
function validPricingModels(models) {
  if (!isObject(models)) return false
  const ids = Object.keys(models)
  if (ids.length === 0) return false
  return ids.every((id) => {
    const model = models[id]
    if (!isObject(model)) return false
    return ['cacheHit', 'cacheMiss', 'output'].every((bucket) =>
      isObject(model[bucket])
      && ['peak', 'offPeak'].every((period) => isCount(model[bucket][period])))
  })
}

/**
 * Serialize a session fold into its plain-JSON ledger record.
 * @param {string} sessionId - session identity.
 * @param {object} state - session fold state.
 * @returns {object} ledger record.
 */
export function serializeLedger(sessionId, state) {
  return {
    schema: LEDGER_SCHEMA,
    sessionId,
    seq: state.seq,
    header: state.header === null ? null : { ...state.header },
    last: state.last === null ? null : JSON.parse(JSON.stringify(state.last)),
    groups: [...state.groups.values()].map((group) => ({
      provider: group.provider,
      model: group.model,
      period: group.period,
      hit: group.hit,
      miss: group.miss,
      out: group.out,
      rate: group.rate === null ? null : { ...group.rate },
      costCNY: group.costCNY,
    })),
    updatedAt: state.updatedAt,
  }
}

/**
 * Rebuild a session fold from a validated ledger record. Frozen rates and
 * amounts are copied as-is; no lookup or re-pricing happens here.
 * @param {object} ledger - record previously produced by serializeLedger.
 * @returns {object} session fold state.
 */
export function restoreSessionCost(ledger) {
  const state = createSessionCost()
  state.seq = ledger.seq
  state.header = ledger.header === null ? null : { ...ledger.header }
  state.last = ledger.last === null ? null : JSON.parse(JSON.stringify(ledger.last))
  state.updatedAt = typeof ledger.updatedAt === 'number' ? ledger.updatedAt : 0
  for (const group of ledger.groups) {
    const copy = {
      provider: group.provider,
      model: group.model,
      period: group.period,
      hit: group.hit,
      miss: group.miss,
      out: group.out,
      rate: group.rate === null ? null : { ...group.rate },
      costCNY: group.costCNY,
    }
    state.groups.set(groupKeyOf(copy), copy)
  }
  return state
}

/** Write one JSON file atomically (temp file in the same directory, then rename). */
function writeJsonFile(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  const text = JSON.stringify(value)
  const temp = `${file}.${process.pid}.tmp`
  writeFileSync(temp, text, 'utf8')
  try {
    renameSync(temp, file)
  } catch (error) {
    try { rmSync(temp, { force: true }) } catch (_cleanupError) { /* best effort */ }
    throw error
  }
}

/**
 * Create the bundle-owned durable store. Kept injectable so tests can use a
 * temporary directory instead of the real `./.data/`.
 * @param {string} directory - root data directory.
 * @returns {object} ledger and price-cache operations.
 */
export function createLedgerStore(directory) {
  const sessionsDirectory = join(directory, 'sessions')
  const pricingFile = join(directory, 'pricing.json')
  const pathOf = (sessionId) => join(sessionsDirectory, ledgerFileName(sessionId))
  return {
    directory,
    pathOf,
    /**
     * @param {string} sessionId - session identity.
     * @returns {object|null} validated ledger, or null when absent/corrupt.
     */
    loadLedger(sessionId) {
      try {
        const value = JSON.parse(readFileSync(pathOf(sessionId), 'utf8'))
        return validLedger(value, sessionId) ? value : null
      } catch (_error) {
        return null
      }
    },
    /**
     * @param {string} sessionId - session identity.
     * @param {object} state - session fold state.
     */
    saveLedger(sessionId, state) {
      writeJsonFile(pathOf(sessionId), serializeLedger(sessionId, state))
    },
    /** @returns {{ models: object, checkedAt: string }|null} last good cached table. */
    loadPricing() {
      try {
        const value = JSON.parse(readFileSync(pricingFile, 'utf8'))
        if (!isObject(value) || value.schema !== 1) return null
        if (typeof value.checkedAt !== 'string' || value.checkedAt === '') return null
        if (!validPricingModels(value.models)) return null
        return { models: value.models, checkedAt: value.checkedAt }
      } catch (_error) {
        return null
      }
    },
    /**
     * @param {{ models: object, checkedAt: string }} pricing - fetched table.
     */
    savePricing(pricing) {
      writeJsonFile(pricingFile, { schema: 1, models: pricing.models, checkedAt: pricing.checkedAt })
    },
  }
}

/** Plugin dependencies: the HTTP carrier and the live session store. */
export const inject = ['webServer', 'sessions']

/**
 * Register the pricing and billing routes, the price refresh timers, and the
 * per-session billing feed.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 */
export function apply(ctx) {
  const store = createLedgerStore(DEFAULT_DATA_DIR)
  const cached = store.loadPricing()
  const pricing = cached === null
    ? { models: null, checkedAt: null, error: null }
    : { models: cached.models, checkedAt: cached.checkedAt, error: null }
  let pending = null
  /** @type {Map<string, object>} folded billing state per session the client asked for. */
  const tracked = new Map()
  /** Session ids whose state changed since the last ledger write. */
  const dirty = new Set()
  let flushTimer = null
  let ledgerError = null

  /** Live table when fetched/cached, otherwise the built-in copy of the same official prices. */
  const modelsInUse = () => pricing.models ?? BUILTIN_PRICING
  const versionInUse = () => pricing.checkedAt ?? BUILTIN_VERSION
  const pricingInUse = () => ({ models: modelsInUse(), version: versionInUse(), live: pricing.models !== null })

  const recordError = (error) => {
    const message = error instanceof Error ? error.message : String(error)
    ledgerError = message
    console.warn(`[token-cost] could not persist billing state: ${message}`)
  }

  const saveState = (sessionId, state) => {
    try {
      store.saveLedger(sessionId, state)
      ledgerError = null
    } catch (error) {
      recordError(error)
    }
  }

  const flush = () => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
    if (dirty.size === 0) return
    const ids = [...dirty]
    dirty.clear()
    for (const id of ids) {
      const state = tracked.get(id)
      if (state !== undefined) saveState(id, state)
    }
  }

  const markDirty = (sessionId) => {
    dirty.add(sessionId)
    if (flushTimer !== null) return
    flushTimer = setTimeout(() => {
      flushTimer = null
      flush()
    }, PERSIST_DEBOUNCE_MS)
    if (typeof flushTimer.unref === 'function') flushTimer.unref()
  }

  const refresh = () => {
    if (pending !== null) return pending
    pending = (async () => {
      try {
        if (typeof fetch !== 'function') throw new Error('fetch unavailable')
        const response = await fetch(PRICING_URL, {
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
          headers: { accept: 'text/markdown, text/plain, */*' },
        })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const models = parsePricing(await response.text())
        if (models === null) throw new Error('unrecognized price table')
        const checkedAt = new Date().toISOString()
        pricing.models = models
        pricing.checkedAt = checkedAt
        pricing.error = null
        try {
          store.savePricing({ models, checkedAt })
        } catch (error) {
          recordError(error)
        }
        return true
      } catch (error) {
        pricing.error = error instanceof Error ? error.message : String(error)
        return false
      } finally {
        pending = null
      }
    })()
    return pending
  }

  /**
   * Restore a session's ledger (or build it from the full committed log on the
   * first sight), then apply only events the ledger has not seen yet. Restored
   * groups keep their frozen rates even when the current table is newer.
   * @param {string} sessionId - live session id.
   * @returns {object|undefined} folded state, or undefined when the session is not live.
   */
  const stateOf = (sessionId) => {
    const existing = tracked.get(sessionId)
    if (existing !== undefined) return existing
    const session = ctx.sessions.get(sessionId)
    if (session === undefined) return undefined
    const events = session.snapshotEvents()
    let latestSeq = -1
    for (const event of events) {
      if (typeof event.seq === 'number' && event.seq > latestSeq) latestSeq = event.seq
    }
    const ledger = store.loadLedger(sessionId)
    let state = null
    // A ledger that claims a sequence beyond the log belongs to a reset/reused id: rebuild.
    if (ledger !== null && !(latestSeq < ledger.seq)) state = restoreSessionCost(ledger)
    const snapshot = pricingInUse()
    if (state === null) {
      state = createSessionCost()
      for (const event of events) applyEvent(state, event, snapshot)
      tracked.set(sessionId, state)
      saveState(sessionId, state)
      return state
    }
    let changed = false
    for (const event of events) {
      if (typeof event.seq === 'number' && event.seq <= state.seq) continue
      const before = state.seq
      applyEvent(state, event, snapshot)
      if (state.seq !== before) changed = true
    }
    tracked.set(sessionId, state)
    if (changed) markDirty(sessionId)
    return state
  }

  const json = (body, status = 200) => new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })

  ctx.effect(() => {
    const disposePricingRoute = ctx.webServer.register({
      kind: 'exact',
      path: PRICING_ROUTE,
      resource: async () => json({
        ok: true,
        live: pricing.models !== null,
        currency: 'CNY',
        unit: 'per-million-tokens',
        sourceUrl: PRICING_URL,
        checkedAt: versionInUse(),
        models: modelsInUse(),
        error: pricing.error,
      }),
    })
    const disposeSessionRoute = ctx.webServer.register({
      kind: 'exact',
      path: SESSION_ROUTE,
      resource: async (request) => {
        const sessionId = new URL(request.url).searchParams.get('session')
        if (sessionId === null || sessionId === '') return json({ ok: false, reason: 'missing-session' }, 400)
        const state = stateOf(sessionId)
        if (state === undefined) return json({ ok: false, reason: 'not-live' })
        const summary = summarizeCost(state)
        return json({
          ok: true,
          sessionId,
          currency: 'CNY',
          costCNY: summary.costCNY,
          pricedTokens: summary.pricedTokens,
          unpricedTokens: summary.unpricedTokens,
          groups: summary.groups,
          priceVersions: summary.priceVersions,
          asOfSeq: state.seq,
          // The table currently used for NEW samples (not a repricing input for old groups).
          pricing: {
            live: pricing.models !== null,
            checkedAt: versionInUse(),
            sourceUrl: PRICING_URL,
          },
          ledger: { persisted: ledgerError === null },
        })
      },
    })
    const disposeFeed = ctx.on('session/event', (session, event) => {
      const state = tracked.get(session.id)
      if (state === undefined) return
      const before = state.seq
      applyEvent(state, event, pricingInUse())
      if (state.seq !== before) markDirty(session.id)
    })
    let retry = null
    const attempt = () => {
      if (retry !== null) {
        clearTimeout(retry)
        retry = null
      }
      void refresh().then((ok) => {
        // A failed refresh retries sooner; the cached/built-in table stays usable meanwhile.
        if (ok === false) {
          if (retry !== null) clearTimeout(retry)
          retry = setTimeout(() => { attempt() }, RETRY_MS)
          if (typeof retry.unref === 'function') retry.unref()
        }
      }).catch(() => {})
    }
    const first = setTimeout(() => { attempt() }, START_DELAY_MS)
    const timer = setInterval(() => { attempt() }, REFRESH_MS)
    if (typeof first.unref === 'function') first.unref()
    if (typeof timer.unref === 'function') timer.unref()
    return () => {
      flush()
      clearTimeout(first)
      clearInterval(timer)
      if (retry !== null) clearTimeout(retry)
      disposeFeed()
      disposeSessionRoute()
      disposePricingRoute()
    }
  })
}
