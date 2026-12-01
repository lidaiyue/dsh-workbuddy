/**
 * WorkBuddy SSE 流解析与 usage 归一化层。
 *
 * @module dsh-workbuddy/sse
 */

import { LlmError } from '@deepseek-ai/dsh-llm'

/**
 * How much of an unfinished SSE line may sit in memory. A well-formed stream
 * ends every line, so a buffer past this means the upstream is sending a single
 * unbroken record (or garbage) and the turn must fail instead of growing.
 */
export const MAX_SSE_BUFFER_BYTES = 8 * 1024 * 1024

export function toTransportError(error, signal, label, timedOut = false) {
  if (timedOut) return new LlmError(`WorkBuddy ${label} timed out`, 'TIMEOUT', { cause: error })
  if (signal?.aborted) return new LlmError('WorkBuddy request aborted', 'ABORTED', { cause: error })
  if (error instanceof LlmError) return error
  const detail = error instanceof Error ? error.message : String(error)
  return new LlmError(`WorkBuddy ${label} failed: ${detail}`, 'TRANSPORT', { cause: error })
}

/** 上游 usage → 宿主的 `TokenUsage`（缓存命中从输入里扣掉）。 */
export function normalizeUsage(usage) {
  if (typeof usage !== 'object' || usage === null) return undefined
  const prompt = typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : 0
  const completion = typeof usage.completion_tokens === 'number' ? usage.completion_tokens : 0
  const cachedCandidates = [
    usage.cache_read_input_tokens,
    usage.prompt_tokens_details?.cached_tokens,
    usage.prompt_cache_hit_tokens,
    usage.cached_tokens,
  ]
  let cached = 0
  for (const candidate of cachedCandidates) {
    if (typeof candidate === 'number' && candidate > 0) {
      cached = candidate
      break
    }
  }
  const reasoning = typeof usage.completion_tokens_details?.reasoning_tokens === 'number'
    ? usage.completion_tokens_details.reasoning_tokens
    : typeof usage.completion_thinking_tokens === 'number'
      ? usage.completion_thinking_tokens
      : undefined
  return {
    inputTokens: Math.max(0, prompt - cached),
    outputTokens: completion,
    ...typeof usage.total_tokens === 'number' ? { totalTokens: usage.total_tokens } : {},
    ...cached > 0 ? { cacheReadTokens: cached } : {},
    ...reasoning === undefined ? {} : { reasoningTokens: reasoning },
  }
}

function firstReasoningDelta(delta) {
  for (const field of ['reasoning_content', 'reasoning', 'reasoning_text']) {
    const value = delta?.[field]
    if (typeof value === 'string' && value !== '') return value
  }
  return ''
}

function finishReasonOf(reason, hasToolCalls) {
  if (reason === 'tool_calls' || reason === 'function_call') return { kind: 'tool-calls' }
  if (reason === 'length') return { kind: 'max-tokens' }
  if (reason === 'error') return { kind: 'error', failure: { message: 'WorkBuddy reported an error finish reason', code: 'TRANSPORT' } }
  if (hasToolCalls && (reason === undefined || reason === null)) return { kind: 'tool-calls' }
  if (reason === 'stop') return { kind: 'stop' }
  return { kind: 'error', failure: { message: 'WorkBuddy stream ended without a finish reason', code: 'TRANSPORT' } }
}

/**
 * 把上游 SSE 原样翻译成 `StreamChunk`。
 */
export async function * streamChunks(response, options = {}) {
  if (response.body === null) throw new LlmError('WorkBuddy returned no response body', 'EMPTY_RESPONSE')
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  const reasoning = { type: 'reasoning', index: 0, open: false, used: false, text: '' }
  const text = { type: 'text', index: 1, open: false, used: false, text: '' }
  const tools = new Map()
  let nextBlockIndex = 2
  let finishReason
  let usage
  let emitted = false
  let buffer = ''

  const openBlock = (slot) => {
    if (slot.open) return undefined
    if (slot.used) slot.index = nextBlockIndex++
    slot.used = true
    slot.open = true
    slot.text = ''
    emitted = true
    return { type: 'block-start', index: slot.index, blockType: slot.type }
  }
  const closeBlock = (slot) => {
    if (!slot.open) return undefined
    slot.open = false
    return { type: 'block-end', index: slot.index, block: { type: slot.type, text: slot.text } }
  }

  const abortSignal = options.idleSignal ?? options.signal
  const onAbort = () => { reader.cancel().catch(() => {}) }
  if (abortSignal !== undefined) {
    if (abortSignal.aborted) onAbort()
    else abortSignal.addEventListener('abort', onAbort, { once: true })
  }

  try {
    let finished = false
    while (true) {
      if (!finished) {
        if (options.isTimedOut?.() === true) throw new LlmError('WorkBuddy stream idle timed out', 'TIMEOUT')
        if (options.signal?.aborted === true) throw new LlmError('WorkBuddy request aborted', 'ABORTED')
        let readResult
        try {
          readResult = await reader.read()
        } catch (error) {
          throw toTransportError(error, options.signal, 'stream transport', options.isTimedOut?.() === true)
        }
        if (options.isTimedOut?.() === true) throw new LlmError('WorkBuddy stream idle timed out', 'TIMEOUT')
        if (options.signal?.aborted === true) throw new LlmError('WorkBuddy request aborted', 'ABORTED')
        options.onActivity?.()
        const { value, done } = readResult
        if (done) {
          finished = true
          buffer += '\n'
        } else {
          buffer += value
        }
      }
      let newline
      while ((newline = buffer.indexOf('\n')) >= 0) {
        let line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        if (line.endsWith('\r')) line = line.slice(0, -1)
        if (!line.startsWith('data:')) continue
        const data = line.slice(5).trim()
        if (data === '') continue
        if (data === '[DONE]') {
          finished = true
          break
        }
        let chunk
        try {
          chunk = JSON.parse(data)
        } catch {
          continue
        }
        if (typeof chunk.usage === 'object' && chunk.usage !== null) usage = chunk.usage
        const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined
        if (choice === undefined) continue
        if (typeof choice.finish_reason === 'string' && choice.finish_reason !== '') {
          finishReason = choice.finish_reason
        }
        const delta = choice.delta
        if (delta === undefined || delta === null) continue

        const thinking = firstReasoningDelta(delta)
        if (thinking !== '') {
          const closedText = closeBlock(text)
          if (closedText !== undefined) yield closedText
          const started = openBlock(reasoning)
          if (started !== undefined) yield started
          reasoning.text += thinking
          yield { type: 'reasoning-delta', index: reasoning.index, text: thinking }
        }

        if (typeof delta.content === 'string' && delta.content !== '') {
          const closedReasoning = closeBlock(reasoning)
          if (closedReasoning !== undefined) yield closedReasoning
          const started = openBlock(text)
          if (started !== undefined) yield started
          text.text += delta.content
          yield { type: 'text-delta', index: text.index, text: delta.content }
        }

        if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
          const closedReasoning = closeBlock(reasoning)
          if (closedReasoning !== undefined) yield closedReasoning
          const closedText = closeBlock(text)
          if (closedText !== undefined) yield closedText
          for (const [position, call] of delta.tool_calls.entries()) {
            const key = typeof call.index === 'number' ? call.index : position
            let block = tools.get(key)
            if (block === undefined) {
              block = { index: nextBlockIndex++, open: false, id: '', name: '', arguments: '', pendingArguments: '' }
              tools.set(key, block)
            }
            if (typeof call.id === 'string' && call.id !== '') block.id = call.id
            if (typeof call.function?.name === 'string' && call.function.name !== '') block.name = call.function.name
            if (!block.open) {
              block.open = true
              emitted = true
              yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
            }
            const argumentsDelta = typeof call.function?.arguments === 'string' ? call.function.arguments : ''
            if (argumentsDelta !== '') {
              block.arguments += argumentsDelta
              block.pendingArguments += argumentsDelta
            }
            if (block.id !== '' && block.name !== '' && block.pendingArguments !== '') {
              yield {
                type: 'tool-call-delta',
                index: block.index,
                id: block.id,
                name: block.name,
                argumentsDelta: block.pendingArguments,
              }
              block.pendingArguments = ''
            }
          }
        }
      }
      if (buffer.length > MAX_SSE_BUFFER_BYTES) {
        throw new LlmError('WorkBuddy sent an unterminated event line', 'MALFORMED_RESPONSE')
      }
      if (finished) break
    }
  } finally {
    abortSignal?.removeEventListener('abort', onAbort)
    reader.cancel().catch(() => {})
  }

  if (options.isTimedOut?.() === true) throw new LlmError('WorkBuddy stream idle timed out', 'TIMEOUT')
  if (options.signal?.aborted === true) throw new LlmError('WorkBuddy request aborted', 'ABORTED')

  const closedReasoning = closeBlock(reasoning)
  if (closedReasoning !== undefined) yield closedReasoning
  const closedText = closeBlock(text)
  if (closedText !== undefined) yield closedText
  for (const block of tools.values()) {
    if (block.pendingArguments !== '') {
      yield {
        type: 'tool-call-delta',
        index: block.index,
        id: block.id === '' ? `call-${block.index}` : block.id,
        ...block.name === '' ? {} : { name: block.name },
        argumentsDelta: block.pendingArguments,
      }
    }
    yield {
      type: 'block-end',
      index: block.index,
      block: {
        type: 'tool-call',
        id: block.id === '' ? `call-${block.index}` : block.id,
        name: block.name,
        arguments: block.arguments,
      },
    }
  }
  if (!emitted) throw new LlmError('WorkBuddy returned an empty response', 'EMPTY_RESPONSE')

  const normalizedUsage = normalizeUsage(usage)
  if (normalizedUsage !== undefined) {
    options.onUsage?.(normalizedUsage)
    yield { type: 'usage', usage: normalizedUsage }
  }
  yield { type: 'finish', reason: finishReasonOf(finishReason, tools.size > 0) }
}
