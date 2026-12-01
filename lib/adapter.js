/**
 * WorkBuddy 的 DSH LLM 适配器。
 *
 * 编排层：依赖 `wire.js`（请求体序列化与轮内思考回放策略）、`sse.js`（SSE 流解析与 usage 归一化）、
 * `upstream.js`（网关请求头、11128 渐进救援与错误分类），本身仅负责：
 * - 模型目录映射（含 `systemPromptUpdate: 'in-history'` 与 `defaultEffort` 兜底）
 * - 401 自动刷新与 11128 两级降级缓存
 * - 流式空闲看门狗、缓存命中率统计与可选 `debugTrace` 脱敏落盘
 *
 * @module dsh-workbuddy/adapter
 */

import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'

import {
  MAX_SSE_BUFFER_BYTES,
  normalizeUsage,
  streamChunks,
  toTransportError,
} from './sse.js'
import {
  failureOf,
  postChat as defaultPostChat,
  systemPromptKeyOf,
} from './upstream.js'
import {
  buildWireRequest,
  DEFAULT_POLICY,
  imageCapableOf,
  messagesWithImages,
  normalizePolicy,
  resolveEffectiveReasoningEffort,
  selectReplayedReasoning,
  toWireBody,
  toWireMessages,
} from './wire.js'

export {
  buildWireRequest,
  DEFAULT_POLICY,
  MAX_SSE_BUFFER_BYTES,
  messagesWithImages,
  normalizePolicy,
  normalizeUsage,
  resolveEffectiveReasoningEffort,
  selectReplayedReasoning,
  streamChunks,
  toWireBody,
  toWireMessages,
}

/** 本插件占用的 provider 路由。 */
export const WORKBUDDY_PROVIDER = 'workbuddy'

/** 目录未知时给已有会话的兜底能力；不会出现在模型选择器里。 */
const FALLBACK_CONTEXT_WINDOW = 1_000_000
const FALLBACK_MAX_TOKENS = 32_000

/** 解析模型时最多等首次目录刷新多久（本地网络通常几十毫秒）。 */
const CATALOG_READY_WAIT_MS = 5_000

/** 流式响应单次等待空闲超时（与官方 dsh-llm-deepseek 一致：5 分钟）。 */
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 300_000

/** 进程内 11128 降级策略缓存上限（按 system prompt 摘要去重）。 */
const MAX_FALLBACK_CACHE_ENTRIES = 128

function rememberBounded(set, key) {
  if (key === '') return
  if (set.has(key)) set.delete(key)
  set.add(key)
  while (set.size > MAX_FALLBACK_CACHE_ENTRIES) {
    const oldest = set.values().next().value
    if (oldest === undefined) break
    set.delete(oldest)
  }
}

function createIdleWatchdog(parentSignal, timeoutMs) {
  const controller = new AbortController()
  let timedOut = false
  let timer
  const clear = () => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }
  const pulse = () => {
    clear()
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return
    timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
    timer.unref?.()
  }
  const signal = parentSignal === undefined
    ? controller.signal
    : AbortSignal.any([parentSignal, controller.signal])
  pulse()
  return {
    signal,
    pulse,
    get timedOut() { return timedOut },
    dispose() {
      clear()
      controller.abort()
    },
  }
}

/** 一条目录条目 → 选择器用的 `LlmModelInfo`。 */
function modelInfoOf(provider, model, showCreditBadge = false) {
  return {
    provider,
    id: model.id,
    name: model.name,
    ...model.description === undefined ? {} : { description: model.description },
    ...!showCreditBadge || model.creditMultiplier === undefined ? {} : {
      badge: { text: `${model.creditMultiplier.toFixed(2)}x`, tone: 'neutral' },
    },
    inputModalities: imageCapableOf(model) ? ['text', 'image'] : ['text'],
  }
}

/** 一条目录条目 → 精确路由的 `LlmResolvedModelInfo`（对齐官方 DeepSeek 前缀缓存能力声明）。 */
function resolvedInfoOf(provider, model) {
  const info = {
    ...modelInfoOf(provider, model),
    context: { contextWindow: model.contextWindow },
    defaultMaxTokens: model.maxTokens,
    systemPromptUpdate: 'in-history',
  }
  const supported = model.reasoning?.supportedEfforts
  const preferred = model.reasoning?.defaultEffort ?? model.reasoning?.effort
  if (supported !== undefined && supported.length > 0) {
    const defaultEffort = preferred !== undefined && supported.includes(preferred) ? preferred : undefined
    info.reasoning = {
      efforts: supported.map(effort => ({ id: effort, name: effort })),
      ...defaultEffort === undefined ? {} : { defaultEffort },
    }
  } else if (preferred !== undefined) {
    info.reasoning = { efforts: [{ id: preferred, name: preferred }], defaultEffort: preferred }
  }
  return info
}

/** 选择器展示的模型过滤规则：目前仅列出 DeepSeek 系列模型。 */
export function isListedModel(model) {
  return /deepseek/iu.test(model.id) || /deepseek/iu.test(model.name)
}

/**
 * 归一化 `excludeModels`：接受模型 id 或显示名的数组，大小写不敏感。
 * 命中的模型不会出现在选择器里，但仍能按 id 解析（老会话不受影响）。
 */
export function normalizeExcludes(input) {
  const ids = new Set()
  for (const value of Array.isArray(input) ? input : []) {
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (trimmed !== '') ids.add(trimmed.toLowerCase())
  }
  return ids
}

function isExcluded(model, excludes) {
  if (excludes.size === 0) return false
  return excludes.has(model.id.toLowerCase())
    || (typeof model.name === 'string' && excludes.has(model.name.toLowerCase()))
}

/** 选择器可见的模型：DeepSeek 系列，减去 `excludeModels`。 */
export function visibleModels(models, excludes) {
  return models.filter(model => isListedModel(model) && !isExcluded(model, excludes))
}

export class WorkBuddyAdapter extends LlmAdapter {
  #store
  #catalog
  #logger
  #attachments
  #streamIdleTimeoutMs
  #policy
  #postChat
  #traceDirReady = false
  #excludes = new Set()
  #warnedMissing = new Set()
  #commaSystems = new Set()
  #systemAsUserSystems = new Set()
  #stats = {
    requests: 0,
    rewrittenRequests: 0,
    commaFallbackHits: 0,
    systemAsUserHits: 0,
    channelRejections: 0,
    totalInputTokens: 0,
    totalCacheReadTokens: 0,
    totalReasoningTokens: 0,
  }

  constructor({
    store,
    catalog,
    logger,
    attachments,
    streamIdleTimeoutMs = DEFAULT_STREAM_IDLE_TIMEOUT_MS,
    policy,
    excludeModels,
    postChat = defaultPostChat,
  }) {
    super()
    this.#store = store
    this.#catalog = catalog
    this.#logger = logger
    this.#attachments = attachments
    this.#streamIdleTimeoutMs = streamIdleTimeoutMs
    this.#policy = normalizePolicy(policy)
    this.#excludes = normalizeExcludes(excludeModels)
    this.#postChat = postChat
  }

  setAttachments(attachments) {
    this.#attachments = attachments
  }

  getDiagnostics() {
    const totalPrompt = this.#stats.totalInputTokens + this.#stats.totalCacheReadTokens
    const cacheHitRate = totalPrompt > 0
      ? Number((this.#stats.totalCacheReadTokens / totalPrompt).toFixed(4))
      : 0
    return {
      policy: { ...this.#policy },
      stats: { ...this.#stats, cacheHitRate },
      cachedFallbacks: {
        comma: this.#commaSystems.size,
        systemAsUser: this.#systemAsUserSystems.size,
      },
    }
  }

  providerInfo(provider) {
    return { id: provider, name: 'WorkBuddy' }
  }

  async listModels(provider) {
    await this.#catalog.whenReady(CATALOG_READY_WAIT_MS)
    return visibleModels(this.#catalog.current(), this.#excludes)
      .map(model => modelInfoOf(provider, model, true))
  }

  async resolveModel(provider, model, signal) {
    await this.#catalog.whenReady(CATALOG_READY_WAIT_MS, signal)
    if (signal?.aborted) throw new LlmError('WorkBuddy model resolution aborted', 'ABORTED')
    const entry = this.#catalog.current().find(candidate => candidate.id === model)
    if (entry !== undefined) return resolvedInfoOf(provider, entry)
    if (!this.#warnedMissing.has(model)) {
      this.#warnedMissing.add(model)
      this.#logger?.warn?.(`dsh-workbuddy: model "${model}" is not in the current catalog; using fallback limits`)
    }
    const fallbackModel = { id: model, name: model }
    return {
      provider,
      id: model,
      name: model,
      inputModalities: imageCapableOf(fallbackModel) ? ['text', 'image'] : ['text'],
      context: { contextWindow: FALLBACK_CONTEXT_WINDOW },
      defaultMaxTokens: FALLBACK_MAX_TOKENS,
      systemPromptUpdate: 'in-history',
      .../deepseek/iu.test(model)
        ? { reasoning: { efforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }], defaultEffort: 'high' } }
        : {},
    }
  }

  #cachedFallbackFor(systemKey) {
    if (systemKey === '') return 'none'
    if (this.#systemAsUserSystems.has(systemKey)) return 'system-as-user'
    if (this.#commaSystems.has(systemKey)) return 'comma'
    return 'none'
  }

  #trace(sessionId, entry) {
    if (!this.#policy.debugTrace) return
    try {
      const dir = join(homedir(), '.dsh', 'dsh-workbuddy')
      if (!this.#traceDirReady) {
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        this.#traceDirReady = true
      }
      const safeId = String(sessionId || 'default').replace(/[^A-Za-z0-9_.-]/gu, '_').slice(0, 80)
      const file = join(dir, `trace-${safeId}.jsonl`)
      appendFileSync(file, `${JSON.stringify({ ts: Date.now(), ...entry })}\n`, { encoding: 'utf8', mode: 0o600 })
    } catch {
      // Best-effort diagnostics only.
    }
  }

  #recordUsage(usage) {
    if (typeof usage !== 'object' || usage === null) return
    if (typeof usage.inputTokens === 'number') this.#stats.totalInputTokens += usage.inputTokens
    if (typeof usage.cacheReadTokens === 'number') this.#stats.totalCacheReadTokens += usage.cacheReadTokens
    if (typeof usage.reasoningTokens === 'number') this.#stats.totalReasoningTokens += usage.reasoningTokens
  }

  async *stream(options) {
    let credential = await this.#store.current(options.signal)
    const modelEntry = this.#catalog.current().find(candidate => candidate.id === options.model)
    const messages = await messagesWithImages(
      options.messages,
      this.#attachments,
      options.provider,
      options.model,
      options.signal,
      (provider, model, image) => this.imageRequestTarget(provider, model, image),
    )
    const requestOptions = { ...options, messages }
    const baseSystemKey = systemPromptKeyOf(toWireMessages(requestOptions, this.#policy))
    const initialFallback = this.#cachedFallbackFor(baseSystemKey)
    const watchdog = createIdleWatchdog(options.signal, this.#streamIdleTimeoutMs)

    const sendWithFallback = async (fallback) => {
      const built = buildWireRequest(requestOptions, { policy: this.#policy, fallback, modelEntry })
      if (fallback !== 'none' && built.fallbackApplied !== fallback) {
        return { skipped: true, built }
      }
      this.#stats.requests += 1
      if (built.rewritten) this.#stats.rewrittenRequests += 1
      watchdog.pulse()
      let response
      try {
        response = await this.#postChat(
          credential,
          built.body,
          watchdog.signal,
          options.sessionId,
        )
      } catch (error) {
        throw toTransportError(error, options.signal, 'request transport', watchdog.timedOut)
      }
      watchdog.pulse()
      if (response.ok) return { response, built }
      let text
      try {
        text = await response.text()
      } catch (error) {
        throw toTransportError(error, options.signal, 'error body read', watchdog.timedOut)
      }
      return { failure: failureOf(response, text, options.model), built }
    }

    try {
      let activeFallback = initialFallback
      let result = await sendWithFallback(activeFallback)
      if (result.skipped) {
        activeFallback = 'none'
        result = await sendWithFallback('none')
      }

      if (result.failure?.status === 401 && typeof this.#store.forceRefresh === 'function') {
        let refreshed
        try {
          refreshed = await this.#store.forceRefresh(credential, options.signal)
        } catch (error) {
          if (error?.code === 'ABORTED') throw error
        }
        if (refreshed !== undefined && refreshed.accessToken !== credential.accessToken) {
          credential = refreshed
          result = await sendWithFallback(activeFallback)
        }
      }

      if (result.failure !== undefined && result.failure.code === 'CHANNEL_REJECTED') {
        this.#stats.channelRejections += 1
        if (activeFallback === 'none') {
          const commaTry = await sendWithFallback('comma')
          if (!commaTry.skipped) {
            result = commaTry
            activeFallback = 'comma'
            if (result.failure === undefined) {
              rememberBounded(this.#commaSystems, baseSystemKey)
              this.#logger?.info?.('dsh-workbuddy: resolved 11128 via opener comma fallback (cached for this system prompt)')
            }
          }
        }
        if (result.failure !== undefined && result.failure.code === 'CHANNEL_REJECTED' && activeFallback !== 'system-as-user') {
          const movedTry = await sendWithFallback('system-as-user')
          if (!movedTry.skipped) {
            result = movedTry
            activeFallback = 'system-as-user'
            if (result.failure === undefined) {
              this.#commaSystems.delete(baseSystemKey)
              rememberBounded(this.#systemAsUserSystems, baseSystemKey)
              this.#logger?.info?.('dsh-workbuddy: resolved 11128 via system-as-user fallback (cached for this system prompt)')
            }
          }
        }
      }

      if (result.failure !== undefined) {
        this.#trace(options.sessionId, {
          event: 'error',
          model: options.model,
          fallback: activeFallback,
          code: result.failure.code,
          status: result.failure.status,
        })
        throw new LlmError(result.failure.message, result.failure.code, {
          status: result.failure.status,
          ...result.failure.providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs: result.failure.providerRetryAfterMs },
        })
      }

      if (activeFallback === 'comma') this.#stats.commaFallbackHits += 1
      else if (activeFallback === 'system-as-user') this.#stats.systemAsUserHits += 1

      const replayedCount = result.built.body.messages.filter(
        m => m?.role === 'assistant' && typeof m[this.#policy.reasoningField] === 'string' && m[this.#policy.reasoningField] !== '',
      ).length

      this.#trace(options.sessionId, {
        event: 'request',
        model: options.model,
        reasoningEffort: result.built.effectiveEffort ?? null,
        fallback: activeFallback,
        rewritten: result.built.rewritten,
        messageCount: result.built.body.messages.length,
        replayedReasoningSteps: replayedCount,
        toolCount: Array.isArray(result.built.body.tools) ? result.built.body.tools.length : 0,
      })

      yield * streamChunks(result.response, {
        ...options,
        idleSignal: watchdog.signal,
        onActivity: () => watchdog.pulse(),
        isTimedOut: () => watchdog.timedOut,
        onUsage: (usage) => {
          this.#recordUsage(usage)
          this.#trace(options.sessionId, { event: 'usage', model: options.model, usage })
        },
      })
    } finally {
      watchdog.dispose()
    }
  }
}
