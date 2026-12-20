/**
 * QQ 群意见投票的 DSH / qqbot / QQ 开放平台适配层。
 *
 * 这里只做“把可信入站身份取出来”和“把异步终局公告发回原群”两件事：
 * - 不修改 @tencent-connect/dsh-qqbot 或 profile 里的任何文件；
 * - 当前 dsh-qqbot 0.5.x 没有公开的中间件 / DSH im 入站口，所以没有绕过模型
 *   的快速拦截路径。短命令由模型原样转交 group_poll 工具，再由插件确定性校验。
 * - 发送只复用 dsh-mc-server-ops 已有的 QqApi 外部 HTTP 接口，不碰 qqbot 私有发送器。
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { QqApi } from './qq-bridge.mjs'
import { stableCreateKey, stripLeadingQqMentions } from './group-poll.mjs'

export function defaultQqbotPrefsPath() {
  return join(homedir(), '.dsh-qqbot', 'model-prefs.json')
}

const QQ_ENVELOPE_CONTROL_MARKERS = [
  '[Chat history begins]', '[Chat history ends]',
  '[Quoted message begins]', '[Quoted message ends]', '[Current message]',
]

function countOccurrences(text, needle) {
  let count = 0
  let from = 0
  while (true) {
    const at = text.indexOf(needle, from)
    if (at < 0) break
    count++
    from = at + needle.length
  }
  return count
}

function hasEnvelopeControlMarker(text) {
  return QQ_ENVELOPE_CONTROL_MARKERS.some((marker) => text.includes(marker))
}

/**
 * 从 qqbot 组装后的当前用户消息里解析发送者标识。
 * qqbot 的格式是 `[显示名 (senderId)] 内容 (@you)`，并且可能带有引用/历史段。
 * 历史段和引用段只允许出现在 qqbot 规定的前缀位置；用户正文里只要出现任何
 * qqbot 控制标记（特别是换行后的 `[Current message]` / `[Chat history ends]`）就
 * fail-closed，防止用正文伪造“另一个人发来的当前消息”。昵称里只允许唯一一个
 * ` (合法 id)] ` 发送者边界；出现多个候选也 fail-closed。
 */
export function extractQqEnvelopeFromText(raw) {
  let text = String(raw == null ? '' : raw).replace(/\r\n/g, '\n').replace(/^\uFEFF/, '')
  if (!text) return { ok: false, reason: 'missing-envelope' }

  const historyStart = '[Chat history begins]\n'
  const historyEnd = '[Chat history ends]\n[Current message]\n'
  if (text.startsWith('[Chat history begins]')) {
    if (!text.startsWith(historyStart) || countOccurrences(text, historyEnd) !== 1) return { ok: false, reason: 'ambiguous-envelope' }
    const idx = text.indexOf(historyEnd)
    const historyText = text.slice(historyStart.length, idx)
    if (hasEnvelopeControlMarker(historyText)) return { ok: false, reason: 'ambiguous-envelope' }
    text = text.slice(idx + historyEnd.length)
  } else if (text.includes('[Chat history begins]') || text.includes('[Chat history ends]')) {
    return { ok: false, reason: 'ambiguous-envelope' }
  }

  const quoteStart = '[Quoted message begins]\n'
  const quoteEnd = '[Quoted message ends]\n[Current message]\n'
  if (text.startsWith('[Quoted message begins]')) {
    if (!text.startsWith(quoteStart) || countOccurrences(text, quoteEnd) !== 1) return { ok: false, reason: 'ambiguous-envelope' }
    const idx = text.indexOf(quoteEnd)
    const quotedText = text.slice(quoteStart.length, idx)
    if (hasEnvelopeControlMarker(quotedText)) return { ok: false, reason: 'ambiguous-envelope' }
    text = text.slice(idx + quoteEnd.length)
  } else if (text.includes('[Quoted message begins]') || text.includes('[Quoted message ends]')) {
    return { ok: false, reason: 'ambiguous-envelope' }
  }

  // 到这里还出现控制标记，说明它来自当前用户正文/昵称（用户可控）→ 不解析身份。
  if (hasEnvelopeControlMarker(text)) return { ok: false, reason: 'ambiguous-envelope' }
  // qqbot 的 senderTag 紧贴当前消息开头；只忽略空格/Tab，不吞换行。
  text = text.replace(/^[ \t]+/, '')
  if (!text.startsWith('[')) return { ok: false, reason: 'missing-envelope' }
  // 不消费 `]` 后面的空格，保证相邻伪造边界（`(A)] (B)]`）也能同时被发现并 fail-closed。
  const matches = [...text.matchAll(/ \(([A-Za-z0-9:_-]{8,128})\)\](?= )/g)]
  if (matches.length !== 1) return { ok: false, reason: matches.length > 1 ? 'ambiguous-envelope' : 'missing-sender' }
  const m = matches[0]
  const displayName = text.slice(1, m.index)
  if (!displayName || displayName.length > 120 || /[\r\n]/.test(displayName) || hasEnvelopeControlMarker(displayName)) {
    return { ok: false, reason: 'bad-display-name' }
  }
  const senderOpenid = m[1]
  let content = text.slice(m.index + m[0].length + 1)
  content = content.replace(/ \(@you\)$/, '')
  content = stripLeadingQqMentions(content)
  return {
    ok: true,
    senderOpenid,
    displayName,
    content,
    messageBlock: text,
  }
}

function messageTextFromEvent(event) {
  const data = event && event.data ? event.data : null
  if (!data || typeof data !== 'object') return ''
  const blocks = Array.isArray(data.content)
    ? data.content
    : (data.message && Array.isArray(data.message.content) ? data.message.content : null)
  if (!blocks) return ''
  return blocks
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function sessionEvents(agent) {
  const session = agent && (agent.session || agent)
  if (!session) return []
  try {
    if (typeof session.snapshotEvents === 'function') return Array.from(session.snapshotEvents())
  } catch { /* fall through */ }
  try {
    if (Array.isArray(session.events)) return session.events.slice()
  } catch { /* ignore */ }
  return []
}

/** 只把真人入站 user/message 当成身份候选；goal/技能/文件通知等合成上下文不算。 */
function isRealUserMessageEvent(event) {
  if (!event || event.type !== 'user/message') return false
  if (event.surfaceOp && event.surfaceOp !== 'append') return false
  const source = event.data && event.data.source
  return !source || source.kind === 'user'
}

/**
 * 找“当前这一轮”的真人 user/message。优先按 turn/start 边界取本轮真人消息；
 * 同轮出现多条真人消息（例如队列合并了两位群友）时 fail-closed，不把工具调用归属给
 * 最后一条。没有 turn 标记的简化事件流只接受尾部唯一一条真人消息。
 */
export function extractLatestQqUserEnvelope(agent) {
  const events = sessionEvents(agent)
  let lastTurnStart = -1
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i] && events[i].type === 'turn/start') { lastTurnStart = i; break }
  }
  let candidates = []
  if (lastTurnStart >= 0) {
    let previousBoundary = -1
    for (let i = lastTurnStart - 1; i >= 0; i--) {
      const type = events[i] && events[i].type
      if (type === 'turn/end' || type === 'turn/start') { previousBoundary = i; break }
    }
    candidates = events.slice(previousBoundary + 1).filter(isRealUserMessageEvent)
    if (candidates.length > 1) return { ok: false, reason: 'ambiguous-current-message' }
    if (!candidates.length) return { ok: false, reason: 'no-current-user-message' }
  } else {
    let i = events.length - 1
    while (i >= 0 && events[i] && events[i].type === 'user/message') {
      if (isRealUserMessageEvent(events[i])) candidates.unshift(events[i])
      i--
    }
    if (candidates.length > 1) return { ok: false, reason: 'ambiguous-current-message' }
    if (!candidates.length) {
      for (i = events.length - 1; i >= 0; i--) {
        if (isRealUserMessageEvent(events[i])) { candidates = [events[i]]; break }
      }
    }
  }
  if (candidates.length !== 1) return { ok: false, reason: 'no-user-message' }
  const event = candidates[0]
  const text = messageTextFromEvent(event)
  if (!text) return { ok: false, reason: 'no-user-message' }
  const envelope = extractQqEnvelopeFromText(text)
  if (!envelope.ok) return { ok: false, reason: envelope.reason }
  return { ok: true, ...envelope, userEventSeq: Number.isFinite(event.seq) ? event.seq : null }
}

/**
 * qqbot 0.5.x 的只读会话映射：~/.dsh-qqbot/model-prefs.json 的 sessionIds 里
 * `qqbot:<appId>:group:<groupOpenid>` → DSH sessionId。只读取，不修改、不落盘。
 * 映射升级/缺失/损坏/同会话映射多个群时 fail-closed。
 */
export function readQqbotGroupSessionMap(filePath = defaultQqbotPrefsPath()) {
  let doc
  try {
    doc = JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    return { ok: false, reason: 'prefs-unavailable', map: {} }
  }
  if (!doc || typeof doc !== 'object' || !doc.sessionIds || typeof doc.sessionIds !== 'object') {
    return { ok: false, reason: 'prefs-invalid', map: {} }
  }
  const map = {}
  const ambiguous = new Set()
  for (const [key, sessionId] of Object.entries(doc.sessionIds)) {
    if (typeof sessionId !== 'string' || !sessionId) continue
    const m = /^qqbot:[^:]+:group:(.+)$/.exec(key)
    if (!m) continue
    const groupOpenid = m[1]
    if (!groupOpenid || /\s/.test(groupOpenid)) continue
    if (Object.prototype.hasOwnProperty.call(map, sessionId) && map[sessionId] !== groupOpenid) ambiguous.add(sessionId)
    else map[sessionId] = groupOpenid
  }
  for (const sessionId of ambiguous) delete map[sessionId]
  return { ok: true, map }
}

/**
 * qqbot 0.5.3 正常会话不写 model-prefs.json（它的 sessionId 是 sessionKey 的确定性哈希），
 * 由本插件 qqbot-hook 在入站时把 sessionId → groupOpenid 写到独立映射文件。
 * 只读取当前会话对应的单个小 JSON；文件缺失/损坏/scope 不符都 fail-closed。
 */
export function readHookSessionGroup(sessionId, sessionDir) {
  if (!sessionId || !sessionDir) return { ok: false, reason: 'hook-map-unavailable' }
  const safeId = String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_')
  const file = join(String(sessionDir), safeId + '.json')
  let doc
  try { doc = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) } catch { return { ok: false, reason: 'hook-map-unavailable' } }
  if (!doc || typeof doc !== 'object' || typeof doc.groupOpenid !== 'string' || !doc.groupOpenid
    || /\s/.test(doc.groupOpenid) || (doc.sessionId !== undefined && String(doc.sessionId) !== String(sessionId))) {
    return { ok: false, reason: 'hook-map-invalid' }
  }
  return { ok: true, groupOpenid: doc.groupOpenid }
}

/**
 * 解析当前工具调用对应的可信群成员身份。
 * 绝不读取模型填写的 actor/openid/channel；只读最新 user/message 中 qqbot 注入的
 * senderTag 与 qqbot 的 sessionId → groupOpenid 映射。
 */
export function resolveTrustedGroupPollPrincipal(options = {}) {
  const agent = options.agent
  const sessionId = String(agent && agent.id ? agent.id : agent && agent.session && agent.session.header ? agent.session.header.id || '' : '')
  if (!agent || !sessionId) return { ok: false, reason: 'no-session', error: '群投票只能在 QQ 群会话里使用，无法确认当前会话身份。' }
  const envelope = extractLatestQqUserEnvelope(agent)
  if (!envelope.ok) return { ok: false, reason: envelope.reason, error: '无法从当前消息核验 QQ 群成员身份（私聊、转发消息或身份格式异常都不能参与群投票）。' }
  const prefs = readQqbotGroupSessionMap(options.prefsPath || defaultQqbotPrefsPath())
  const hook = options.sessionDir ? readHookSessionGroup(sessionId, options.sessionDir) : { ok: false, reason: 'hook-map-unavailable' }
  const fromPrefs = prefs.ok ? prefs.map[sessionId] : ''
  const fromHook = hook.ok ? hook.groupOpenid : ''
  if (fromPrefs && fromHook && fromPrefs !== fromHook) {
    return { ok: false, reason: 'ambiguous-session-map', error: '当前会话的 QQ 群映射来源互相矛盾；这次没有记录任何投票。' }
  }
  const groupOpenid = fromHook || fromPrefs
  if (!groupOpenid) {
    if (!prefs.ok && !hook.ok) {
      return {
        ok: false, reason: hook.reason === 'hook-map-invalid' ? hook.reason : prefs.reason,
        error: '暂时读不到 QQ 群的会话映射（当前 qqbot 的会话映射文件尚未生成或版本不兼容）；这次没有记录任何投票。',
      }
    }
    return { ok: false, reason: 'not-group-session', error: '当前会话没有可核验的 QQ 群身份映射（私聊、转发消息或本机会话不能参与群投票）。' }
  }
  const name = envelope.displayName
  const content = envelope.content
  const groupKey = String(groupOpenid)
  return {
    ok: true,
    principal: { groupOpenid: groupKey, openid: envelope.senderOpenid, name },
    message: {
      content,
      messageBlock: envelope.messageBlock,
      userEventSeq: envelope.userEventSeq,
    },
    createKey: stableCreateKey(groupKey, envelope.senderOpenid, content),
    requestKey: 'req:' + createHash('sha256')
      .update([groupKey, envelope.senderOpenid, sessionId, String(envelope.userEventSeq ?? ''), content].join('\0'))
      .digest('hex'),
  }
}

/** 发送失败信息脱敏：不把群 openid、URL 或 token 带入日志/工具文字。 */
export function redactQqTransportError(error, groupOpenid = '') {
  let s = String(error && error.message ? error.message : error == null ? '' : error)
  if (groupOpenid) s = s.split(String(groupOpenid)).join('[群]')
  s = s.replace(/\/v2\/groups\/[^/\s]+\//g, '/v2/groups/[群]/')
  s = s.replace(/https?:\/\/[^\s]+/g, '[链接]')
  s = s.replace(/QQBot\s+\S+/gi, 'QQBot [已隐藏]')
  s = s.replace(/\s+/g, ' ').trim()
  return s.slice(0, 180) || '发送失败'
}

/**
 * 创建异步终局公告发送器：沿用插件已有的 QqApi 主动消息接口，不依赖模型回复。
 * readCredentials 每次现读当前配置（修改 bridge.appId/appSecret 后立即生效）。
 */
export function createQqPollOutboxSender(options = {}) {
  const readCredentials = typeof options.readCredentials === 'function' ? options.readCredentials : () => ({})
  const QqApiImpl = options.QqApiImpl || QqApi
  let cached = null
  async function send(message) {
    const groupOpenid = String(message && message.groupOpenid ? message.groupOpenid : '')
    const content = String(message && message.content ? message.content : '')
    if (!groupOpenid || !content) return { ok: false, error: '无效的群公告目标或内容' }
    let creds
    try { creds = readCredentials() || {} } catch { creds = {} }
    const appId = String(creds.appId || '')
    const appSecret = String(creds.appSecret || '')
    if (!appId || !appSecret) return { ok: false, error: 'QQ 机器人凭据未配置，终局公告稍后重试' }
    try {
      const cacheKey = appId + '\0' + appSecret
      if (!cached || cached.key !== cacheKey) {
        cached = {
          key: cacheKey,
          api: new QqApiImpl({ appId, appSecret, fetchImpl: options.fetchImpl, apiBase: options.apiBase, tokenUrl: options.tokenUrl }),
        }
      }
      await cached.api.sendGroupMessage(groupOpenid, content, { msgSeq: 1 })
      return { ok: true }
    } catch (error) {
      return { ok: false, error: redactQqTransportError(error, groupOpenid) }
    }
  }
  return { send }
}
