import test from 'node:test'
import assert from 'node:assert/strict'

import {
  buildWireRequest,
  DEFAULT_POLICY,
  normalizeUsage,
  resolveEffectiveReasoningEffort,
  streamChunks,
  toWireMessages,
  WorkBuddyAdapter,
} from '../lib/adapter.js'
import { WorkBuddyCatalog } from '../lib/catalog.js'

function sseResponse(frames) {
  const encoder = new TextEncoder()
  const payload = frames.map(f => `data: ${typeof f === 'string' ? f : JSON.stringify(f)}\n\n`).join('')
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(payload))
      controller.close()
    },
  })
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

test('DEFAULT_POLICY enables intra-turn DeepSeek reasoning replay with unlimited turn budget and reasoning field', () => {
  assert.equal(DEFAULT_POLICY.reasoningReplay, 'turn')
  assert.equal(DEFAULT_POLICY.reasoningReplayMaxChars, 0)
  assert.equal(DEFAULT_POLICY.reasoningField, 'reasoning')

  const messages = toWireMessages({
    system: 'You are helpful.',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'turn 1' }] },
      { role: 'assistant', content: [{ type: 'reasoning', text: 'old turn thought' }, { type: 'text', text: 'ans 1' }] },
      { role: 'user', content: [{ type: 'text', text: 'turn 2' }] },
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'step 1 secret thought' },
          { type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' },
        ],
      },
      { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'file body' }] },
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'step 2 follow-up thought' },
          { type: 'tool-call', id: 'c2', name: 'grep', arguments: '{}' },
        ],
      },
      { role: 'tool', toolCallId: 'c2', content: [{ type: 'text', text: 'match' }] },
    ],
  })

  // Prior turn's reasoning MUST be dropped (no cross-turn bloat)
  const turn1Asst = messages.find(m => m.role === 'assistant' && m.content === 'ans 1')
  assert.equal(turn1Asst.reasoning, undefined)

  // Both steps inside current turn MUST keep full reasoning unchanged (KV cache prefix preserved!)
  const step1 = messages.find(m => m.role === 'assistant' && m.tool_calls?.[0]?.id === 'c1')
  const step2 = messages.find(m => m.role === 'assistant' && m.tool_calls?.[0]?.id === 'c2')
  assert.equal(step1.reasoning, 'step 1 secret thought')
  assert.equal(step2.reasoning, 'step 2 follow-up thought')
})

test('resolveEffectiveReasoningEffort falls back to catalog defaultEffort and DeepSeek high, respects explicit off', () => {
  const entry = { id: 'deepseek-v4.1-flash', reasoning: { supportedEfforts: ['low', 'high', 'max'], defaultEffort: 'high' } }
  assert.equal(resolveEffectiveReasoningEffort({ model: 'deepseek-v4.1-flash' }, entry), 'high')
  assert.equal(resolveEffectiveReasoningEffort({ model: 'deepseek-v4.1-flash', reasoningEffort: 'max' }, entry), 'max')
  assert.equal(resolveEffectiveReasoningEffort({ model: 'deepseek-v4.1-flash', reasoningEffort: 'off' }, entry), undefined)
  assert.equal(resolveEffectiveReasoningEffort({ model: 'deepseek-v4.1-flash' }, undefined), 'high')
  assert.equal(resolveEffectiveReasoningEffort({ model: 'other-model' }, undefined), undefined)
})

test('buildWireRequest preserves defer_loading:true on deferred tools and attaches defaultEffort', () => {
  const { body, effectiveEffort } = buildWireRequest(
    {
      model: 'deepseek-v4.1-flash',
      system: 'You are an AI agent powered by DeepSeek Harness.',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      tools: [
        { name: 'read', description: 'Read file', parameters: { type: 'object', properties: {} } },
        { name: 'mcp_extra', deferLoading: true, description: 'Extra', parameters: { type: 'object', properties: {} } },
      ],
    },
    { modelEntry: { id: 'deepseek-v4.1-flash', reasoning: { defaultEffort: 'high' } } },
  )
  assert.equal(effectiveEffort, 'high')
  assert.equal(body.reasoning_effort, 'high')
  assert.equal(body.tools.length, 2)
  assert.equal(body.tools[0].defer_loading, undefined)
  assert.equal(body.tools[1].defer_loading, true)
  assert.ok(body.messages[0].content.includes('You are an AI agent, powered by DeepSeek Harness.'))
})

test('normalizeUsage handles prompt_cache_hit_tokens and completion_thinking_tokens', () => {
  const u = normalizeUsage({
    prompt_tokens: 1231,
    completion_tokens: 50,
    total_tokens: 1281,
    prompt_cache_hit_tokens: 1024,
    completion_thinking_tokens: 35,
  })
  assert.deepEqual(u, {
    inputTokens: 207,
    outputTokens: 50,
    totalTokens: 1281,
    cacheReadTokens: 1024,
    reasoningTokens: 35,
  })
})

test('WorkBuddyAdapter declares systemPromptUpdate:in-history, caches 11128 fallback, and tracks cacheHitRate', async () => {
  const catalog = new WorkBuddyCatalog()
  catalog.set([{
    id: 'deepseek-v4.1-flash',
    name: 'DeepSeek-V4.1-Flash',
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    supportsImages: true,
    reasoning: { supportedEfforts: ['low', 'high', 'max'], defaultEffort: 'high' },
  }])
  catalog.markReady()

  const sentBodies = []
  let callCount = 0
  const adapter = new WorkBuddyAdapter({
    store: { current: async () => ({ accessToken: 'tok', domain: 'codebuddy.cn' }) },
    catalog,
    postChat: async (_cred, body) => {
      callCount += 1
      sentBodies.push(structuredClone(body))
      if (callCount === 1) {
        return new Response(JSON.stringify({ code: 11128, msg: 'blocked' }), { status: 400 })
      }
      return sseResponse([
        { choices: [{ delta: { reasoning_content: 'thinking...' } }] },
        { choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020, prompt_cache_hit_tokens: 800, completion_thinking_tokens: 15 } },
        '[DONE]',
      ])
    },
  })

  const resolved = await adapter.resolveModel('workbuddy', 'deepseek-v4.1-flash')
  assert.equal(resolved.systemPromptUpdate, 'in-history')
  assert.equal(resolved.reasoning.defaultEffort, 'high')

  const chunks = []
  for await (const c of adapter.stream({
    provider: 'workbuddy',
    model: 'deepseek-v4.1-flash',
    sessionId: 's-1',
    system: 'You are a special coding agent powered by CustomX.',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  })) {
    chunks.push(c)
  }

  assert.equal(callCount, 2)
  assert.equal(sentBodies[0].reasoning_effort, 'high')
  assert.ok(sentBodies[1].messages[0].content.includes('agent, powered by CustomX'))
  assert.ok(chunks.some(c => c.type === 'reasoning-delta' && c.text === 'thinking...'))
  assert.ok(chunks.some(c => c.type === 'text-delta' && c.text === 'done'))
  assert.equal(chunks.at(-1).reason.kind, 'stop')

  const diag = adapter.getDiagnostics()
  assert.equal(diag.stats.channelRejections, 1)
  assert.equal(diag.stats.commaFallbackHits, 1)
  assert.equal(diag.stats.cacheHitRate, 0.8)
  assert.equal(diag.stats.totalReasoningTokens, 15)
  assert.equal(diag.cachedFallbacks.comma, 1)
})

test('streamChunks handles incremental tool_calls and empty response error', async () => {
  const res = sseResponse([
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_9', function: { name: 'read', arguments: '{"file' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '_path":"a.js"}' } }] }, finish_reason: 'tool_calls' }] },
    '[DONE]',
  ])
  const chunks = []
  for await (const c of streamChunks(res)) chunks.push(c)
  const end = chunks.find(c => c.type === 'block-end' && c.block.type === 'tool-call')
  assert.deepEqual(end.block, { type: 'tool-call', id: 'call_9', name: 'read', arguments: '{"file_path":"a.js"}' })
  assert.equal(chunks.at(-1).reason.kind, 'tool-calls')

  await assert.rejects(
    async () => {
      for await (const _ of streamChunks(sseResponse(['[DONE]']))) {}
    },
    err => err && err.code === 'EMPTY_RESPONSE',
  )
})
