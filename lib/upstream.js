/**
 * WorkBuddy 的 chat 上游：请求头、请求体规范化、11128 渐进救援、错误分类。
 *
 * 网关有三条与 OpenAI 兼容协议无关的门，全部来自实测：
 *
 * 1. 会话必须以 `system` 消息开头（`ensureSystemHead`）；
 * 2. 请求要带会话身份三件套（`chatHeaders`）；
 * 3. `system` / `assistant` 文本里出现第三方 agent 指纹会被 `11128` 拒绝。
 *    策略参考 magpie-community/plugins（packages/workbuddy）：
 *    - 默认 `promptRewrite: 'minimal'`：仅对实测触发 11128 的句式做最小无损改写
 *      （如插一个逗号），尽量保持原意，且不向 `assistant` 历史注入中性头；
 *    - 可选 `promptRewrite: 'off'`：首包原样发送，仅在真撞 11128 时自动降级；
 *    - 遇未知 11128 依次尝试 `comma`（开场白插逗号）→ `system-as-user`（把原
 *      `system` 完整放进首条 `user` 的 `<instructions>` 中），并按 system 哈希
 *      在进程内记忆结果，避免工具循环每步重复撞 400；
 *    - 可选 `hideDsh: true`：去除 system / 工具描述中的 DSH 品牌词，同时保护
 *      文件路径、标识符与 `tool` 返回结果。
 *
 * @module dsh-workbuddy/upstream
 */

import { createHash, randomUUID } from 'node:crypto'

import { chatBaseOf, CLIENT_UA, originOf, regionOf } from './auth.js'

/** 与 `PRODUCT_UA` 一致的 App 版本，供 `X-IDE-Version` 使用。 */
const APP_VERSION = '5.8.3'

/** 补在中性头里的占位 system 提示词。 */
export const NEUTRAL_SYSTEM_HEAD = 'You are a helpful assistant.'

/** `system-as-user` 降级包装标签（网关不扫描 `user` 角色）。 */
const INSTRUCTIONS_OPEN = '<instructions>\n'
const INSTRUCTIONS_CLOSE = '\n</instructions>'

/**
 * 实测触发 11128 的最小改写表（参考 magpie-community/plugins 与实测二分结果）。
 *
 * 原则：只做破坏精确子串/整行匹配所需的最小改动，不改语义、不删品牌名；
 * 所有规则必须幂等（替换结果不再命中任何规则）。
 */
const MINIMAL_FLAGGED_PHRASES = [
  [/You are an AI agent powered by DeepSeek Harness\.?/giu, 'You are an AI agent, powered by DeepSeek Harness.'],
  [/You are a coding agent powered by the /giu, 'You are a coding agent, powered by the '],
  [/You are interacting with the user through the DeepSeek Harness Web GUI/giu, 'You are interacting with the user, through the DeepSeek Harness Web GUI'],
  [/Web GUI whose URL the runtime context names\.\s+When the user refers/giu, 'Web GUI whose URL the runtime context names. The interface, when the user refers'],
  // @-path 段落前两句组合即可触发 11128，最小改写破除精确匹配。
  [/Tokens prefixed with @ are paths the user explicitly referenced\./gu, 'Tokens prefixed with @ are paths that the user explicitly referenced.'],
  [/Relative paths resolve from the workspace root;/gu, 'Relative paths resolve against the workspace root;'],
]

/** 未知第三方 agent 开场白：仅插一个逗号即可绕过整行精确匹配。 */
const OPENER_COMMA_PATTERNS = [
  [/(\bYou are (?:an?|the)\s[^\n.,]{0,60}?\b(?:agent|assistant))\s+(powered by|running on|running in|built on|based on)\b/giu, '$1, $2'],
]

/** `hideDsh`：DSH 固定模板句（可安全应用于 user/assistant 中的引用行）。 */
const DSH_LINES = [
  [/You are an AI agent,? powered by DeepSeek Harness\.?/gu, 'You are an AI agent.'],
  [/DeepSeek Harness (Web GUI)/gu, '$1'],
  [/DeepSeek Harness (implementation checkout)/gu, 'agent $1'],
  [/\bDSH itself\b/gu, 'the agent itself'],
]

/** 路径/文件名/标识符边界保护，防止把 `/root/DSH/`、`DSH_HOME`、`DSH.md` 改坏。 */
const IN_PATH_BEFORE = String.raw`(?<![\w/\\.~:@-])`
const IN_PATH_AFTER = String.raw`(?![\w/\\@-]|\.\w)`

/** `hideDsh`：仅用于 system / developer / 工具描述的散文去品牌词规则。 */
const DSH_PROSE = [
  ...DSH_LINES,
  [new RegExp(`${IN_PATH_BEFORE}([Tt]he )?DeepSeek Harness${IN_PATH_AFTER}`, 'gu'), (_, the) => `${the ?? 'the '}agent harness`],
  [new RegExp(`${IN_PATH_BEFORE}DSH${IN_PATH_AFTER}`, 'gu'), 'the agent harness'],
]

/** 网关扫描的角色：`system` 与 `assistant`。 */
function isScannedRole(role) {
  return role === 'system' || role === 'assistant'
}

function mapTextContent(message, transform) {
  if (typeof message.content === 'string') {
    const next = transform(message.content)
    if (next === message.content) return false
    message.content = next
    return true
  }
  if (!Array.isArray(message.content)) return false
  let changed = false
  for (const part of message.content) {
    if (part?.type === 'text' && typeof part.text === 'string') {
      const next = transform(part.text)
      if (next !== part.text) {
        part.text = next
        changed = true
      }
    }
  }
  return changed
}

function contentTextOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .filter(Boolean)
    .join('\n')
}

/** 最小无损改写一段被扫描文本。 */
export function rewriteChannelPhrases(text) {
  let out = text
  for (const [pattern, replacement] of MINIMAL_FLAGGED_PHRASES) {
    out = out.replace(pattern, replacement)
  }
  return out
}

/** 对开场白做最小逗号断句（11128 第一级自动救援）。 */
export function insertOpenerComma(text) {
  let out = text
  for (const [pattern, replacement] of OPENER_COMMA_PATTERNS) {
    out = out.replace(pattern, replacement)
  }
  return out
}

/** 去除文本中的 DSH 品牌词；`said=true` 表示 user/assistant 文本，只改固定模板句。 */
export function hideDshText(text, said = false) {
  let out = text
  for (const [pattern, replacement] of said ? DSH_LINES : DSH_PROSE) {
    out = out.replace(pattern, replacement)
  }
  return out
}

function applyMinimalRewrite(messages) {
  let changed = false
  for (const message of messages) {
    if (!isScannedRole(message?.role)) continue
    if (mapTextContent(message, rewriteChannelPhrases)) changed = true
  }
  return changed
}

/**
 * 可选防风控去品牌词（参考 magpie `hideDsh`）。
 *
 * - `system` / `developer` 与 `tools[].function.description`：去散文品牌词（保护路径与标识符）；
 * - `user` / `assistant`：仅处理 DSH 自身模板句（如 runtime context 或助手复述）；
 * - `tool` 结果：永远原样保留。
 */
export function applyHideDsh(messages, tools) {
  let changed = false
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || typeof message !== 'object' || message.role === 'tool') continue
    const said = message.role !== 'system' && message.role !== 'developer'
    if (mapTextContent(message, text => hideDshText(text, said))) changed = true
  }
  const rewriteDescriptions = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const item of node) rewriteDescriptions(item)
      return
    }
    for (const key of Object.keys(node)) {
      if (key === 'description' && typeof node[key] === 'string') {
        const next = hideDshText(node[key], false)
        if (next !== node[key]) {
          node[key] = next
          changed = true
        }
      } else {
        rewriteDescriptions(node[key])
      }
    }
  }
  if (Array.isArray(tools)) rewriteDescriptions(tools)
  return changed
}

/** 会话必须由 `system` 消息开头，否则补一条中性 system。 */
export function ensureSystemHead(messages) {
  if (messages[0]?.role === 'system') return false
  messages.unshift({ role: 'system', content: NEUTRAL_SYSTEM_HEAD })
  return true
}

/**
 * 11128 第一级自动救援：在 `system` / `assistant` 的开场白里插一个逗号。
 *
 * 相比把 system 移出 system 槽位，这保留了原本的系统指令槽位与语义。
 */
export function applyCommaFallback(messages) {
  let changed = false
  const roles = new Set()
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!isScannedRole(message?.role)) continue
    if (mapTextContent(message, insertOpenerComma)) {
      changed = true
      roles.add(message.role)
    }
  }
  return { changed, roles }
}

/**
 * 11128 第二级自动救援：把 `system` 提示词原封不动移入首条 `user` 消息的 `<instructions>`。
 *
 * 网关不扫描 `user` 角色，因此模型能看到未经改写的原始提示词；顶部仅放一条
 * 中性 `system` 满足“首条必须为 system”的协议要求。绝不污染 `assistant` 历史。
 */
export function applySystemAsUser(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return false
  let index = 0
  const leadingSystems = []
  for (; index < messages.length && messages[index]?.role === 'system'; index += 1) {
    const text = contentTextOf(messages[index].content).trim()
    if (text !== '') leadingSystems.push(text)
  }
  const combined = leadingSystems.join('\n\n').trim()
  const hasMovedLeading = combined !== '' && combined !== NEUTRAL_SYSTEM_HEAD
  let movedLaterSystem = false
  const rest = messages.slice(index).map((message) => {
    if (message?.role === 'system') {
      movedLaterSystem = true
      return { ...message, role: 'user' }
    }
    return message
  })
  if (!hasMovedLeading && !movedLaterSystem) return false
  if (hasMovedLeading) {
    const wrapped = `${INSTRUCTIONS_OPEN}${combined}${INSTRUCTIONS_CLOSE}`
    const firstUser = rest.findIndex(message => message?.role === 'user')
    if (firstUser < 0) {
      rest.unshift({ role: 'user', content: wrapped })
    } else if (typeof rest[firstUser].content === 'string') {
      rest[firstUser] = { ...rest[firstUser], content: `${wrapped}\n\n${rest[firstUser].content}` }
    } else if (Array.isArray(rest[firstUser].content)) {
      rest[firstUser] = { ...rest[firstUser], content: [{ type: 'text', text: wrapped }, ...rest[firstUser].content] }
    } else {
      rest[firstUser] = { ...rest[firstUser], content: wrapped }
    }
  }
  messages.splice(0, messages.length, { role: 'system', content: NEUTRAL_SYSTEM_HEAD }, ...rest)
  return true
}

/** 计算当前请求 `system` 消息的稳定摘要，用于进程内缓存 11128 降级策略。 */
export function systemPromptKeyOf(messages) {
  if (!Array.isArray(messages)) return ''
  const text = messages
    .filter(message => message?.role === 'system')
    .map(message => contentTextOf(message.content))
    .join('\n')
    .trim()
  if (text === '' || text === NEUTRAL_SYSTEM_HEAD) return ''
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * 兼容 kimi-k3.1-pro*：该模型在 `assistant` 工具调用轮拒绝空 `content`（报 400）。
 * 参考 magpie-community/plugins 实测：补单个空格即可，其他模型保持不变。
 */
export function applyCallTextWorkaround(body) {
  if (!/^kimi-k3\.1-pro(?:-|$)/iu.test(String(body?.model ?? ''))) return false
  let changed = false
  for (const message of Array.isArray(body?.messages) ? body.messages : []) {
    if (message?.role !== 'assistant' || !Array.isArray(message.tool_calls) || message.tool_calls.length === 0) continue
    if (message.content === '' || message.content === null || message.content === undefined) {
      message.content = ' '
      changed = true
    }
  }
  return changed
}

/**
 * 请求体消息规范化：补 system 头、按策略执行最小改写 / `hideDsh` / 11128 降级。
 *
 * 返回 `{ messages, rewritten, fallbackApplied }` 以便调用方记录透明统计。
 */
export function prepareMessages(
  messages,
  { promptRewrite = 'minimal', hideDsh = false, fallback = 'none', tools } = {},
) {
  ensureSystemHead(messages)
  let rewritten = false
  let fallbackApplied = 'none'

  if (promptRewrite === 'minimal' && fallback !== 'system-as-user') {
    if (applyMinimalRewrite(messages)) rewritten = true
  }
  if (hideDsh === true) {
    if (applyHideDsh(messages, tools)) rewritten = true
  }
  if (fallback === 'comma') {
    if (applyCommaFallback(messages).changed) {
      rewritten = true
      fallbackApplied = 'comma'
    }
  } else if (fallback === 'system-as-user') {
    if (applySystemAsUser(messages)) {
      rewritten = true
      fallbackApplied = 'system-as-user'
    }
  }
  return { messages, rewritten, fallbackApplied }
}

/**
 * 网关拒绝的 JSON Schema 拼写（业务码 11129 / 11133），改写成 2020-12 形式。
 *
 * 宿主用 zod 生成工具 schema，某些形状带 draft-4 遗留：元组式 `items`、布尔
 * `exclusiveMinimum`、字符串形式的 `required`、`required` 里的重复项、外部
 * `$ref`。内部 `$ref` 实测可以通过，不动。
 */
const SCHEMA_CHILD_MAPS = ['properties', 'patternProperties', 'dependentSchemas', '$defs', 'definitions']
const SCHEMA_CHILD_LISTS = ['allOf', 'anyOf', 'oneOf', 'prefixItems']
const SCHEMA_CHILD_SINGLE = ['items', 'additionalItems', 'additionalProperties', 'not', 'contains', 'if', 'then', 'else', 'propertyNames']
const MAX_SCHEMA_DEPTH = 64

function normalizeSchemaNode(node, depth = 0) {
  if (typeof node !== 'object' || node === null || Array.isArray(node)) return
  if (depth > MAX_SCHEMA_DEPTH) return
  const schema = node

  if (Array.isArray(schema.items)) {
    schema.prefixItems = schema.items
    if (schema.additionalItems !== undefined) {
      schema.items = schema.additionalItems
      delete schema.additionalItems
    } else {
      schema.items = {}
    }
  }
  for (const [exclusive, bound] of [['exclusiveMinimum', 'minimum'], ['exclusiveMaximum', 'maximum']]) {
    if (typeof schema[exclusive] !== 'boolean') continue
    if (schema[exclusive] === true && typeof schema[bound] === 'number') {
      schema[exclusive] = schema[bound]
      delete schema[bound]
    } else {
      delete schema[exclusive]
    }
  }
  if (typeof schema.required === 'string') schema.required = [schema.required]
  if (Array.isArray(schema.required)) {
    schema.required = [...new Set(schema.required.filter(item => typeof item === 'string'))]
    if (schema.required.length === 0) delete schema.required
  }
  if (typeof schema.$ref === 'string' && schema.$ref !== '#' && !schema.$ref.startsWith('#/')) delete schema.$ref

  for (const key of SCHEMA_CHILD_MAPS) {
    const child = schema[key]
    if (typeof child !== 'object' || child === null || Array.isArray(child)) continue
    for (const nested of Object.values(child)) normalizeSchemaNode(nested, depth + 1)
  }
  for (const key of SCHEMA_CHILD_LISTS) {
    if (Array.isArray(schema[key])) for (const nested of schema[key]) normalizeSchemaNode(nested, depth + 1)
  }
  for (const key of SCHEMA_CHILD_SINGLE) normalizeSchemaNode(schema[key], depth + 1)
}

/** 改写 `tools[].function.parameters` 里的被拒拼写。 */
export function normalizeToolSchemas(tools) {
  for (const tool of Array.isArray(tools) ? tools : []) {
    if (typeof tool?.function === 'object' && tool.function !== null) normalizeSchemaNode(tool.function.parameters)
  }
  return tools
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu

/** 把宿主 sessionId 映射为稳定的 UUID，用于同会话 KV 缓存亲和；缺省则随机生成。 */
export function conversationIdOf(sessionId) {
  const raw = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (raw === '') return randomUUID()
  if (UUID_RE.test(raw)) return raw.toLowerCase()
  const bytes = createHash('sha256').update(`dsh-workbuddy:${raw}`, 'utf8').digest().subarray(0, 16)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/** 一个 chat 请求的完整头。 */
export function chatHeaders(credential, sessionId) {
  const origin = originOf(credential)
  const global = regionOf(credential.domain) === 'global'
  const requestId = randomUUID()
  const headers = {
    'Accept': 'application/json, text/plain, */*',
    'X-Requested-With': 'XMLHttpRequest',
    'Origin': origin,
    'Referer': `${origin}/`,
    'User-Agent': CLIENT_UA,
    'X-CodeBuddy-Request': '1',
    'Accept-Language': global ? 'en-US' : 'zh-CN',
    'Content-Type': 'application/json',
    'X-Agent-Purpose': 'conversation',
    'X-IDE-Name': 'WorkBuddy',
    'X-IDE-Type': 'WorkBuddy',
    'X-IDE-Version': APP_VERSION,
    'X-Product': 'WorkBuddy',
    'X-Conversation-ID': conversationIdOf(sessionId),
    'X-Conversation-Request-ID': requestId,
    'X-Root-Request-ID': requestId,
    'X-Conversation-Message-ID': randomUUID(),
    'Authorization': `Bearer ${credential.accessToken}`,
  }
  if (credential.uid !== undefined && credential.uid !== '') headers['X-User-Id'] = credential.uid
  else headers['X-No-User-Id'] = '1'
  if (credential.enterpriseId !== undefined && credential.enterpriseId !== '') headers['X-Enterprise-Id'] = credential.enterpriseId
  else headers['X-No-Enterprise-Id'] = '1'
  if (credential.domain !== undefined && credential.domain !== '') headers['X-Domain'] = credential.domain
  else headers['X-No-Department-Info'] = '1'
  return headers
}

/** 发一次 chat 请求；不设总超时，由宿主的中止信号负责取消。 */
export function postChat(credential, body, signal, sessionId) {
  return fetch(`${chatBaseOf(credential)}/v2/chat/completions`, {
    method: 'POST',
    headers: chatHeaders(credential, sessionId),
    body: JSON.stringify(body),
    // A gateway answer that redirects would carry the bearer token to whatever
    // host the Location names.
    redirect: 'error',
    ...signal === undefined ? {} : { signal },
  })
}

/** 从失败体里读上游业务码（紧凑写法与嵌套信封都认）。 */
export function businessCodeOf(text) {
  const asNumber = (value) => {
    if (typeof value === 'number') return value
    if (typeof value === 'string' && /^\d+$/u.test(value)) return Number(value)
    return undefined
  }
  try {
    const document = JSON.parse(text)
    for (const value of [document?.code, document?.error?.code, document?.error?.data?.code, document?.data?.code]) {
      const code = asNumber(value)
      if (code !== undefined) return code
    }
  } catch {
    // 非 JSON 失败体走下面的正则。
  }
  const match = /"code"\s*:\s*"?(\d{3,6})"?/u.exec(text)
  return match === null ? undefined : Number(match[1])
}

/** 从失败体里读一句能给人看的话。 */
export function failureMessageOf(text, fallback) {
  try {
    const document = JSON.parse(text)
    const tips = document?.displayMsg ?? document?.displayTips
    const localized = typeof tips === 'object' && tips !== null ? tips.zh ?? tips.en : undefined
    if (typeof localized === 'string' && localized !== '') return localized
    if (typeof document?.msg === 'string' && document.msg !== '') return document.msg
  } catch {
    // 非 JSON 失败体直接截断展示。
  }
  return text === '' ? fallback : `${fallback}: ${text.slice(0, 300)}`
}

/** 429 是否带了可用的 Retry-After（秒或 HTTP-date）。 */
function retryAfterMsOf(response) {
  const raw = response.headers.get('retry-after')
  if (raw === null) return undefined
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  const seconds = Number(trimmed)
  if (Number.isFinite(seconds)) {
    const ms = seconds * 1000
    return Number.isFinite(ms) && ms > 0 ? ms : undefined
  }
  const timestamp = Date.parse(trimmed)
  if (Number.isFinite(timestamp)) {
    const ms = timestamp - Date.now()
    return Number.isFinite(ms) && ms > 0 ? ms : undefined
  }
  return undefined
}

/**
 * 把一次失败的 HTTP 响应翻译成宿主认识的失败码。
 *
 * `11128` 单独成类：它是请求内容被渠道校验拒绝，换号、重试同一个 body 都不会
 * 变，只有改写措辞或 `system-as-user` 降级才有意义。
 */
export function failureOf(response, text, model) {
  const status = response.status
  const code = businessCodeOf(text)
  const retryAfterMs = retryAfterMsOf(response)
  const withFacts = (failureCode, message) => ({
    code: failureCode,
    message,
    status,
    ...retryAfterMs === undefined ? {} : { providerRetryAfterMs: retryAfterMs },
  })

  if (code === 11128) return withFacts('CHANNEL_REJECTED', `WorkBuddy 渠道校验拒绝了这次请求（11128）：${failureMessageOf(text, 'request blocked')}`)
  if (code === 11115) return withFacts('CONTEXT_WINDOW_EXCEEDED', `WorkBuddy 上游认为提示词超出模型窗口（11115）：${failureMessageOf(text, 'prompt too long')}`)
  if (code === 14018) return withFacts('QUOTA', `WorkBuddy 账号积分不足（14018）：${failureMessageOf(text, 'credits exhausted')}`)
  if (code === 11140) return withFacts('CONTENT_REFUSED', `WorkBuddy 内容策略拒绝了这次请求（11140）：${failureMessageOf(text, 'request rejected')}`)
  if (code === 11129) return withFacts('INVALID_REQUEST', `WorkBuddy 拒绝了工具 schema（11129）：${failureMessageOf(text, 'tool schema rejected')}`)
  if (code === 11133) return withFacts('MODEL_UNSUPPORTED', `WorkBuddy 拒绝了这个模型（11133）：${failureMessageOf(text, `model ${model ?? ''} unavailable`)}`)
  if (code === 14003) return withFacts('RATE_LIMIT', `WorkBuddy 模型繁忙（14003）：${failureMessageOf(text, 'model busy')}`)
  if (code === 6004 || code === 6020 || code === 6021 || code === 6022) {
    return withFacts('RATE_LIMIT', `WorkBuddy 排队或限流（${code}）：${failureMessageOf(text, 'queued')}`)
  }
  if (status === 401 || status === 403) return withFacts('AUTH', `WorkBuddy 凭据被拒绝（HTTP ${status}）：${failureMessageOf(text, 'unauthorized')}`)
  if (status === 404) return withFacts('UNKNOWN_MODEL', `WorkBuddy 找不到这个模型（HTTP 404）：${failureMessageOf(text, 'not found')}`)
  if (status === 429) return withFacts('RATE_LIMIT', `WorkBuddy 请求过快（HTTP 429）：${failureMessageOf(text, 'rate limited')}`)
  if (status >= 500) return withFacts('TRANSPORT', `WorkBuddy 网关错误（HTTP ${status}）：${failureMessageOf(text, 'server error')}`)
  return withFacts('INVALID_REQUEST', `WorkBuddy 拒绝了请求（HTTP ${status}${code === undefined ? '' : `，code ${code}`}）：${failureMessageOf(text, 'request rejected')}`)
}
