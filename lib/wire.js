/**
 * WorkBuddy 请求体序列化与策略层。
 *
 * 负责把 DSH 的 `GenerateOptions` 翻译为 WorkBuddy `/v2/chat/completions` 请求体：
 * - 默认开启 DeepSeek 原生轮内交错思考回放（`reasoningReplay: 'turn'`、`reasoningField: 'reasoning'`、
 *   `reasoningReplayMaxChars: 0`）：同一用户轮次内完整回放每步思考且不截断（保持 KV Cache 前缀稳定），
 *   新一轮用户消息到来时自动清空上一轮历史思考（零跨轮膨胀）。
 * - 未显式指定 `reasoningEffort` 时自动回落目录声明的 `defaultEffort`（如 DeepSeek 的 `high`），
 *   防止子代理或默认调用静默退化为非思考模式（`reasoning_tokens: 0`）。
 * - 保留 `deferLoading: true` 工具为 `defer_loading: true`，不再静默丢弃。
 *
 * @module dsh-workbuddy/wire
 */

import { Buffer } from 'node:buffer'

import { LlmError } from '@deepseek-ai/dsh-llm'

import {
  applyCallTextWorkaround,
  normalizeToolSchemas,
  prepareMessages,
  systemPromptKeyOf,
} from './upstream.js'

/**
 * 默认请求策略：
 * - `reasoningReplay: 'turn'` + `reasoningReplayMaxChars: 0`：对齐 DeepSeek 交错思考规范与前缀缓存。
 * - `reasoningField: 'reasoning'`：实测 WorkBuddy 网关入参只认 `reasoning`（丢弃 `reasoning_content`）。
 */
export const DEFAULT_POLICY = Object.freeze({
  reasoningReplay: 'turn',
  reasoningReplaySteps: 2,
  reasoningReplayMaxChars: 0,
  reasoningField: 'reasoning',
  promptRewrite: 'minimal',
  hideDsh: false,
  debugTrace: false,
})

const REASONING_REPLAY_MODES = new Set(['off', 'recent', 'turn'])
const REASONING_FIELDS = new Set(['reasoning', 'reasoning_content'])
const PROMPT_REWRITE_MODES = new Set(['minimal', 'off'])
const IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

export function normalizePolicy(input = {}) {
  const raw = typeof input === 'object' && input !== null ? input : {}
  const reasoningReplay = REASONING_REPLAY_MODES.has(raw.reasoningReplay)
    ? raw.reasoningReplay
    : DEFAULT_POLICY.reasoningReplay
  const reasoningReplaySteps = Number.isInteger(raw.reasoningReplaySteps) && raw.reasoningReplaySteps > 0
    ? raw.reasoningReplaySteps
    : DEFAULT_POLICY.reasoningReplaySteps
  const reasoningReplayMaxChars = Number.isInteger(raw.reasoningReplayMaxChars) && raw.reasoningReplayMaxChars >= 0
    ? raw.reasoningReplayMaxChars
    : DEFAULT_POLICY.reasoningReplayMaxChars
  const reasoningField = REASONING_FIELDS.has(raw.reasoningField)
    ? raw.reasoningField
    : DEFAULT_POLICY.reasoningField
  const promptRewrite = PROMPT_REWRITE_MODES.has(raw.promptRewrite)
    ? raw.promptRewrite
    : DEFAULT_POLICY.promptRewrite
  const hideDsh = raw.hideDsh === true
  const debugTrace = raw.debugTrace === true
  return {
    reasoningReplay,
    reasoningReplaySteps,
    reasoningReplayMaxChars,
    reasoningField,
    promptRewrite,
    hideDsh,
    debugTrace,
  }
}

export function textOf(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('')
}

export function reasoningOf(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block?.type === 'reasoning' && typeof block.text === 'string')
    .map(block => block.text)
    .join('')
}

export function toolCallsOf(content) {
  return Array.isArray(content) ? content.filter(block => block?.type === 'tool-call') : []
}

export function imageCapableOf(model) {
  const identity = `${model.id} ${model.name}`.toLowerCase().replace(/[^a-z0-9]+/gu, '-')
  return model.supportsImages === true || /deepseek-v4(?:-1)?-flash(?:-|$)/u.test(identity)
}

function contentOf(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  let hasImage = false
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string' && block.text !== '') {
      parts.push({ type: 'text', text: block.text })
    } else if (block?.type === 'image_url' && typeof block.image_url?.url === 'string') {
      parts.push({ type: 'image_url', image_url: { url: block.image_url.url } })
      hasImage = true
    }
  }
  return hasImage ? parts : textOf(content)
}

function imageDataUrl(data, mediaType) {
  if (!IMAGE_MEDIA_TYPES.has(mediaType) || data === undefined || data === null) return undefined
  const bytes = Buffer.from(data)
  if (bytes.length === 0) return undefined
  return `data:${mediaType};base64,${bytes.toString('base64')}`
}

function imageLabel(attachment) {
  return attachment?.name || attachment?.attachmentId || 'unknown attachment'
}

export async function messagesWithImages(messages, attachments, provider, model, signal, imageRequestTarget) {
  if (!Array.isArray(messages)) return messages
  const cache = new Map()
  let changed = false
  const result = []

  for (const message of messages) {
    if (!Array.isArray(message?.content) || !message.content.some(block => block?.type === 'image')) {
      result.push(message)
      continue
    }
    if (!['system', 'developer', 'user', 'tool'].includes(message.role)) {
      throw new LlmError('WorkBuddy accepts image attachments in system, developer, user, and tool messages', 'UNSUPPORTED_CONTENT')
    }

    const content = []
    for (const block of message.content) {
      if (block?.type !== 'image') {
        content.push(block)
        continue
      }
      changed = true
      if (block.offloaded === true) {
        content.push({
          type: 'text',
          text: `[image omitted to fit request limits; ${imageLabel(block.attachment)}]`,
        })
        continue
      }

      let dataUrl
      if (typeof block.data === 'string') {
        const trimmed = block.data.trim()
        dataUrl = trimmed === '' ? undefined : imageDataUrl(Buffer.from(trimmed, 'base64'), block.mediaType)
      } else {
        const attachment = block.attachment
        if (attachment === undefined || attachments === undefined || attachments === null) {
          throw new LlmError(`WorkBuddy cannot read image attachment ${imageLabel(attachment)}: attachment storage is unavailable`, 'UNSUPPORTED_CONTENT')
        }
        const cacheKey = typeof attachment.attachmentId === 'string' && attachment.attachmentId !== ''
          ? attachment.attachmentId
          : undefined
        if (cacheKey !== undefined && cache.has(cacheKey)) {
          dataUrl = cache.get(cacheKey)
        } else {
          try {
            const target = imageRequestTarget(provider, model, attachment)
            const stored = typeof attachments.readImageRequest === 'function'
              ? await attachments.readImageRequest(attachment, target, signal)
              : await attachments.readImage(attachment, signal)
            const mediaType = stored?.mediaType ?? stored?.ref?.mediaType ?? attachment.mediaType
            dataUrl = imageDataUrl(stored?.data, mediaType)
            if (cacheKey !== undefined) cache.set(cacheKey, dataUrl)
          } catch (error) {
            if (signal?.aborted) throw new LlmError('WorkBuddy request aborted', 'ABORTED', { cause: error })
            if (error instanceof LlmError) throw error
            const detail = error instanceof Error ? error.message : String(error)
            throw new LlmError(`WorkBuddy could not read image attachment ${imageLabel(attachment)}: ${detail}`, 'INVALID_REQUEST', { cause: error })
          }
        }
      }
      if (dataUrl === undefined) {
        throw new LlmError(`WorkBuddy cannot encode image attachment ${imageLabel(block.attachment)}: unsupported image data`, 'UNSUPPORTED_CONTENT')
      }
      content.push({ type: 'image_url', image_url: { url: dataUrl } })
    }
    result.push({ ...message, content })
  }
  return changed ? result : messages
}

/**
 * 筛选当前用户轮次（`lastUserIndex` 之后）要回放的思考文本。
 *
 * - `'turn'` + `reasoningReplayMaxChars: 0`（默认）：当前轮内完整保留每步思考，前缀只增不改，最大化 KV 缓存命中；
 *   新用户消息到来后 `lastUserIndex` 后移，上一轮思考自动丢弃，不跨轮累积。
 * - `'recent'`：仅保留最近 N 步。
 * - `'off'`：关闭思考回放。
 */
export function selectReplayedReasoning(input, lastUserIndex, policy) {
  const selected = new Map()
  if (policy.reasoningReplay === 'off') return selected

  const candidates = []
  for (let index = lastUserIndex + 1; index < input.length; index += 1) {
    const message = input[index]
    if (message?.role !== 'assistant') continue
    const text = reasoningOf(message.content)
    if (text !== '') candidates.push({ index, text })
  }
  if (candidates.length === 0) return selected

  const window = policy.reasoningReplay === 'recent'
    ? candidates.slice(-policy.reasoningReplaySteps)
    : candidates

  const budget = policy.reasoningReplayMaxChars
  if (budget === 0) {
    for (const item of window) selected.set(item.index, item.text)
    return selected
  }

  let remaining = budget
  for (let i = window.length - 1; i >= 0 && remaining > 0; i -= 1) {
    const item = window[i]
    if (item.text.length <= remaining) {
      selected.set(item.index, item.text)
      remaining -= item.text.length
    } else {
      const clipped = item.text.slice(-remaining)
      selected.set(item.index, clipped)
      remaining = 0
    }
  }
  return selected
}

/**
 * 解析本次请求应发送的 `reasoning_effort`：
 * - 显式传 `'off'` → 返回 `undefined`（关闭思考）；
 * - 显式传其他非空档位 → 原样透传；
 * - 未传 → 回落目录条目的 `defaultEffort` / `effort`（DeepSeek 兜底 `'high'`），
 *   避免未传参时静默退化为非思考模式。
 */
export function resolveEffectiveReasoningEffort(options, modelEntry) {
  const explicit = typeof options?.reasoningEffort === 'string' ? options.reasoningEffort.trim() : ''
  if (explicit !== '') {
    return explicit.toLowerCase() === 'off' ? undefined : explicit
  }
  const fromCatalog = modelEntry?.reasoning?.defaultEffort ?? modelEntry?.reasoning?.effort
  if (typeof fromCatalog === 'string' && fromCatalog.trim() !== '') {
    return fromCatalog.trim().toLowerCase() === 'off' ? undefined : fromCatalog.trim()
  }
  const modelId = typeof options?.model === 'string' ? options.model : ''
  if (/deepseek/iu.test(modelId)) return 'high'
  return undefined
}

/**
 * 把一次 `GenerateOptions` 的消息列表翻译成 chat-completions 的 `messages`。
 */
export function toWireMessages(options, policyInput) {
  const policy = normalizePolicy(policyInput)
  const messages = []
  if (typeof options.system === 'string' && options.system !== '') {
    messages.push({ role: 'system', content: options.system })
  }
  const input = Array.isArray(options.messages) ? options.messages : []
  let lastUserIndex = -1
  for (let i = input.length - 1; i >= 0; i -= 1) {
    if (input[i]?.role === 'user') {
      lastUserIndex = i
      break
    }
  }
  const replayedReasoning = selectReplayedReasoning(input, lastUserIndex, policy)

  for (const [index, message] of input.entries()) {
    switch (message.role) {
      case 'system':
        messages.push({ role: 'system', content: contentOf(message.content) })
        break
      case 'user':
        messages.push({ role: 'user', content: contentOf(message.content) })
        break
      case 'developer': {
        const content = contentOf(message.content)
        if (content !== '' && (!Array.isArray(content) || content.length > 0)) {
          messages.push({ role: 'system', content })
        }
        break
      }
      case 'assistant': {
        const content = textOf(message.content)
        const calls = toolCallsOf(message.content)
        const reasoning = replayedReasoning.get(index) ?? ''
        if (content === '' && calls.length === 0 && reasoning === '') break
        messages.push({
          role: 'assistant',
          content,
          ...reasoning === '' ? {} : { [policy.reasoningField]: reasoning },
          ...calls.length === 0 ? {} : {
            tool_calls: calls.map(call => ({
              id: String(call.id),
              type: 'function',
              function: { name: call.name, arguments: call.arguments },
            })),
          },
        })
        break
      }
      case 'tool':
        messages.push({
          role: 'tool',
          tool_call_id: String(message.toolCallId ?? message.source?.callId ?? ''),
          content: contentOf(message.content),
        })
        break
      default:
        break
    }
  }
  return messages
}

/** 组装一次请求体并返回改写/降级元数据。 */
export function buildWireRequest(options, { policy: policyInput, fallback = 'none', modelEntry } = {}) {
  const policy = normalizePolicy(policyInput)
  const messages = toWireMessages(options, policy)
  const systemKey = systemPromptKeyOf(messages)
  const body = {
    model: options.model,
    messages,
    stream: true,
  }
  if (Array.isArray(options.tools) && options.tools.length > 0) {
    body.tools = normalizeToolSchemas(options.tools.map(tool => ({
      type: 'function',
      ...tool?.deferLoading === true ? { defer_loading: true } : {},
      function: {
        name: tool.name,
        description: tool.description,
        parameters: structuredClone(tool.parameters),
      },
    })))
  }
  if (typeof options.maxTokens === 'number' && options.maxTokens > 0) body.max_tokens = options.maxTokens
  if (typeof options.temperature === 'number') body.temperature = options.temperature
  if (Array.isArray(options.stop) && options.stop.length > 0) body.stop = options.stop
  const effectiveEffort = resolveEffectiveReasoningEffort(options, modelEntry)
  if (effectiveEffort !== undefined) {
    body.reasoning_effort = effectiveEffort
  }
  const { rewritten, fallbackApplied } = prepareMessages(body.messages, {
    promptRewrite: policy.promptRewrite,
    hideDsh: policy.hideDsh,
    fallback,
    tools: body.tools,
  })
  applyCallTextWorkaround(body)
  return { body, systemKey, rewritten, fallbackApplied, effectiveEffort }
}

/** 组装一次请求体。 */
export function toWireBody(options, opts = {}) {
  return buildWireRequest(options, opts).body
}
