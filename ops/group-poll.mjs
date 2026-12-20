/**
 * QQ 群意见投票 —— 规则、状态机、存储、时间与渲染。
 *
 * 这个模块只依赖 Node.js 内置模块，不引用 DSH、MC 模组、RCON、白名单或任何
 * “权限放行投票”。它产出的只是群意见汇总，不执行任何服务器动作。
 *
 * 设计约束：
 * - 群 openid / 发送者 openid / 昵称由上层可信适配器传入；本模块不接受它们出现在
 *   用户文本里，也不提供任何“查看谁投了什么”的接口（公开投票人例外，且只展示昵称）。
 * - 所有会改变状态的操作都在同一个串行队列里完成“校验 → 改副本 → 原子落盘 → 更新内存”。
 *   落盘失败时内存保持操作前的版本，不会把未持久化的票说成已记录。
 * - 自动到期按持久化的绝对 epoch 时间触发，不依赖后续消息；终局公告进入持久化 outbox，
 *   发送失败只影响公告送达，不会改票或重算。
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync,
  renameSync, unlinkSync, writeSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export const GROUP_POLL_SCHEMA_VERSION = 1
export const GROUP_POLL_FILE_NAME = 'group-polls.json'
export const TITLE_MAX_CHARS = 60
export const MIN_OPTIONS = 2
export const MAX_OPTIONS_HARD = 12
export const MAX_SELECTABLE_HARD = 12
export const DAY_MS = 24 * 60 * 60 * 1000

export const DEFAULT_GROUP_POLL_CONFIG = Object.freeze({
  enabled: true,
  allowMemberCreate: true,
  defaultDurationMinutes: 1440,
  minDurationSeconds: 30,
  maxDurationDays: 7,
  maxOptions: 12,
  optionMaxChars: 40,
  maxSelectable: 5,
  defaultAnonymous: true,
  maxActivePerGroup: 1,
  maxCreatePerMemberPerDay: 5,
  descriptionMaxChars: 200,
  historyMaxPerGroup: 100,
  historyRetentionDays: 90,
  confirmTimeoutSeconds: 300,
  // 默认给群服互通（默认最多 900/天）让出余量：2/分钟 + 100/天。两者合计的默认配置
  // 不超过官方约 20/分钟、1000/天；调高任一边时用户需要自行合并计算，两个子系统各自独立计数。
  maxSendPerMinute: 2,
  maxSendPerDay: 100,
})

export const GROUP_POLL_CONFIG_LIMITS = Object.freeze({
  defaultDurationMinutes: { min: 1, max: 30 * 24 * 60, unit: '分钟' },
  minDurationSeconds: { min: 5, max: 86400, unit: '秒' },
  maxDurationDays: { min: 1, max: 30, unit: '天' },
  maxOptions: { min: 2, max: MAX_OPTIONS_HARD, unit: '项' },
  optionMaxChars: { min: 10, max: 80, unit: '字' },
  maxSelectable: { min: 1, max: MAX_SELECTABLE_HARD, unit: '项' },
  maxActivePerGroup: { min: 1, max: 20, unit: '个' },
  maxCreatePerMemberPerDay: { min: 1, max: 1000, unit: '次' },
  descriptionMaxChars: { min: 20, max: 1000, unit: '字' },
  historyMaxPerGroup: { min: 10, max: 1000, unit: '个' },
  historyRetentionDays: { min: 1, max: 3650, unit: '天' },
  confirmTimeoutSeconds: { min: 30, max: 3600, unit: '秒' },
  maxSendPerMinute: { min: 1, max: 20, unit: '条' },
  maxSendPerDay: { min: 1, max: 1000, unit: '条' },
})

const HOST_TIME_ZONE = (() => {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' } catch { return 'UTC' }
})()

function clampInt(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

/** 把任意输入配置归一化成引擎实际使用的安全范围。 */
export function normalizeGroupPollConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const minDurationSeconds = clampInt(src.minDurationSeconds, DEFAULT_GROUP_POLL_CONFIG.minDurationSeconds,
    GROUP_POLL_CONFIG_LIMITS.minDurationSeconds.min, GROUP_POLL_CONFIG_LIMITS.minDurationSeconds.max)
  const maxDurationDays = clampInt(src.maxDurationDays, DEFAULT_GROUP_POLL_CONFIG.maxDurationDays,
    GROUP_POLL_CONFIG_LIMITS.maxDurationDays.min, GROUP_POLL_CONFIG_LIMITS.maxDurationDays.max)
  const maxMinutes = maxDurationDays * 24 * 60
  const minDefaultMinutes = Math.max(1, Math.ceil(minDurationSeconds / 60))
  const defaultDurationMinutes = clampInt(src.defaultDurationMinutes, DEFAULT_GROUP_POLL_CONFIG.defaultDurationMinutes,
    minDefaultMinutes, maxMinutes)
  const maxOptions = clampInt(src.maxOptions, DEFAULT_GROUP_POLL_CONFIG.maxOptions,
    GROUP_POLL_CONFIG_LIMITS.maxOptions.min, GROUP_POLL_CONFIG_LIMITS.maxOptions.max)
  return {
    enabled: src.enabled !== false,
    allowMemberCreate: src.allowMemberCreate !== false,
    defaultDurationMinutes,
    minDurationSeconds,
    maxDurationDays,
    maxOptions,
    optionMaxChars: clampInt(src.optionMaxChars, DEFAULT_GROUP_POLL_CONFIG.optionMaxChars,
      GROUP_POLL_CONFIG_LIMITS.optionMaxChars.min, GROUP_POLL_CONFIG_LIMITS.optionMaxChars.max),
    maxSelectable: clampInt(src.maxSelectable, DEFAULT_GROUP_POLL_CONFIG.maxSelectable,
      GROUP_POLL_CONFIG_LIMITS.maxSelectable.min, Math.min(maxOptions, MAX_SELECTABLE_HARD)),
    defaultAnonymous: src.defaultAnonymous !== false,
    maxActivePerGroup: clampInt(src.maxActivePerGroup, DEFAULT_GROUP_POLL_CONFIG.maxActivePerGroup,
      GROUP_POLL_CONFIG_LIMITS.maxActivePerGroup.min, GROUP_POLL_CONFIG_LIMITS.maxActivePerGroup.max),
    maxCreatePerMemberPerDay: clampInt(src.maxCreatePerMemberPerDay, DEFAULT_GROUP_POLL_CONFIG.maxCreatePerMemberPerDay,
      GROUP_POLL_CONFIG_LIMITS.maxCreatePerMemberPerDay.min, GROUP_POLL_CONFIG_LIMITS.maxCreatePerMemberPerDay.max),
    descriptionMaxChars: clampInt(src.descriptionMaxChars, DEFAULT_GROUP_POLL_CONFIG.descriptionMaxChars,
      GROUP_POLL_CONFIG_LIMITS.descriptionMaxChars.min, GROUP_POLL_CONFIG_LIMITS.descriptionMaxChars.max),
    historyMaxPerGroup: clampInt(src.historyMaxPerGroup, DEFAULT_GROUP_POLL_CONFIG.historyMaxPerGroup,
      GROUP_POLL_CONFIG_LIMITS.historyMaxPerGroup.min, GROUP_POLL_CONFIG_LIMITS.historyMaxPerGroup.max),
    historyRetentionDays: clampInt(src.historyRetentionDays, DEFAULT_GROUP_POLL_CONFIG.historyRetentionDays,
      GROUP_POLL_CONFIG_LIMITS.historyRetentionDays.min, GROUP_POLL_CONFIG_LIMITS.historyRetentionDays.max),
    confirmTimeoutSeconds: clampInt(src.confirmTimeoutSeconds, DEFAULT_GROUP_POLL_CONFIG.confirmTimeoutSeconds,
      GROUP_POLL_CONFIG_LIMITS.confirmTimeoutSeconds.min, GROUP_POLL_CONFIG_LIMITS.confirmTimeoutSeconds.max),
    maxSendPerMinute: clampInt(src.maxSendPerMinute, DEFAULT_GROUP_POLL_CONFIG.maxSendPerMinute,
      GROUP_POLL_CONFIG_LIMITS.maxSendPerMinute.min, GROUP_POLL_CONFIG_LIMITS.maxSendPerMinute.max),
    maxSendPerDay: clampInt(src.maxSendPerDay, DEFAULT_GROUP_POLL_CONFIG.maxSendPerDay,
      GROUP_POLL_CONFIG_LIMITS.maxSendPerDay.min, GROUP_POLL_CONFIG_LIMITS.maxSendPerDay.max),
  }
}

/** 设置页/HTTP 保存前的严格校验；返回 { ok, error?, config? }，不做静默钳制。 */
export function validateGroupPollConfigInput(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  for (const key of ['enabled', 'allowMemberCreate', 'defaultAnonymous']) {
    if (typeof src[key] !== 'boolean') {
      const label = { enabled: '启用群意见投票', allowMemberCreate: '允许普通成员发起', defaultAnonymous: '默认不公开投票人' }[key]
      return { ok: false, error: label + '必须是开关（true/false）' }
    }
  }
  const labels = {
    defaultDurationMinutes: '默认有效期', minDurationSeconds: '最短有效期', maxDurationDays: '最长有效期',
    maxOptions: '最多选项数', optionMaxChars: '选项最大字数', maxSelectable: '多选最多可选',
    maxActivePerGroup: '同群最多同时进行', maxCreatePerMemberPerDay: '每人每日最多发起',
    descriptionMaxChars: '说明最大字数', historyMaxPerGroup: '每群历史保留条数',
    historyRetentionDays: '历史保留天数', confirmTimeoutSeconds: '预览确认有效时间',
    maxSendPerMinute: '每分钟公告发送上限', maxSendPerDay: '每天公告发送上限',
  }
  for (const [key, limit] of Object.entries(GROUP_POLL_CONFIG_LIMITS)) {
    const value = src[key]
    if (!Number.isInteger(value) || value < limit.min || value > limit.max) {
      return { ok: false, error: labels[key] + '要不是 ' + limit.min + '–' + limit.max + ' 的整数' + limit.unit + '。' }
    }
  }
  if (src.maxSelectable > src.maxOptions) {
    return { ok: false, error: '多选最多可选不能超过最多选项数（当前 ' + src.maxOptions + ' 项）。' }
  }
  if (src.defaultDurationMinutes > src.maxDurationDays * 24 * 60) {
    return { ok: false, error: '默认有效期不能超过最长有效期（当前 ' + src.maxDurationDays + ' 天）。' }
  }
  if (src.defaultDurationMinutes * 60 < src.minDurationSeconds) {
    return { ok: false, error: '默认有效期不能短于最短有效期（当前 ' + src.minDurationSeconds + ' 秒）。' }
  }
  return { ok: true, config: Object.assign({}, DEFAULT_GROUP_POLL_CONFIG, src) }
}

// ───────────────────────────── 文本清洗与长度 ─────────────────────────────

function codePoints(s) { return Array.from(String(s == null ? '' : s)) }
export function charCount(s) { return codePoints(s).length }
function clipCodePoints(s, max) { return codePoints(s).slice(0, max).join('') }

/**
 * 规范化用户输入的可见文本：NFC、去危险控制字符/双向覆盖、折叠换行与布局空白、
 * 中性化 @全体成员 与 URL、保留正常中文、emoji、标点和 ZWJ 组合。
 */
export function cleanUserText(raw) {
  let s = String(raw == null ? '' : raw).normalize('NFC')
  // bidi 覆盖和零宽控制字符会伪造展示顺序；保留 U+200D（许多 emoji 组合需要它）。
  s = s.replace(/[\u200B\u200C\u2060\uFEFF\u202A-\u202E\u2066-\u2069]/g, '')
  s = s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029]/g, ' ')
  s = s.replace(/\s+/g, ' ').trim()
  s = s.replace(/https?:\/\/[^\s]+/gi, '[链接已省略]')
  s = s.replace(/@(全体成员|所有人|everyone|here)/gi, '＠$1')
  return s
}

export function sanitizeNickname(raw) {
  const text = clipCodePoints(cleanUserText(raw), 32)
  return text || '群友'
}

/** 行内 Markdown 转义：不删正常字符，只让用户内容无法变成标题/代码块/链接/表格。 */
export function escapeMarkdownInline(raw) {
  return String(raw == null ? '' : raw)
    .replace(/\\/g, '\\\\')
    .replace(/([`*_~\[\]<>|])/g, '\\$1')
    .replace(/\r?\n/g, ' ')
}

function safeForDisplay(text, max) {
  return clipCodePoints(escapeMarkdownInline(cleanUserText(text)), max)
}

/** 群投票私有状态/日志路径（含损坏备份）以及会递归搜索到它的目录。 */
export function isGroupPollPrivatePath(target, serverDir) {
  const norm = (p) => String(p == null ? '' : p).replace(/\//g, '\\').toLowerCase()
  const raw = String(target == null ? '' : target).trim()
  if (!raw) return false
  const normalizedRaw = norm(raw)
  if (/group-polls\.json|group-poll\.log|qq-poll-sessions/i.test(normalizedRaw)) return true
  if (!serverDir) return false
  let full
  try { full = norm(resolve(String(serverDir), raw)).replace(/\\+$/, '') } catch { return false }
  if (!full) return false
  const privatePaths = [
    norm(join(String(serverDir), 'ops', 'data', 'group-polls.json')),
    norm(join(String(serverDir), 'ops', 'data', 'qq-poll-sessions')),
  ]
  return privatePaths.some((privatePath) => privatePath === full || privatePath.startsWith(full + '\\'))
}

/**
 * 命令工具（pwsh）里常见的群投票私有文件读取形态：直接文件名、group-p* 通配、
 * 或者把 ops 与 data 拆开仍引用目录且带读取/通配。只是纵深防御，不是沙箱。
 */
export function isGroupPollPrivateCommand(command) {
  const cmd = String(command == null ? '' : command).toLowerCase().replace(/\//g, '\\')
  if (!cmd) return false
  if (/group-polls?\.json|group-poll\.log|qq-poll-sessions|qq-keys\.txt/.test(cmd)) return true
  const reads = /\b(?:get-content|gc|cat|type|more|get-childitem|gci|dir|ls|tree|findstr|select-string|sls|grep|rg|import-csv|convertfrom-json)\b/.test(cmd)
  const hasOps = /(^|[^a-z0-9])ops([^a-z0-9]|$)/.test(cmd)
  const hasData = /(^|[^a-z0-9])data([^a-z0-9]|$)/.test(cmd)
  if (hasOps && hasData && (reads || /[*?]/.test(cmd))) return true
  return false
}

function escapeForPublicText(text) {
  // 已在存储时清洗；这里再转义一次，避免任何路径把未转义内容直接播种进 Markdown。
  return escapeMarkdownInline(cleanUserText(text))
}

function textField(raw, max, label) {
  const text = cleanUserText(raw)
  if (!text) return { ok: false, error: label + '不能为空（1–' + max + ' 个字符）。' }
  if (charCount(text) > max) {
    return { ok: false, error: label + '太长了，最多 ' + max + ' 个字符，现在是 ' + charCount(text) + ' 个。' }
  }
  return { ok: true, text }
}

// ───────────────────────────── 本地时区与时间解析 ─────────────────────────────

function zonedParts(epochMs, timeZone) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  })
  const parts = {}
  for (const p of formatter.formatToParts(new Date(epochMs))) {
    if (p.type !== 'literal') parts[p.type] = Number(p.value)
  }
  const weekday = new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay()
  return { year: parts.year, month: parts.month, day: parts.day, hour: parts.hour, minute: parts.minute, second: parts.second, weekday }
}

function makeZonedEpoch(year, month, day, hour, minute, second, timeZone) {
  if (![year, month, day, hour, minute, second].every(Number.isFinite)) return null
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) return null
  const targetUtc = Date.UTC(year, month - 1, day, hour, minute, second)
  let guess = targetUtc
  for (let i = 0; i < 4; i++) {
    const p = zonedParts(guess, timeZone)
    const actual = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
    const diff = targetUtc - actual
    if (diff === 0) break
    guess += diff
  }
  const p = zonedParts(guess, timeZone)
  if (p.year !== year || p.month !== month || p.day !== day || p.hour !== hour || p.minute !== minute || p.second !== second) {
    return null // 本地时间不存在或被夏令时折叠，交给上层追问
  }
  return guess
}

function addLocalDays(parts, days) {
  const d = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days))
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() }
}

export function localDayKey(epochMs, timeZone = HOST_TIME_ZONE) {
  const p = zonedParts(epochMs, timeZone)
  return String(p.year).padStart(4, '0') + '-' + String(p.month).padStart(2, '0') + '-' + String(p.day).padStart(2, '0')
}

function nextLocalMidnight(epochMs, timeZone) {
  const p = zonedParts(epochMs, timeZone)
  const tomorrow = addLocalDays(p, 1)
  return makeZonedEpoch(tomorrow.year, tomorrow.month, tomorrow.day, 0, 0, 0, timeZone)
}

export function formatAbsoluteTime(epochMs, timeZone = HOST_TIME_ZONE) {
  const p = zonedParts(epochMs, timeZone)
  const pad = (n) => String(n).padStart(2, '0')
  const minutePrecision = String(p.year).padStart(4, '0') + '-' + pad(p.month) + '-' + pad(p.day) + ' ' + pad(p.hour) + ':' + pad(p.minute)
  return p.second ? minutePrecision + ':' + pad(p.second) : minutePrecision
}

export function formatRemaining(ms) {
  if (!(ms > 0)) return '已到截止时间'
  if (ms < 60 * 1000) return '还有 ' + Math.max(1, Math.ceil(ms / 1000)) + ' 秒'
  if (ms < 60 * 60 * 1000) return '还有 ' + Math.ceil(ms / 60000) + ' 分钟'
  if (ms < DAY_MS) {
    const totalMinutes = Math.max(1, Math.floor(ms / 60000))
    const h = Math.floor(totalMinutes / 60)
    const m = totalMinutes % 60
    return '还有 ' + h + ' 小时' + (m ? ' ' + m + ' 分钟' : '')
  }
  const days = Math.floor(ms / DAY_MS)
  const hours = Math.floor((ms - days * DAY_MS) / (60 * 60 * 1000))
  return '还有 ' + days + ' 天' + (hours ? ' ' + hours + ' 小时' : '')
}

function toHalfDigits(s) {
  return String(s).replace(/[０-９]/g, (c) => String(c.charCodeAt(0) - 0xFF10))
}

function deadlineWindowError(epochMs, nowMs, cfg) {
  if (!Number.isFinite(epochMs)) return { ok: false, code: 'bad_deadline', error: '这个截止时间看不懂，请换一个明确的时间。' }
  if (epochMs <= nowMs) return { ok: false, code: 'deadline_past', error: '截止时间已经过去了，请换一个更晚的时间。' }
  const minMs = cfg.minDurationSeconds * 1000
  if (epochMs - nowMs < minMs) {
    return { ok: false, code: 'deadline_too_soon', error: '截止时间距现在不足 ' + cfg.minDurationSeconds + ' 秒；群投票有效期至少 ' + cfg.minDurationSeconds + ' 秒，请往后挪一点。' }
  }
  const maxMs = cfg.maxDurationDays * DAY_MS
  if (epochMs - nowMs > maxMs) {
    return { ok: false, code: 'deadline_too_far', error: '截止时间超过全局上限（最多 ' + cfg.maxDurationDays + ' 天），请缩短一些。' }
  }
  return { ok: true }
}

function parseClockText(raw, impliedPeriod = '') {
  let text = String(raw == null ? '' : raw).trim()
  if (!text) return { ok: false, error: '没有写几点，请补上具体时间（例如 18:00 或 18 点）。' }
  let period = ''
  const pm = /^(凌晨|早上|早晨|上午|中午|下午|傍晚|晚上|夜里|夜间)\s*/.exec(text)
  if (pm) { period = pm[1]; text = text.slice(pm[0].length) }
  let hour
  let minute = 0
  let m = /^(\d{1,2}):(\d{2})$/.exec(text)
  if (m) {
    hour = Number(m[1]); minute = Number(m[2])
  } else {
    m = /^(\d{1,2})\s*(?:点|时)\s*(?:(半)|(\d{1,2})\s*分?)?$/.exec(text)
    if (!m) return { ok: false, error: '没看懂几点，请写成 18:00 或 18 点。' }
    hour = Number(m[1])
    if (m[2]) minute = 30
    else if (m[3] !== undefined) minute = Number(m[3])
  }
  if (hour > 23 || minute > 59) return { ok: false, error: '时间超出范围了，小时是 0–23，分钟是 0–59。' }
  const p = period || impliedPeriod || ''
  if (p) {
    if (p === '凌晨') {
      if (hour === 12) hour = 0
      if (hour > 6) return { ok: false, error: '“凌晨”只能配 0–6 点，请写清楚上午还是下午。' }
    } else if (p === '早上' || p === '早晨' || p === '上午') {
      if (hour > 12) return { ok: false, error: '“' + p + '”只能配 0–12 点，请写清楚上午还是下午。' }
    } else if (p === '中午') {
      if (hour === 12 || (hour >= 10 && hour <= 11)) { /* 不变 */ }
      else if (hour >= 1 && hour <= 2) hour += 12
      else return { ok: false, error: '“中午”只能配 11–14 点，请写清楚上午还是下午。' }
    } else if (p === '下午' || p === '傍晚') {
      if (hour >= 1 && hour < 12) hour += 12
      else if (hour > 23) return { ok: false, error: '时间超出范围了。' }
    } else if (p === '晚上' || p === '夜里' || p === '夜间') {
      if (hour === 12) return { ok: false, error: '“晚上 12 点”可能指午夜也可能指南北混淆，请写成 0 点或 23:59 这样的明确时间。' }
      if (hour >= 1 && hour < 12) hour += 12
    }
  }
  if (hour > 23) return { ok: false, error: '时间超出范围了，小时是 0–23。' }
  return { ok: true, hour, minute }
}

function parseDurationParts(raw, { requireSuffix = false } = {}) {
  let s = toHalfDigits(String(raw == null ? '' : raw).trim()).replace(/：/g, ':').replace(/\s+/g, ' ')
  s = s.replace(/^再\s*/, '')
  if (requireSuffix) {
    const after = /^(.+?)(?:以后|之后|后)$/.exec(s)
    if (!after) return { ok: false, error: '请写成具体时长，例如「30 分钟后」「2 小时后」。' }
    s = after[1].trim()
  } else s = s.replace(/(?:以后|之后|后)$/g, '').trim()
  const m = /^(半|一|两|\d+(?:\.\d+)?)\s*(个)?\s*(秒钟|秒|分钟|分|小时|钟头|天|日)$/.exec(s)
  if (!m) return { ok: false, error: '这个时长没看懂，请写成「30 分钟」「2 小时」或「1 天」。' }
  const n = m[1] === '半' ? 0.5 : m[1] === '一' ? 1 : m[1] === '两' ? 2 : Number(m[1])
  const unit = m[3]
  const ms = unit === '秒' || unit === '秒钟' ? 1000
    : unit === '分钟' || unit === '分' ? 60 * 1000
      : unit === '小时' || unit === '钟头' ? 60 * 60 * 1000 : DAY_MS
  if (!Number.isFinite(n) || n <= 0) return { ok: false, error: '时长必须大于 0。' }
  return { ok: true, ms: Math.round(n * ms) }
}

/** 供延期解析使用：只接受明确的时长（不加“后”也可）。 */
export function parseDurationMs(raw) {
  return parseDurationParts(raw, { requireSuffix: false })
}

/**
 * 解析截止时间。返回绝对 epoch 与是否包含需要用户确认的推断（缺年份、星期推算等）。
 * 所有不带偏移的墙钟时间按 timeZone（默认主机本地时区）解释。
 */
export function parseDeadline(input, options = {}) {
  const nowMs = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now()
  const cfg = normalizeGroupPollConfig(options.config || {})
  const timeZone = options.timeZone || HOST_TIME_ZONE
  let s = String(input == null ? '' : input).trim()
  if (!s) return { ok: false, code: 'bad_deadline', error: '请提供截止时间，例如「30 分钟后」「明晚 18:00」或「2026-12-21 18:00」。' }
  s = toHalfDigits(s).replace(/：/g, ':').replace(/\s+/g, ' ')
  s = s.replace(/^截止(?:时间)?\s*[:：]?\s*/, '').trim()
  if (!s) return { ok: false, code: 'bad_deadline', error: '“截止”后面没有写时间，请补上。' }

  const finish = (epochMs, inferred, notes) => {
    const win = deadlineWindowError(epochMs, nowMs, cfg)
    if (!win.ok) return win
    return { ok: true, epochMs, inferred: !!inferred, notes: notes || [], timeZone }
  }

  // 1) 带时区偏移的 ISO 时间：绝对时刻，不需要推断
  let m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:?\d{2})$/i.exec(s)
  if (m) {
    const y = Number(m[1]); const mo = Number(m[2]); const d = Number(m[3])
    const hh = Number(m[4]); const mi = Number(m[5]); const ss = Number(m[6] || 0)
    const calendar = new Date(Date.UTC(y, mo - 1, d))
    if (calendar.getUTCFullYear() !== y || calendar.getUTCMonth() !== mo - 1 || calendar.getUTCDate() !== d
      || hh > 23 || mi > 59 || ss > 59) {
      return { ok: false, code: 'bad_deadline', error: '这个日期时间不存在，请检查月日和时间。' }
    }
    const rawOffset = m[8].toUpperCase()
    const offset = rawOffset === 'Z' ? 'Z'
      : rawOffset.includes(':') ? rawOffset : rawOffset.slice(0, 3) + ':' + rawOffset.slice(3, 5)
    const iso = m[1] + '-' + m[2] + '-' + m[3] + 'T' + m[4] + ':' + m[5] + (m[6] ? ':' + m[6] : ':00') + '.' + String(m[7] || '0').padEnd(3, '0') + offset
    const epoch = Date.parse(iso)
    if (!Number.isFinite(epoch)) return { ok: false, code: 'bad_deadline', error: '这个日期时间不存在，请检查月日和时间。' }
    return finish(epoch, false, [])
  }

  // 2) 本地 ISO 墙钟时间（明确年月日时分，无推断）
  m = /^(\d{4})-(\d{1,2})-(\d{1,2})[T ](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(s)
  if (m) {
    const epoch = makeZonedEpoch(Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] || 0), timeZone)
    if (epoch === null) return { ok: false, code: 'bad_deadline', error: '这个本地日期时间不存在（可能是夏令时跳过的时间），请换一个时间。' }
    return finish(epoch, false, [])
  }

  // 3) 单纯的日期写法缺时间：追问，不默认 0 点
  if (/^\d{4}[-/年]\d{1,2}[-/月]\d{1,2}[日号]?$/.test(s)) {
    return { ok: false, code: 'ambiguous_time', error: '只有日期没有几点，请补上具体时间，例如「2026-12-21 18:00」。' }
  }

  // 4) 相对时长
  if (/(?:后)$/.test(s) && /(?:秒|分钟|小时|钟头|天|日|半)/.test(s)) {
    const dur = parseDurationParts(s, { requireSuffix: true })
    if (!dur.ok) return { ok: false, code: 'ambiguous_time', error: dur.error }
    return finish(nowMs + dur.ms, false, [])
  }
  if (/周末|晚点|过会儿|过一会|改天|回头|尽快|下班前|到时候|今晚之前|明天之前/.test(s)) {
    return { ok: false, code: 'ambiguous_time', error: '截止时间不够明确，请给出具体钟点，例如「明晚 18:00」或「30 分钟后」。' }
  }

  const localNow = zonedParts(nowMs, timeZone)

  // 5) 年月日 + 钟点
  m = /^(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?\s*(.+)$/.exec(s)
  if (m) {
    const clock = parseClockText(m[4])
    if (!clock.ok) return { ok: false, code: 'ambiguous_time', error: clock.error }
    const epoch = makeZonedEpoch(Number(m[1]), Number(m[2]), Number(m[3]), clock.hour, clock.minute, 0, timeZone)
    if (epoch === null) return { ok: false, code: 'bad_deadline', error: '这个日期时间不存在，请检查月日和时间。' }
    return finish(epoch, false, [])
  }

  // 6) 月日 + 钟点（没写年份 → 推断，必须预览）
  m = /^(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?\s*(.+)$/.exec(s)
  if (m) {
    const clock = parseClockText(m[3])
    if (!clock.ok) return { ok: false, code: 'ambiguous_time', error: clock.error }
    let year = localNow.year
    let epoch = makeZonedEpoch(year, Number(m[1]), Number(m[2]), clock.hour, clock.minute, 0, timeZone)
    if (epoch === null) return { ok: false, code: 'bad_deadline', error: '这个日期不存在，请检查月日（例如 2 月没有 30 日）。' }
    let rolled = false
    if (epoch <= nowMs) {
      year += 1
      epoch = makeZonedEpoch(year, Number(m[1]), Number(m[2]), clock.hour, clock.minute, 0, timeZone)
      rolled = true
    }
    return finish(epoch, true, ['没写年份，按最近一个还没到的 ' + m[1] + ' 月 ' + m[2] + ' 日理解（' + year + ' 年' + (rolled ? '，今年这个时间已经过了' : '') + '）'])
  }

  // 7) 星期几 + 钟点（按周推算 → 必须预览）
  m = /^(下|本|这)?\s*(?:个)?\s*(?:周|星期|礼拜)\s*([一二三四五六日天])\s*(.*)$/.exec(s)
  if (m) {
    const clock = parseClockText(m[3])
    if (!clock.ok) return { ok: false, code: 'ambiguous_time', error: '只说了周几，还没说几点。' + clock.error }
    const map = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 0, 天: 0 }
    const target = map[m[2]]
    const curMon = (localNow.weekday + 6) % 7
    const targetMon = (target + 6) % 7
    let delta
    const scope = m[1] === '下' ? '下周' : (m[1] === '本' || m[1] === '这') ? '本周' : ''
    if (scope === '下周') delta = 7 - curMon + targetMon
    else if (scope === '本周') {
      delta = targetMon - curMon
      if (delta < 0) return { ok: false, code: 'deadline_past', error: '本周的周' + m[2] + '已经过了，请换一个时间或写具体日期。' }
    } else {
      delta = (targetMon - curMon + 7) % 7
      if (delta === 0) {
        const today = makeZonedEpoch(localNow.year, localNow.month, localNow.day, clock.hour, clock.minute, 0, timeZone)
        if (today === null || today <= nowMs) delta = 7
      }
    }
    const date = addLocalDays(localNow, delta)
    const epoch = makeZonedEpoch(date.year, date.month, date.day, clock.hour, clock.minute, 0, timeZone)
    if (epoch === null) return { ok: false, code: 'bad_deadline', error: '这个日期时间不存在，请换一个时间。' }
    if (epoch <= nowMs) return { ok: false, code: 'deadline_past', error: '这个时间已经过去了，请换一个更晚的时间。' }
    return finish(epoch, true, ['没写具体日期，按' + (scope || '最近一个还没到的') + '周' + m[2] + ' ' + formatAbsoluteTime(epoch, timeZone).slice(5) + '理解'])
  }

  // 8) 今天/明天/后天（+ 晚上等）+ 钟点
  m = /^(今天|今晚|今早|今晨|明天|明晚|明早|明晨|后天晚上|后天早上|后天)\s*(.*)$/.exec(s)
  if (m) {
    const word = m[1]
    let offset = 0
    let impliedPeriod = ''
    if (word === '明天') offset = 1
    else if (word === '明晚') { offset = 1; impliedPeriod = '晚上' }
    else if (word === '明早' || word === '明晨') { offset = 1; impliedPeriod = '早上' }
    else if (word === '今晚') impliedPeriod = '晚上'
    else if (word === '今早' || word === '今晨') impliedPeriod = '早上'
    else if (word === '后天') offset = 2
    else if (word === '后天晚上') { offset = 2; impliedPeriod = '晚上' }
    else if (word === '后天早上') { offset = 2; impliedPeriod = '早上' }
    const clock = parseClockText(m[2], impliedPeriod)
    if (!clock.ok) return { ok: false, code: 'ambiguous_time', error: clock.error }
    const date = addLocalDays(localNow, offset)
    const epoch = makeZonedEpoch(date.year, date.month, date.day, clock.hour, clock.minute, 0, timeZone)
    if (epoch === null) return { ok: false, code: 'bad_deadline', error: '这个日期时间不存在，请换一个时间。' }
    if (epoch <= nowMs) return { ok: false, code: 'deadline_past', error: '这个时间已经过去了，请换一个更晚的时间。' }
    return finish(epoch, false, [])
  }

  // 9) 仅时辰（今天）→ 推断，必须预览；已经过了不自动滚到明天
  const clockOnly = parseClockText(s)
  if (clockOnly.ok) {
    const epoch = makeZonedEpoch(localNow.year, localNow.month, localNow.day, clockOnly.hour, clockOnly.minute, 0, timeZone)
    if (epoch === null) return { ok: false, code: 'bad_deadline', error: '这个时间不存在，请换一个时间。' }
    if (epoch <= nowMs) return { ok: false, code: 'deadline_past', error: '这个时间今天已经过了；请说明明天几点或写具体日期，别让我猜。' }
    return finish(epoch, true, ['没写日期，按今天 ' + formatAbsoluteTime(epoch, timeZone).slice(11) + ' 理解'])
  }

  return { ok: false, code: 'ambiguous_time', error: '没看懂截止时间。可以写「30 分钟后」「2 小时后」「明晚 18:00」「明天中午 12 点」或「2026-12-21 18:00」。' }
}

// ───────────────────────────── 确定性短命令 ─────────────────────────────

function parseChineseSmallInt(raw) {
  if (/^\d+$/.test(raw)) return Number(raw)
  const digits = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
  if (raw === '十') return 10
  if (/^十[一二三四五六七八九]$/.test(raw)) return 10 + digits[raw[1]]
  if (/^[一二两三四五六七八九]?十[一二三四五六七八九]?$/.test(raw)) {
    const idx = raw.indexOf('十')
    const tens = idx === 0 ? 1 : digits[raw[0]]
    const ones = idx === raw.length - 1 ? 0 : digits[raw[idx + 1]]
    return tens * 10 + ones
  }
  return digits[raw] ?? NaN
}

function normalizeCommandBase(raw) {
  return toHalfDigits(String(raw == null ? '' : raw))
    .replace(/[\u200B\u200C\u2060\uFEFF]/g, '')
    .replace(/：/g, ':')
    .trim()
}

function stripTrailingPunctuation(s) { return s.replace(/[。.!！~～?？]+$/g, '').trim() }

/**
 * 去掉消息最前面的 QQ @ 标记/昵称前缀。群聊开启 requireMention 时，用户发
 * 「@小铜 确认发布」，qqbot 可能在正文里留下 `<@!appId>` / `<@openid>` 或
 * `@昵称`；只剥离最前面的 mention，不能借后续任意文字冒充确认短句。
 */
export function stripLeadingQqMentions(raw) {
  let text = String(raw == null ? '' : raw)
  for (let i = 0; i < 8; i++) {
    const m = /^\s*(?:<@!?[A-Za-z0-9:_-]{1,128}>|@[^\s@]{1,64})\s*/.exec(text)
    if (!m) break
    text = text.slice(m[0].length)
  }
  return text.trim()
}

/** 本人明确确认预览时才可发布的短句；供命令解析与 confirm 动作的服务端校验共用。 */
export function isConfirmMessage(raw) {
  const text = stripTrailingPunctuation(normalizeCommandBase(stripLeadingQqMentions(raw)).replace(/\s+/g, ' ').trim())
  return /^(?:确认|确认发布|确认创建|确认发布吧|确认发起|就这样发|发布吧|确定)$/.test(text)
}

/** 解析 "1、3" / "1 3" / 全角逗号 等选择编号；不合法时返回中文错误。 */
export function parseChoiceList(raw) {
  let s = toHalfDigits(String(raw == null ? '' : raw)).trim()
  s = s.replace(/[，、,／/；;]/g, ' ').replace(/[和及]/g, ' ').replace(/\s+/g, ' ').trim()
  if (!s) return { ok: false, error: '没有写选项编号。' }
  const parts = s.split(' ')
  if (parts.some((p) => !/^\d+$/.test(p))) {
    return { ok: false, error: '选项编号只能是正整数，用顿号或空格分开，例如 1、3 或 1 3。' }
  }
  return { ok: true, choices: parts.map(Number) }
}

function parseCreateCommandBody(rest) {
  const segments = String(rest).split(/[｜|]/).map((x) => x.trim())
  if (segments.some((x) => !x)) {
    return { matched: true, action: 'create', parseError: '发起投票的标题和选项之间不能有空段。格式：发起投票：标题｜选项1｜选项2｜…' }
  }
  let settingsIndex = -1
  for (let i = 1; i < segments.length; i++) {
    if (/^设置\s*:/.test(segments[i])) {
      if (settingsIndex !== -1) return { matched: true, action: 'create', parseError: '「设置：」只能出现一次。' }
      settingsIndex = i
    }
  }
  const fields = settingsIndex === -1 ? segments : segments.slice(0, settingsIndex)
  if (fields.length < 3) {
    return { matched: true, action: 'create', parseError: '发起投票至少需要标题和 2 个选项。格式：发起投票：标题｜选项1｜选项2｜…' }
  }
  const params = { title: fields[0], options: fields.slice(1) }
  if (settingsIndex !== -1) {
    const settingsText = segments[settingsIndex].replace(/^设置\s*:\s*/, '').trim()
    if (!settingsText) return { matched: true, action: 'create', parseError: '「设置：」后面没有内容。' }
    const clauses = settingsText.split(/[；;\n]+/).map((x) => x.trim()).filter(Boolean)
    const seen = {}
    const setOnce = (key, value, label) => {
      if (seen[key] && seen[key].value !== value) {
        return offerConflict(label)
      }
      seen[key] = { value, label }
      return null
    }
    const offerConflict = (label) => '设置里「' + label + '」写了互相冲突的值，请只保留一种。'
    for (const clause of clauses) {
      let c = clause.replace(/\s+/g, '')
      let m
      if (/^(?:每人)?单选$/.test(c) || /^每人(?:最多)?只能?选1项$/.test(c)) {
        const conflict = setOnce('maxSelectable', 1, '人数规则'); if (conflict) return { matched: true, action: 'create', parseError: conflict }
        params.maxSelectable = 1
      } else if (/^(?:多选|每人多选)$/.test(c)) {
        if (seen.maxSelectable && seen.maxSelectable.value !== 'multiDefault') {
          return { matched: true, action: 'create', parseError: '设置里「人数规则」写了互相冲突的值，请只保留一种。' }
        }
        seen.maxSelectable = { value: 'multiDefault', label: '人数规则' }
        params.multiDefault = true
        delete params.maxSelectable
      } else if ((m = /^(?:每人)?最多选(?:(\d+)|([一二两三四五六七八九十]+))项$/.exec(c))) {
        const n = m[1] ? Number(m[1]) : parseChineseSmallInt(m[2])
        const conflict = setOnce('maxSelectable', n, '人数规则'); if (conflict) return { matched: true, action: 'create', parseError: conflict }
        params.maxSelectable = n
        delete params.multiDefault
      } else if (/^(?:匿名|匿名投票|不公开投票人|不公开选票)$/.test(c)) {
        const conflict = setOnce('anonymous', true, '公开投票人'); if (conflict) return { matched: true, action: 'create', parseError: conflict }
        params.anonymous = true
      } else if (/^(?:公开投票人|公开选票|实名投票)$/.test(c)) {
        const conflict = setOnce('anonymous', false, '公开投票人'); if (conflict) return { matched: true, action: 'create', parseError: conflict }
        params.anonymous = false
      } else if ((m = /^至少(\d+)人(?:参与)?$/.exec(c))) {
        const n = Number(m[1])
        const conflict = setOnce('minVoters', n, '参与门槛'); if (conflict) return { matched: true, action: 'create', parseError: conflict }
        params.minVoters = n
      } else if (/^(?:不限参与门槛|不设(?:参与)?门槛|不设最低人数|无参与门槛|不设门槛)$/.test(c)) {
        const conflict = setOnce('minVoters', 0, '参与门槛'); if (conflict) return { matched: true, action: 'create', parseError: conflict }
        params.minVoters = 0
      } else if ((m = /^截止(?:时间)?:?(.+)$/.exec(clause.trim()))) {
        const conflict = setOnce('deadlineText', m[1].trim(), '截止时间'); if (conflict) return { matched: true, action: 'create', parseError: conflict }
        params.deadlineText = m[1].trim()
      } else if ((m = /^说明:(.*)$/.exec(clause.trim()))) {
        if (seen.description) return { matched: true, action: 'create', parseError: '设置里「说明」只能写一次。' }
        seen.description = true
        params.description = m[1].trim()
      } else {
        return {
          matched: true, action: 'create',
          parseError: '设置里不认识「' + safeForDisplay(clause, 30) + '」。可写：每人最多选 N 项、单选、公开/不公开投票人、至少 N 人参与、不设门槛、截止…、说明：…（用分号隔开）。',
        }
      }
    }
  }
  return { matched: true, action: 'create', params }
}

/**
 * 确定性的短命令解析。只匹配整句命令；普通聊天（例如“投 2 个钻石”）返回 matched:false。
 * 返回 matched:true 且带 parseError 表示“明显在发命令但写法不完整”，由上层给出解释。
 */
export function parseDeterministicCommand(raw) {
  const original = normalizeCommandBase(raw)
  if (!original) return { matched: false }
  let text = original.replace(/\s+/g, ' ').trim()

  // 发起投票：标题｜选项1｜选项2｜…（可选的「设置：…」段）
  let m = /^(?:发起|创建|开个?|来一个?)\s*(?:群投票|群意见投票|投票)\s*:\s*(.+)$/.exec(text)
  if (m && /[｜|]/.test(m[1])) return parseCreateCommandBody(m[1])

  if (isConfirmMessage(text)) {
    return { matched: true, action: 'confirm' }
  }

  // 撤票 / 撤回自己的票
  m = /^(?:撤票|撤回(?:我的)?(?:选票|票)?)(?:\s*#\s*(\d+))?$/.exec(stripTrailingPunctuation(text))
  if (m) return { matched: true, action: 'withdraw', pollId: m[1] || undefined }

  // 看结果
  m = /^(?:投票结果|看票|查看投票结果|群投票结果)(?:\s*#?\s*(\d+)\s*号?)?$/.exec(stripTrailingPunctuation(text))
  if (m) return { matched: true, action: 'result', pollId: m[1] || undefined }

  // 结束 / 取消
  m = /^(?:结束投票|提前结束投票)(?:\s*#?\s*(\d+)\s*号?)?$/.exec(stripTrailingPunctuation(text))
  if (m) return { matched: true, action: 'end', pollId: m[1] || undefined }
  m = /^(?:取消投票|作废投票)(?:\s*#?\s*(\d+)\s*号?)?$/.exec(stripTrailingPunctuation(text))
  if (m) return { matched: true, action: 'cancel', pollId: m[1] || undefined }

  // 延期 30 分钟 / 延期 #3 30 分钟 / 延期到 2026-12-21 18:00 / 延期 #3 到 明晚 18:00
  m = /^(?:延期|延长)(?:\s*#\s*(\d+))?\s*(?:(到)\s*(.+)|\s*(.+))$/.exec(stripTrailingPunctuation(text))
  if (m) {
    return {
      matched: true, action: 'extend', pollId: m[1] || undefined,
      extendMode: m[2] ? 'until' : 'by', extendText: (m[3] || m[4] || '').trim(),
    }
  }

  // 投票 / 改票：投 2、投 1、3、投 1 3、投 #3 2、改票 2、改票 #3 1、3
  m = /^(投给|投|选|改票|改投)(?:\s*#\s*(\d+))?\s*(.*)$/.exec(stripTrailingPunctuation(text))
  if (m) {
    let rest = m[3].trim()
    if (rest.startsWith(':')) rest = rest.slice(1).trim()
    if (!rest) return { matched: false }
    const compact = rest.replace(/\s+/g, '')
    const choiceLike = /^\d+(?:[、,，/和及]\d+)*$/.test(compact) || /^\d+(?:\s+\d+)+$/.test(rest)
    if (!choiceLike) return { matched: false }
    return {
      matched: true, action: 'vote', pollId: m[2] || undefined, choicesRaw: rest,
      changeRequested: m[1] === '改票' || m[1] === '改投',
    }
  }

  return { matched: false }
}

// ───────────────────────────── 展示渲染 ─────────────────────────────

function statusLabel(status) {
  return status === 'ended' ? '已结束' : status === 'cancelled' ? '已取消' : '进行中'
}

function pollRef(cfg, poll) { return cfg.maxActivePerGroup > 1 ? ' #' + poll.publicId : '' }

function optionRuleText(poll) {
  return poll.maxSelectable === 1 ? '单选' : '最多选 ' + poll.maxSelectable + ' 项'
}

function thresholdText(poll) {
  return poll.minVoters > 0 ? '至少 ' + poll.minVoters + ' 人参与' : '不设参与门槛'
}

function renderDeadlineLine(poll, nowMs, timeZone) {
  return '截止 ' + formatAbsoluteTime(poll.deadlineAt, timeZone) + '（' + timeZone + '，' + formatRemaining(poll.deadlineAt - nowMs) + '）'
}

function renderPollCard(poll, cfg, nowMs, timeZone) {
  const lines = ['【群投票 #' + poll.publicId + '】' + escapeForPublicText(poll.title)]
  if (poll.description) lines.push('说明：' + escapeForPublicText(poll.description))
  for (let i = 0; i < poll.options.length; i++) {
    lines.push((i + 1) + '. ' + escapeForPublicText(poll.options[i]))
  }
  lines.push('· ' + optionRuleText(poll) + ' · ' + (poll.anonymous ? '不公开投票人' : '公开投票人') + ' · ' + thresholdText(poll))
  lines.push('· ' + renderDeadlineLine(poll, nowMs, timeZone))
  const ref = pollRef(cfg, poll)
  lines.push('· 回复：投' + ref + ' 2｜改票' + ref + ' 2｜撤票' + ref + '｜投票结果' + ref)
  return lines.join('\n')
}

function renderPreview(draft, cfg, nowMs, timeZone) {
  const spec = draft.spec
  const lines = ['【群投票预览】', '标题：' + escapeForPublicText(spec.title)]
  if (spec.description) lines.push('说明：' + escapeForPublicText(spec.description))
  for (let i = 0; i < spec.options.length; i++) lines.push((i + 1) + '. ' + escapeForPublicText(spec.options[i]))
  lines.push('· ' + (spec.maxSelectable === 1 ? '单选' : '最多选 ' + spec.maxSelectable + ' 项')
    + ' · ' + (spec.anonymous ? '不公开投票人' : '公开投票人') + ' · ' + thresholdText(spec))
  lines.push('· 截止 ' + formatAbsoluteTime(spec.deadlineAt, timeZone) + '（' + timeZone + '，' + formatRemaining(spec.deadlineAt - nowMs) + '）')
  if (draft.defaultsApplied && draft.defaultsApplied.length) {
    lines.push('补充的默认值：' + draft.defaultsApplied.map((x) => escapeForPublicText(x)).join('；'))
  }
  if (draft.confirmReasons && draft.confirmReasons.length) {
    lines.push('需要确认的推断：' + draft.confirmReasons.map((x) => escapeForPublicText(x)).join('；'))
  }
  const mins = Math.max(1, Math.ceil((draft.expiresAt - nowMs) / 60000))
  lines.push('回复「确认发布」才会创建（预览 ' + mins + ' 分钟内有效）。确认前不会出现在投票列表里，也不会计票。')
  return lines.join('\n')
}

function percentText(count, voters) {
  if (!voters) return '0%'
  const value = Math.round((count / voters) * 1000) / 10
  return (Number.isInteger(value) ? String(value) : value.toFixed(1)) + '%'
}

function publicNames(names) {
  return names.map((x) => escapeForPublicText(sanitizeNickname(x))).join('、')
}

function pollStats(poll) {
  const voterEntries = Object.entries(poll.votes || {})
  const voters = voterEntries.length
  const stats = poll.options.map((text, idx) => {
    const optionNo = idx + 1
    const selected = voterEntries.filter(([, vote]) => Array.isArray(vote.choices) && vote.choices.includes(optionNo))
    const item = {
      index: optionNo,
      text,
      count: selected.length,
      percent: voters ? Math.round((selected.length / voters) * 1000) / 10 : 0,
      percentText: percentText(selected.length, voters),
    }
    if (!poll.anonymous) item.voters = selected.map(([, vote]) => sanitizeNickname(vote.name)).sort((a, b) => a.localeCompare(b, 'zh-CN'))
    return item
  })
  return { voters, stats }
}

function renderStatsLines(poll, stats, voters) {
  const lines = []
  const sorted = stats.slice().sort((a, b) => b.count - a.count || a.index - b.index)
  if (poll.maxSelectable === 1) {
    for (const item of sorted) {
      lines.push(item.index + '. ' + escapeForPublicText(item.text) + ' — ' + item.count + ' 票（占参与人数 ' + item.percentText + '）')
      if (!poll.anonymous) lines.push('   投票人：' + (item.voters && item.voters.length ? publicNames(item.voters) : '暂无'))
    }
    if (voters > 0) {
      const top = sorted[0] && sorted[0].count
      const tied = sorted.filter((x) => x.count === top && x.count > 0)
      if (tied.length > 1) {
        lines.push('并列最高：' + tied.map((x) => '「' + escapeForPublicText(x.text) + '」').join('、') + '（各 ' + top + ' 票，不按编号或资历破平）')
      }
    }
  } else {
    lines.push('排名（按票数，同票同名次；百分比 = 选择该项的人数 ÷ 参与人数）：')
    let lastCount = null
    let lastRank = 0
    for (let i = 0; i < sorted.length; i++) {
      const item = sorted[i]
      const rank = item.count === lastCount ? lastRank : i + 1
      lastCount = item.count
      lastRank = rank
      lines.push(rank + '. ' + escapeForPublicText(item.text) + ' — ' + item.count + ' 票（占参与人数 ' + item.percentText + '）')
      if (!poll.anonymous) lines.push('   投票人：' + (item.voters && item.voters.length ? publicNames(item.voters) : '暂无'))
    }
    lines.push('注：多选时每人可选多项，百分比都以参与人数为分母，合计可能超过 100%。')
  }
  return lines
}

function renderCancelledStatsLines(poll, stats) {
  const lines = []
  for (const item of stats) {
    lines.push(item.index + '. ' + escapeForPublicText(item.text) + ' — ' + item.count + ' 票（占参与人数 ' + item.percentText + '）')
    if (!poll.anonymous) lines.push('   投票人：' + (item.voters && item.voters.length ? publicNames(item.voters) : '暂无'))
  }
  return lines
}

function renderResult(poll, cfg, nowMs, timeZone, options = {}) {
  const header = '【群投票 #' + poll.publicId + ' · ' + statusLabel(poll.status) + '】'
  const lines = [header, '标题：' + escapeForPublicText(poll.title)]
  if (poll.description) lines.push('说明：' + escapeForPublicText(poll.description))
  const { voters, stats } = pollStats(poll)
  if (poll.status === 'cancelled') {
    lines.push('本次投票已取消并作废，不宣布任何选项获胜。以下只是取消时的记录，不代表投票结果：')
  } else if (poll.status === 'ended') {
    if (poll.endReason === 'deadline') {
      lines.push('已到截止时间，自动结算。本结果只是群意见汇总，不自动执行任何动作。')
    } else {
      lines.push('已提前结束。本结果只是群意见汇总，不自动执行任何动作。')
    }
  } else {
    lines.push('当前汇总（投票仍在进行，' + renderDeadlineLine(poll, nowMs, timeZone) + '）：')
  }
  lines.push('参与人数：' + voters + ' 人（有效选票数，不是选择总数）')
  if (poll.minVoters > 0 && poll.status !== 'cancelled') {
    if (voters < poll.minVoters) {
      lines.push('参与门槛：未达到参与门槛（当前 ' + voters + ' / 需要 ' + poll.minVoters + '）')
    } else {
      lines.push('参与门槛：已达到（当前 ' + voters + ' / 需要 ' + poll.minVoters + '）')
    }
  }
  lines.push(...(poll.status === 'cancelled' ? renderCancelledStatsLines(poll, stats) : renderStatsLines(poll, stats, voters)))
  if (poll.anonymous) lines.push('本投票不公开投票人，只展示汇总，不展示个人选票。')
  if (poll.status !== 'active') {
    lines.push('规则：' + optionRuleText(poll) + ' · ' + (poll.anonymous ? '不公开投票人' : '公开投票人') + ' · 截止 ' + formatAbsoluteTime(poll.deadlineAt, timeZone) + '（' + timeZone + '）')
  }
  return lines.join('\n')
}

function renderExtendText(poll, cfg, nowMs, timeZone) {
  return [
    '【群投票 #' + poll.publicId + ' · 已延期】',
    '标题：' + escapeForPublicText(poll.title),
    '截止时间改为 ' + formatAbsoluteTime(poll.deadlineAt, timeZone) + '（' + timeZone + '，' + formatRemaining(poll.deadlineAt - nowMs) + '）。',
    '规则和已经记录的票都不变，截止前可以继续投票、改票或撤票。',
  ].join('\n')
}

function renderCandidates(active, cfg, nowMs, timeZone) {
  const lines = [cfg.maxActivePerGroup > 1 || active.length > 1
    ? '现在有多个进行中的群投票，请带上投票编号（例如「投 #3 2」「投票结果 #3」）：'
    : '请带上投票编号，例如「投 #3 2」。当前有：']
  for (const p of active.slice(0, 12)) {
    lines.push('#' + p.publicId + ' ' + escapeForPublicText(p.title) + '（截止 ' + formatAbsoluteTime(p.deadlineAt, timeZone) + '，' + formatRemaining(p.deadlineAt - nowMs) + '）')
  }
  if (active.length > 12) lines.push('还有 ' + (active.length - 12) + ' 个未列出。')
  return lines.join('\n')
}

// ───────────────────────────── 原子存储与损坏隔离 ─────────────────────────────

class StorageError extends Error {
  constructor(message) { super(message); this.name = 'StorageError' }
}

function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch { /* ignore */ }
}

/** 临时文件 + fsync + 同目录 rename；Windows 短暂占用时重试，失败保留旧文件。 */
export function writeStateFile(filePath, doc) {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const tmp = filePath + '.' + process.pid + '.' + randomBytes(6).toString('hex') + '.tmp'
  const data = JSON.stringify(doc, null, 2) + '\n'
  let fd
  try {
    fd = openSync(tmp, 'wx', 0o600)
    const bytes = Buffer.from(data, 'utf8')
    let written = 0
    while (written < bytes.length) {
      const n = writeSync(fd, bytes, written, bytes.length - written)
      if (!(n > 0)) throw new Error('写入群投票临时文件未完成（short write）')
      written += n
    }
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    let lastError = null
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        renameSync(tmp, filePath)
        lastError = null
        break
      } catch (error) {
        lastError = error
        if (!['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'].includes(error && error.code) || attempt === 5) break
        sleepSync(15 * (attempt + 1))
      }
    }
    if (lastError) throw lastError
    try {
      const dfd = openSync(dir, 'r')
      try { fsyncSync(dfd) } finally { closeSync(dfd) }
    } catch { /* Windows 上目录 fsync 常不可用；文件本身已 fsync */ }
  } catch (error) {
    if (fd !== undefined) { try { closeSync(fd) } catch { } }
    try { unlinkSync(tmp) } catch { }
    throw error
  }
}

function isPlainObject(v) { return !!v && typeof v === 'object' && !Array.isArray(v) }

function validatePollRecord(p) {
  if (!isPlainObject(p)) return 'poll-not-object'
  if (!Number.isInteger(p.publicId) || p.publicId < 1) return 'poll-id'
  if (typeof p.title !== 'string' || !Array.isArray(p.options) || p.options.length < 2) return 'poll-content'
  if (!p.options.every((x) => typeof x === 'string')) return 'poll-options'
  if (!Number.isInteger(p.maxSelectable) || p.maxSelectable < 1 || p.maxSelectable > p.options.length) return 'poll-rule'
  if (typeof p.anonymous !== 'boolean') return 'poll-anonymous'
  if (!Number.isFinite(p.createdAt) || !Number.isFinite(p.deadlineAt)) return 'poll-time'
  if (!['active', 'ended', 'cancelled'].includes(p.status)) return 'poll-status'
  if (!isPlainObject(p.votes)) return 'poll-votes'
  for (const vote of Object.values(p.votes)) {
    if (!isPlainObject(vote) || !Array.isArray(vote.choices) || !vote.choices.length
      || !vote.choices.every((x) => Number.isInteger(x) && x >= 1 && x <= p.options.length)
      || new Set(vote.choices).size !== vote.choices.length || typeof vote.name !== 'string') return 'poll-vote-record'
  }
  if (!Number.isInteger(p.minVoters) || p.minVoters < 0) return 'poll-threshold'
  if (!isPlainObject(p.creator) || typeof p.creator.openid !== 'string') return 'poll-creator'
  if (typeof p.createKey !== 'string' || !p.createKey) return 'poll-create-key'
  if (p.finalAnnouncement !== undefined && p.finalAnnouncement !== null) {
    if (!isPlainObject(p.finalAnnouncement) || typeof p.finalAnnouncement.key !== 'string'
      || !['pending', 'sent'].includes(p.finalAnnouncement.status)) return 'poll-announcement'
  }
  return ''
}

function validateLoadedDoc(doc) {
  if (!isPlainObject(doc)) return { ok: false, reason: 'root-not-object' }
  if (doc.schemaVersion !== GROUP_POLL_SCHEMA_VERSION) return { ok: false, reason: 'unknown-schema-version' }
  if (!isPlainObject(doc.groups)) return { ok: false, reason: 'groups-not-object' }
  for (const [groupOpenid, group] of Object.entries(doc.groups)) {
    if (!groupOpenid || !isPlainObject(group)) return { ok: false, reason: 'group-not-object' }
    if (!Number.isInteger(group.nextNumber) || group.nextNumber < 1) return { ok: false, reason: 'group-next-number' }
    if (!Array.isArray(group.polls)) return { ok: false, reason: 'polls-not-array' }
    for (const key of ['drafts', 'outbox', 'createLog', 'sendLog']) {
      if (group[key] !== undefined && !Array.isArray(group[key])) return { ok: false, reason: 'group-' + key }
    }
    if (group.confirmations !== undefined && !isPlainObject(group.confirmations)) return { ok: false, reason: 'group-confirmations' }
    if (group.recentOperations !== undefined && !Array.isArray(group.recentOperations)) return { ok: false, reason: 'group-recent-operations' }
    const ids = new Set()
    for (const p of group.polls) {
      const bad = validatePollRecord(p)
      if (bad) return { ok: false, reason: bad }
      if (ids.has(p.publicId)) return { ok: false, reason: 'duplicate-poll-id' }
      ids.add(p.publicId)
    }
    for (const d of group.drafts || []) {
      if (!isPlainObject(d) || typeof d.draftId !== 'string' || typeof d.actorOpenid !== 'string'
        || typeof d.requestKey !== 'string' || !isPlainObject(d.spec) || !Array.isArray(d.spec.options)
        || d.spec.options.length < 2 || !d.spec.options.every((x) => typeof x === 'string')
        || typeof d.spec.title !== 'string' || !Number.isInteger(d.spec.maxSelectable) || d.spec.maxSelectable < 1
        || typeof d.spec.anonymous !== 'boolean' || !Number.isInteger(d.spec.minVoters) || d.spec.minVoters < 0
        || !Number.isFinite(d.spec.deadlineAt) || !Number.isFinite(d.createdAt) || !Number.isFinite(d.expiresAt)) {
        return { ok: false, reason: 'draft-record' }
      }
    }
    for (const e of group.outbox || []) {
      if (!isPlainObject(e) || typeof e.id !== 'string' || typeof e.key !== 'string'
        || !Number.isInteger(e.pollId) || typeof e.text !== 'string'
        || !Number.isFinite(e.createdAt) || !Number.isFinite(e.nextAttemptAt || 0)
        || !['pending', 'sending'].includes(e.status)) {
        return { ok: false, reason: 'outbox-record' }
      }
    }
    for (const entry of Object.values(group.confirmations || {})) {
      if (!isPlainObject(entry) || !Number.isInteger(entry.pollId) || !Number.isFinite(entry.at)) {
        return { ok: false, reason: 'group-confirmations' }
      }
    }
    if (!(group.sendLog || []).every((t) => Number.isFinite(t))) return { ok: false, reason: 'send-log' }
    if (!(group.createLog || []).every((e) => isPlainObject(e) && typeof e.openid === 'string' && Number.isFinite(e.at))) {
      return { ok: false, reason: 'create-log' }
    }
  }
  return { ok: true }
}

function normalizeLoadedDoc(doc) {
  for (const group of Object.values(doc.groups)) {
    group.drafts = Array.isArray(group.drafts) ? group.drafts : []
    group.outbox = Array.isArray(group.outbox) ? group.outbox : []
    group.createLog = Array.isArray(group.createLog) ? group.createLog : []
    group.sendLog = Array.isArray(group.sendLog) ? group.sendLog : []
    group.confirmations = isPlainObject(group.confirmations) ? group.confirmations : {}
    group.recentOperations = Array.isArray(group.recentOperations) ? group.recentOperations : []
    for (const p of group.polls) {
      p.revision = Number.isInteger(p.revision) ? p.revision : 0
      p.extensions = Array.isArray(p.extensions) ? p.extensions : []
      p.description = typeof p.description === 'string' ? p.description : ''
      p.extendedCount = Number.isInteger(p.extendedCount) ? p.extendedCount : 0
      p.finalAnnouncement = isPlainObject(p.finalAnnouncement) ? p.finalAnnouncement : null
      if (!Number.isInteger(p.publicId)) p.publicId = 0
    }
    const maxId = group.polls.reduce((n, p) => Math.max(n, p.publicId || 0), 0)
    group.nextNumber = Math.max(group.nextNumber, maxId + 1)
  }
  return doc
}

function emptyDoc() { return { schemaVersion: GROUP_POLL_SCHEMA_VERSION, groups: {} } }

function newGroupState() {
  return {
    nextNumber: 1,
    polls: [],
    drafts: [],
    outbox: [],
    createLog: [],
    sendLog: [],
    confirmations: {},
    recentOperations: [],
  }
}

function sanitizeSendFailure(error, groupOpenid) {
  let s = String(error && error.message ? error.message : error == null ? '' : error)
  if (groupOpenid) s = s.split(String(groupOpenid)).join('[群]')
  s = s.replace(/\/v2\/groups\/[^/\s]+\//g, '/v2/groups/[群]/').replace(/https?:\/\/[^\s]+/g, '[链接]')
  return s.replace(/\s+/g, ' ').trim().slice(0, 180) || '发送失败'
}

function sha256(text) { return createHash('sha256').update(String(text)).digest('hex') }

function failure(code, text, extra = {}) { return Object.assign({ ok: false, code, text }, extra) }

function validatePrincipal(principal) {
  if (!principal || typeof principal !== 'object') return null
  const groupOpenid = String(principal.groupOpenid || '').trim()
  const openid = String(principal.openid || '').trim()
  if (!groupOpenid || !openid || /\s/.test(groupOpenid) || /\s/.test(openid)) return null
  if (groupOpenid.length > 256 || openid.length > 256) return null
  return { groupOpenid, openid, name: sanitizeNickname(principal.name) }
}

function emptyPublicChoiceList(poll) {
  return poll.options.map((x, i) => (i + 1) + '. ' + escapeForPublicText(x)).join(' ')
}

function sameChoices(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

function choiceTexts(poll, choices) {
  return choices.map((n) => poll.options[n - 1]).join('、')
}

function cloneData(v) { return structuredClone(v) }

export class GroupPollService {
  constructor(deps = {}) {
    this.filePath = String(deps.filePath || '')
    this.now = typeof deps.now === 'function' ? deps.now : () => Date.now()
    this.timers = deps.timers || {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (handle) => clearTimeout(handle),
    }
    this.timeZone = deps.timeZone || HOST_TIME_ZONE
    this.getConfig = typeof deps.getConfig === 'function' ? deps.getConfig : () => deps.config || {}
    this.getOwners = typeof deps.getOwners === 'function' ? deps.getOwners : () => deps.owners || []
    this.sender = deps.sender || null
    this.logger = typeof deps.logger === 'function' ? deps.logger : () => { }
    this.persistOverride = typeof deps.persist === 'function' ? deps.persist : null
    this.randomUUID = typeof deps.randomUUID === 'function' ? deps.randomUUID : randomUUID
    this.doc = emptyDoc()
    this._chain = Promise.resolve()
    this._timer = null
    this._started = false
    this._disposed = true
    this._flushing = false
    this.loadBlocked = false
    this.loadReport = { ok: true, recovered: false, quarantined: null, reason: '' }
    this._load()
  }

  _load() {
    if (!this.filePath) return
    if (!existsSync(this.filePath)) return
    let raw
    try { raw = readFileSync(this.filePath, 'utf8').replace(/^\uFEFF/, '') }
    catch (error) {
      this.loadBlocked = true
      this.loadReport = { ok: false, recovered: false, quarantined: null, reason: 'read-failed' }
      return
    }
    let parsed = null
    let reason = ''
    try { parsed = JSON.parse(raw) } catch { reason = 'json-parse' }
    if (!reason) {
      const valid = validateLoadedDoc(parsed)
      if (!valid.ok) reason = valid.reason
    }
    if (!reason) {
      this.doc = normalizeLoadedDoc(parsed)
      return
    }
    const quarantine = this._quarantine(parsed, reason)
    this.loadReport = { ok: quarantine.ok, recovered: true, quarantined: quarantine.path || null, reason }
    if (!quarantine.ok) this.loadBlocked = true
  }

  _quarantine(_parsed, reason) {
    const stamp = new Date(this.now()).toISOString().replace(/[-:.TZ]/g, '').slice(0, 17)
    let backup = this.filePath + '.corrupt-' + stamp + '-' + String(reason).replace(/[^a-z0-9-]/gi, '').slice(0, 32) + '.bak'
    for (let i = 1; existsSync(backup) && i < 100; i++) backup = backup.replace(/(?:-\d+)?\.bak$/, '-' + i + '.bak')
    try {
      renameSync(this.filePath, backup)
      return { ok: true, path: backup }
    } catch {
      try {
        copyFileSync(this.filePath, backup)
        return { ok: true, path: backup }
      } catch { return { ok: false, path: null } }
    }
  }

  _saveDoc(next) {
    if (this.loadBlocked) throw new StorageError('群投票状态文件损坏且无法隔离，已停止写入以保留原文件')
    try {
      if (this.persistOverride) this.persistOverride(this.filePath, next)
      else writeStateFile(this.filePath, next)
    } catch (error) {
      if (error instanceof StorageError) throw error
      throw new StorageError(String(error && error.message ? error.message : error))
    }
    this.doc = next
  }

  _enqueue(task) {
    const run = this._chain.then(task, task)
    this._chain = run.then(() => undefined, () => undefined)
    return run
  }

  _public(task) {
    return this._enqueue(async () => {
      try {
        const result = await task()
        if (result && typeof result === 'object' && result.ok === false && typeof result.text !== 'string') {
          return Object.assign({}, result, { text: String(result.error || '这次操作没有生效，请稍后再试。') })
        }
        return result
      } finally {
        // 创建/延期/撤票/结束等修改后必须重建最近截止/出站定时器；查询也顺手校准一次。
        this._rescheduleLocked()
      }
    }).catch((error) => {
      if (error instanceof StorageError) {
        return failure('storage_error', '投票记录保存失败，这次操作没有生效，请稍后再试。')
      }
      throw error
    })
  }

  _cfg() { return normalizeGroupPollConfig(this.getConfig()) }

  _isOwner(openid) {
    try { return this.getOwners().map(String).includes(String(openid)) } catch { return false }
  }

  _ensureGroup(doc, groupOpenid) {
    if (!isPlainObject(doc.groups)) doc.groups = {}
    if (!isPlainObject(doc.groups[groupOpenid])) doc.groups[groupOpenid] = newGroupState()
    const group = doc.groups[groupOpenid]
    for (const key of ['drafts', 'outbox', 'createLog', 'sendLog', 'recentOperations']) {
      if (!Array.isArray(group[key])) group[key] = []
    }
    if (!isPlainObject(group.confirmations)) group.confirmations = {}
    if (!Array.isArray(group.polls)) group.polls = []
    if (!Number.isInteger(group.nextNumber) || group.nextNumber < 1) group.nextNumber = 1
    return group
  }

  _emptyGroupView() { return newGroupState() }

  _activePolls(group) { return group.polls.filter((p) => p.status === 'active') }

  _closedAt(poll) { return poll.endedAt ?? poll.updatedAt ?? poll.deadlineAt ?? 0 }

  _pruneGroup(group, nowMs, cfg) {
    const active = []
    const closed = []
    for (const poll of group.polls) {
      if (poll.status === 'active') active.push(poll)
      else closed.push(poll)
    }
    closed.sort((a, b) => this._closedAt(b) - this._closedAt(a) || b.publicId - a.publicId)
    const cutoff = nowMs - cfg.historyRetentionDays * DAY_MS
    group.polls = active.concat(closed.filter((p, i) => i < cfg.historyMaxPerGroup && this._closedAt(p) >= cutoff))

    group.drafts = (group.drafts || []).filter((d) => isPlainObject(d) && d.expiresAt > nowMs)
    group.drafts.sort((a, b) => b.createdAt - a.createdAt)
    if (group.drafts.length > 20) group.drafts.length = 20

    group.outbox = (group.outbox || []).filter((e) => isPlainObject(e) && e.createdAt >= cutoff)
    group.outbox.sort((a, b) => a.createdAt - b.createdAt || String(a.id).localeCompare(String(b.id)))
    if (group.outbox.length > 1000) group.outbox = group.outbox.slice(group.outbox.length - 1000)
    // 出站项和“已结束但终局公告待发”状态必须对账：队列被动裁剪或异常后不能静默变成永不发送。
    for (const poll of group.polls) {
      const fa = poll.finalAnnouncement
      if (poll.status !== 'ended' || !fa || fa.status !== 'pending' || group.outbox.some((e) => e.key === fa.key)) continue
      if (group.outbox.length >= 1000) continue
      group.outbox.push({
        id: 'out-' + this.randomUUID(), key: fa.key, pollId: poll.publicId, kind: 'final',
        text: renderResult(poll, cfg, nowMs, this.timeZone, { query: false }),
        createdAt: fa.queuedAt || nowMs, nextAttemptAt: fa.nextAttemptAt || nowMs,
        attempts: fa.attempts || 0, status: 'pending',
      })
    }
    group.outbox.sort((a, b) => a.createdAt - b.createdAt || String(a.id).localeCompare(String(b.id)))

    group.createLog = (group.createLog || [])
      .filter((e) => isPlainObject(e) && typeof e.openid === 'string' && e.at >= nowMs - 2 * DAY_MS)
      .slice(-5000)
    group.sendLog = (group.sendLog || []).filter((t) => Number.isFinite(t) && t >= nowMs - DAY_MS).slice(-2000)
    const confirmations = group.confirmations || {}
    const keys = Object.keys(confirmations).sort((a, b) => (confirmations[b].at || 0) - (confirmations[a].at || 0))
    for (const key of keys.slice(200)) delete confirmations[key]
    group.recentOperations = (group.recentOperations || [])
      .filter((op) => isPlainObject(op) && op.at >= nowMs - 10 * 60 * 1000).slice(-200)
  }

  _dayCreateCount(group, openid, nowMs) {
    const today = localDayKey(nowMs, this.timeZone)
    return (group.createLog || []).filter((e) => e.openid === openid && localDayKey(e.at, this.timeZone) === today).length
  }

  _checkCreateLimits(group, principal, cfg, nowMs) {
    const active = this._activePolls(group)
    if (active.length >= cfg.maxActivePerGroup) {
      return failure('active_limit', '这个群已经有 ' + active.length + ' 个进行中的群投票了（同时最多 ' + cfg.maxActivePerGroup + ' 个）。等一个结束或取消后再发起吧。')
    }
    const count = this._dayCreateCount(group, principal.openid, nowMs)
    if (count >= cfg.maxCreatePerMemberPerDay) {
      return failure('daily_limit', '你今天已经发起 ' + count + ' 次群投票了（每天最多 ' + cfg.maxCreatePerMemberPerDay + ' 次），明天再来吧。')
    }
    return null
  }

  _normalizeSpec(params, cfg, nowMs) {
    const p = params && typeof params === 'object' ? params : {}
    const defaultsApplied = []
    const confirmReasons = []
    const titleRes = textField(p.title, TITLE_MAX_CHARS, '标题')
    if (!titleRes.ok) return titleRes
    if (!Array.isArray(p.options)) return { ok: false, code: 'bad_options', error: '选项要是数组，至少 2 项。' }
    if (p.options.length < MIN_OPTIONS) return { ok: false, code: 'too_few_options', error: '群投票至少需要 2 个选项，现在只有 ' + p.options.length + ' 个。' }
    if (p.options.length > cfg.maxOptions) return { ok: false, code: 'too_many_options', error: '这个群投票最多支持 ' + cfg.maxOptions + ' 个选项，现在有 ' + p.options.length + ' 个。' }
    const options = []
    const seen = new Map()
    for (let i = 0; i < p.options.length; i++) {
      const res = textField(p.options[i], cfg.optionMaxChars, '第 ' + (i + 1) + ' 个选项')
      if (!res.ok) return { ok: false, code: 'bad_option', error: res.error }
      if (seen.has(res.text)) {
        return { ok: false, code: 'duplicate_option', error: '选项不能重复：「' + escapeForPublicText(res.text) + '」至少出现了两次（只忽略首尾和布局空白的差别）。' }
      }
      seen.set(res.text, i)
      options.push(res.text)
    }

    let description = ''
    if (p.description !== undefined && p.description !== null && String(p.description).trim() !== '') {
      description = cleanUserText(p.description)
      if (charCount(description) > cfg.descriptionMaxChars) {
        return { ok: false, code: 'description_too_long', error: '说明太长了，最多 ' + cfg.descriptionMaxChars + ' 个字符，现在是 ' + charCount(description) + ' 个。' }
      }
    }

    let maxSelectable = 1
    if (p.multiDefault === true && (p.maxSelectable === undefined || p.maxSelectable === null || p.maxSelectable === '')) {
      maxSelectable = Math.min(cfg.maxSelectable, options.length)
      defaultsApplied.push('说了多选但没写上限，先按全局上限每人最多选 ' + maxSelectable + ' 项')
    } else if (p.maxSelectable === undefined || p.maxSelectable === null || p.maxSelectable === '') {
      maxSelectable = 1
      defaultsApplied.push('没说明人数规则，先按每人单选')
    } else {
      const n = Number(p.maxSelectable)
      if (!Number.isInteger(n) || n < 1) return { ok: false, code: 'bad_selectable', error: '每人最多选几项要是正整数。' }
      if (n > cfg.maxSelectable) return { ok: false, code: 'selectable_too_high', error: '每人最多选 ' + n + ' 项超过全局上限 ' + cfg.maxSelectable + ' 项，请调小一些。' }
      if (n > options.length) return { ok: false, code: 'selectable_over_options', error: '这个投票只有 ' + options.length + ' 个选项，每人最多选 ' + n + ' 项没有意义，请改成不超过 ' + options.length + '。' }
      maxSelectable = n
    }

    let anonymous = cfg.defaultAnonymous
    if (p.anonymous === undefined || p.anonymous === null) {
      anonymous = cfg.defaultAnonymous
      defaultsApplied.push('没说明公开设置，先按' + (anonymous ? '不公开投票人' : '公开投票人'))
    } else if (typeof p.anonymous !== 'boolean') {
      return { ok: false, code: 'bad_anonymous', error: '匿名设置要是 true（不公开投票人）或 false（公开投票人）。' }
    } else anonymous = p.anonymous

    let minVoters = 0
    if (p.minVoters === undefined || p.minVoters === null || p.minVoters === '') {
      minVoters = 0
      defaultsApplied.push('没设参与门槛，先按不设门槛')
    } else {
      const n = Number(p.minVoters)
      if (!Number.isInteger(n) || n < 0 || n > 100000) return { ok: false, code: 'bad_min_voters', error: '参与门槛要是 0（不设门槛）或 1–100000 的整数。' }
      minVoters = n
    }

    let deadlineAt
    if (p.deadlineText === undefined || p.deadlineText === null || String(p.deadlineText).trim() === '') {
      deadlineAt = nowMs + cfg.defaultDurationMinutes * 60 * 1000
      defaultsApplied.push('没写截止时间，先按默认 ' + cfg.defaultDurationMinutes + ' 分钟（' + formatAbsoluteTime(deadlineAt, this.timeZone) + '）')
    } else {
      const parsed = parseDeadline(String(p.deadlineText), { now: nowMs, config: cfg, timeZone: this.timeZone })
      if (!parsed.ok) return parsed
      deadlineAt = parsed.epochMs
      if (parsed.inferred) {
        confirmReasons.push(...(parsed.notes && parsed.notes.length ? parsed.notes : ['截止时间包含推断，请确认绝对时间']))
      }
    }

    return {
      ok: true,
      spec: { title: titleRes.text, description, options, maxSelectable, anonymous, minVoters, deadlineAt },
      defaultsApplied,
      confirmReasons,
    }
  }

  _newPollRecord(group, principal, spec, createKey, nowMs) {
    const publicId = group.nextNumber++
    return {
      publicId,
      title: spec.title,
      description: spec.description,
      options: spec.options.slice(),
      maxSelectable: spec.maxSelectable,
      anonymous: spec.anonymous,
      minVoters: spec.minVoters,
      creator: { openid: principal.openid, name: sanitizeNickname(principal.name) },
      createdAt: nowMs,
      updatedAt: nowMs,
      deadlineAt: spec.deadlineAt,
      status: 'active',
      endedAt: null,
      endReason: null,
      revision: 1,
      extendedCount: 0,
      extensions: [],
      votes: {},
      createKey,
      finalAnnouncement: null,
    }
  }

  _insertPoll(group, principal, spec, createKey, nowMs, cfg) {
    const poll = this._newPollRecord(group, principal, spec, createKey, nowMs)
    group.polls.push(poll)
    group.createLog.push({ openid: principal.openid, at: nowMs, pollId: poll.publicId })
    return poll
  }

  _duplicateCreate(group, createKey) {
    // 只把「同一句话、原投票仍进行中」视为重复投递/模型重试。结束后重新发同一句话，
    // 用户是在发起新投票；否则直到历史裁剪前都永远无法再发起同文案的投票。
    const existing = group.polls.find((p) => p.createKey === createKey && p.status === 'active')
    if (!existing) return null
    return {
      ok: true, status: 'duplicated', duplicated: true, pollId: existing.publicId, created: false,
      text: '这个群投票已经发起过（#' + existing.publicId + '），没有重复创建。',
    }
  }

  _findPoll(group, pollId) {
    if (pollId === undefined || pollId === null || String(pollId).trim() === '') return { ok: false, missing: true }
    const raw = toHalfDigits(String(pollId).trim()).replace(/^#/, '')
    if (!/^\d+$/.test(raw) || Number(raw) < 1) return { ok: false, code: 'bad_poll_id', text: '投票编号要是正整数，例如 #3。' }
    const id = Number(raw)
    const poll = group.polls.find((p) => p.publicId === id)
    if (!poll) return { ok: false, code: 'not_found', text: '没有找到群投票 #' + id + '。' }
    return { ok: true, poll }
  }

  _noActive(viaCommand, query) {
    if (query) return failure('no_active', '现在没有进行中的群投票。')
    if (viaCommand) return { ok: false, code: 'silent_no_active', silent: true, status: 'silent', text: '' }
    return failure('no_active', '现在没有进行中的群投票。想发起的话，可以说「发起群投票：标题｜选项1｜选项2」。')
  }

  _pickActive(group, pollId, cfg, viaCommand, nowMs) {
    const explicit = pollId !== undefined && pollId !== null && String(pollId).trim() !== ''
    if (explicit) {
      const found = this._findPoll(group, pollId)
      if (!found.ok) return found
      if (found.poll.status !== 'active') {
        return failure('closed', '群投票 #' + found.poll.publicId + ' 已经' + statusLabel(found.poll.status) + '了。', { poll: found.poll })
      }
      return { ok: true, poll: found.poll }
    }
    const active = this._activePolls(group)
    if (!active.length) return this._noActive(viaCommand, false)
    if (cfg.maxActivePerGroup > 1 || active.length > 1) {
      return failure('poll_id_required', renderCandidates(active, cfg, nowMs, this.timeZone), { candidates: active.map((p) => p.publicId) })
    }
    return { ok: true, poll: active[0] }
  }

  _canManage(principal, poll) {
    return poll.creator.openid === principal.openid || this._isOwner(principal.openid)
  }

  _closedActionText(poll, action, cfg) {
    const word = statusLabel(poll.status)
    if (action === 'vote' || action === 'withdraw') {
      return '群投票 #' + poll.publicId + ' 已经' + word + '了，这次没有计入或修改你的票。发「投票结果 #' + poll.publicId + '」可以看汇总。'
    }
    if (action === 'end') {
      return poll.status === 'ended'
        ? '群投票 #' + poll.publicId + ' 已经结束了，没有重复结算。发「投票结果 #' + poll.publicId + '」可以看汇总。'
        : '群投票 #' + poll.publicId + ' 已经取消了，不能再结束。'
    }
    if (action === 'cancel') {
      return poll.status === 'cancelled'
        ? '群投票 #' + poll.publicId + ' 已经取消了，没有重复作废。'
        : '群投票 #' + poll.publicId + ' 已经结束了，不能再取消。'
    }
    if (action === 'extend') return '群投票 #' + poll.publicId + ' 已经' + word + '了，不能再延期。'
    return ''
  }

  // ── 创建 / 预览 / 确认 ──

  async create(principalInput, params = {}, options = {}) {
    return this._public(() => this._createLocked(principalInput, params, options))
  }

  async _createLocked(principalInput, params, options) {
    const principal = validatePrincipal(principalInput)
    if (!principal) return failure('identity', '无法确认你的群成员身份，这次没有创建投票。')
    const cfg = this._cfg()
    if (!cfg.enabled) return failure('disabled', '群投票功能已经在设置里关掉了，请让服主打开后再试。')
    const nowMs = this.now()
    await this._settleDueLocked(nowMs)
    const existingView = this.doc.groups[principal.groupOpenid]
    const suppliedOptions = options && typeof options === 'object' ? options : {}
    let built = null
    let requestKey = suppliedOptions.requestKey ? String(suppliedOptions.requestKey) : ''
    if (!requestKey) {
      const fp = JSON.stringify({
        title: params && params.title, options: params && params.options, description: params && params.description,
        maxSelectable: params && params.maxSelectable, multiDefault: !!(params && params.multiDefault),
        anonymous: params && params.anonymous, minVoters: params && params.minVoters, deadlineText: params && params.deadlineText,
      })
      requestKey = 'create:' + sha256(principal.groupOpenid + '\0' + principal.openid + '\0' + fp)
    }
    if (existingView) {
      const duplicate = this._duplicateCreate(existingView, requestKey)
      if (duplicate) return duplicate
    }
    if (!cfg.allowMemberCreate && !this._isOwner(principal.openid)) {
      return failure('forbidden_create', '这个群现在只有服主能发起群投票。可以请服主来发起。')
    }
    built = this._normalizeSpec(params, cfg, nowMs)
    if (!built.ok) return built

    const groupView = existingView || this._emptyGroupView()
    const limit = this._checkCreateLimits(groupView, principal, cfg, nowMs)
    if (limit) return limit

    const needsConfirmation = built.defaultsApplied.length > 0 || built.confirmReasons.length > 0
    if (needsConfirmation) {
      const next = cloneData(this.doc)
      const group = this._ensureGroup(next, principal.groupOpenid)
      const pending = group.drafts.find((d) => d.actorOpenid === principal.openid && d.requestKey === requestKey && d.expiresAt > nowMs)
      if (pending) {
        return {
          ok: true, status: 'pending_confirmation', needsConfirmation: true, draftId: pending.draftId,
          text: renderPreview(pending, cfg, nowMs, this.timeZone),
        }
      }
      group.drafts = group.drafts.filter((d) => d.actorOpenid !== principal.openid && d.expiresAt > nowMs)
      const draft = {
        draftId: 'draft-' + this.randomUUID(),
        requestKey,
        actorOpenid: principal.openid,
        actorName: principal.name,
        spec: built.spec,
        defaultsApplied: built.defaultsApplied,
        confirmReasons: built.confirmReasons,
        createdAt: nowMs,
        expiresAt: nowMs + cfg.confirmTimeoutSeconds * 1000,
      }
      group.drafts.push(draft)
      this._pruneGroup(group, nowMs, cfg)
      this._saveDoc(next)
      return {
        ok: true, status: 'pending_confirmation', needsConfirmation: true, draftId: draft.draftId,
        text: renderPreview(draft, cfg, nowMs, this.timeZone),
      }
    }

    const next = cloneData(this.doc)
    const group = this._ensureGroup(next, principal.groupOpenid)
    const poll = this._insertPoll(group, principal, built.spec, requestKey, nowMs, cfg)
    this._pruneGroup(group, nowMs, cfg)
    this._saveDoc(next)
    return { ok: true, status: 'created', created: true, pollId: poll.publicId, text: renderPollCard(poll, cfg, nowMs, this.timeZone) }
  }

  async confirm(principalInput, options = {}) {
    return this._public(() => this._confirmLocked(principalInput, options))
  }

  async _confirmLocked(principalInput, options) {
    const principal = validatePrincipal(principalInput)
    if (!principal) return failure('identity', '无法确认你的群成员身份，这次没有确认任何投票。')
    const cfg = this._cfg()
    if (!cfg.enabled) return failure('disabled', '群投票功能已经在设置里关掉了，请让服主打开后再试。')
    if (options && typeof options.confirmText === 'string' && !isConfirmMessage(options.confirmText)) {
      return failure('confirmation_required', '需要本人在群里明确回复「确认发布」才会创建这份预览。这次没有发布。')
    }
    const nowMs = this.now()
    await this._settleDueLocked(nowMs)
    const confirmKey = options && options.requestKey ? String(options.requestKey) : ''
    const groupView = this.doc.groups[principal.groupOpenid]
    if (confirmKey && groupView && groupView.confirmations && groupView.confirmations[confirmKey]) {
      const entry = groupView.confirmations[confirmKey]
      if (entry && Number.isInteger(entry.pollId)) {
        return { ok: true, status: 'duplicated', duplicated: true, pollId: entry.pollId, created: false, text: '这个群投票已经发起过（#' + entry.pollId + '），没有重复创建。' }
      }
    }
    if (!groupView) return failure('no_draft', '现在没有等你确认的群投票预览。先发起一个投票吧。')
    const mine = (groupView.drafts || []).filter((d) => d.actorOpenid === principal.openid).sort((a, b) => b.createdAt - a.createdAt)
    if (!mine.length) return failure('no_draft', '现在没有等你确认的群投票预览。先发起一个投票吧。')
    const draft = mine[0]
    if (draft.expiresAt <= nowMs) {
      return failure('draft_expired', '上一条群投票预览已经过期了，请重新发起。')
    }
    if (!cfg.allowMemberCreate && !this._isOwner(principal.openid)) {
      return failure('forbidden_create', '这个群现在只有服主能发起群投票，这份预览不能发布。')
    }
    if (draft.spec.deadlineAt <= nowMs) return failure('deadline_past', '预览里的截止时间已经过去了，请重新发起。')
    if (draft.spec.deadlineAt - nowMs < cfg.minDurationSeconds * 1000) {
      return failure('deadline_too_soon', '预览里的截止时间距现在不足 ' + cfg.minDurationSeconds + ' 秒了，请重新发起。')
    }
    if (draft.spec.deadlineAt - draft.createdAt > cfg.maxDurationDays * DAY_MS) {
      return failure('deadline_too_far', '最长有效期设置变短了，这份预览超过新上限，请重新发起。')
    }
    if (draft.spec.options.length > cfg.maxOptions || draft.spec.maxSelectable > cfg.maxSelectable
      || draft.spec.options.some((x) => charCount(x) > cfg.optionMaxChars)) {
      return failure('settings_changed', '群投票设置变了，这份预览里的选项或人数规则超过新上限，请重新发起。')
    }
    const limit = this._checkCreateLimits(groupView, principal, cfg, nowMs)
    if (limit) return limit

    const next = cloneData(this.doc)
    const group = this._ensureGroup(next, principal.groupOpenid)
    const poll = this._insertPoll(group, principal, draft.spec, draft.requestKey, nowMs, cfg)
    group.drafts = group.drafts.filter((d) => d.draftId !== draft.draftId)
    if (confirmKey) group.confirmations[confirmKey] = { pollId: poll.publicId, at: nowMs }
    this._pruneGroup(group, nowMs, cfg)
    this._saveDoc(next)
    return { ok: true, status: 'created', created: true, pollId: poll.publicId, text: renderPollCard(poll, cfg, nowMs, this.timeZone) }
  }

  // ── 投票 / 改票 / 撤票 ──

  _choiceError(poll, cfg, message) {
    const ref = pollRef(cfg, poll)
    const example = poll.maxSelectable === 1 ? '投' + ref + ' 2' : '投' + ref + ' 1、2'
    return failure('bad_choices', message + ' 可以这样发：' + example + '。')
  }

  _validateChoices(poll, cfg, rawChoices) {
    let choices
    if (Array.isArray(rawChoices)) {
      if (!rawChoices.length) return this._choiceError(poll, cfg, '这个投票至少要选 1 项，整张票没有记录。')
      const nums = []
      for (const x of rawChoices) {
        if (typeof x === 'number') {
          if (!Number.isInteger(x)) return this._choiceError(poll, cfg, '选项编号只能是正整数，整张票没有记录。')
          nums.push(x)
        } else if (typeof x === 'string' && /^\d+$/.test(toHalfDigits(x.trim()))) {
          nums.push(Number(toHalfDigits(x.trim())))
        } else {
          return this._choiceError(poll, cfg, '选项编号格式不对，整张票没有记录。')
        }
      }
      choices = nums
    } else if (typeof rawChoices === 'string') {
      const parsed = parseChoiceList(rawChoices)
      if (!parsed.ok) return this._choiceError(poll, cfg, parsed.error + ' 格式坏掉的票不会被拆开记录。')
      choices = parsed.choices
    } else {
      return this._choiceError(poll, cfg, '没有看懂你要选的编号，整张票没有记录。')
    }
    if (!choices.length) return this._choiceError(poll, cfg, '至少要选 1 项，整张票没有记录。')
    if (choices.some((x) => !Number.isInteger(x) || x < 1 || x > poll.options.length)) {
      const bad = choices.find((x) => !Number.isInteger(x) || x < 1 || x > poll.options.length)
      return this._choiceError(poll, cfg, '没有第 ' + bad + ' 项，这个投票只有 1–' + poll.options.length + ' 项；整张票没有记录，不会只记有效的那部分。')
    }
    if (new Set(choices).size !== choices.length) {
      return this._choiceError(poll, cfg, '同一个编号选了不止一次，整张票没有记录。')
    }
    if (choices.length > poll.maxSelectable) {
      const rule = poll.maxSelectable === 1 ? '这个投票是单选，只能选 1 项' : '这个投票每人最多选 ' + poll.maxSelectable + ' 项'
      return this._choiceError(poll, cfg, rule + '；你选了 ' + choices.length + ' 项，整张票没有记录。')
    }
    choices.sort((a, b) => a - b)
    return { ok: true, choices }
  }

  async vote(principalInput, input = {}, options = {}) {
    return this._public(() => this._voteLocked(principalInput, input, options))
  }

  async _voteLocked(principalInput, input, options) {
    const principal = validatePrincipal(principalInput)
    if (!principal) return failure('identity', '无法确认你的群成员身份，这次投票没有记录。')
    const cfg = this._cfg()
    if (!cfg.enabled) return failure('disabled', '群投票功能已经在设置里关掉了，这次投票没有记录。')
    const nowMs = this.now()
    await this._settleDueLocked(nowMs)
    const viaCommand = !!(options && options.viaCommand)
    const groupView = this.doc.groups[principal.groupOpenid] || this._emptyGroupView()
    const picked = this._pickActive(groupView, input && input.pollId, cfg, viaCommand, nowMs)
    if (!picked.ok) {
      if (picked.silent) return { ok: true, status: 'silent', silent: true, text: '' }
      if (picked.code === 'closed') return failure('closed', this._closedActionText(picked.poll, 'vote', cfg))
      if (picked.code === 'not_found' || picked.code === 'bad_poll_id') return picked
      return picked
    }
    const poll = picked.poll
    const checked = this._validateChoices(poll, cfg, input && input.choices)
    if (!checked.ok) return checked
    const choices = checked.choices
    const old = poll.votes[principal.openid]
    const choiceWords = escapeForPublicText(choiceTexts(poll, choices))
    const ref = pollRef(cfg, poll)
    if (old && sameChoices(old.choices, choices)) {
      return { ok: true, status: 'unchanged', pollId: poll.publicId, text: '这一票已经记过啦，没有重复计数：' + choiceWords + '。' }
    }
    const next = cloneData(this.doc)
    const group = this._ensureGroup(next, principal.groupOpenid)
    const target = group.polls.find((p) => p.publicId === poll.publicId)
    target.votes[principal.openid] = { choices: choices.slice(), name: principal.name, updatedAt: nowMs }
    target.updatedAt = nowMs
    target.revision = (target.revision || 0) + 1
    this._pruneGroup(group, nowMs, cfg)
    this._saveDoc(next)
    if (old) {
      const oldWords = escapeForPublicText(choiceTexts(target, old.choices))
      return { ok: true, status: 'changed', pollId: target.publicId, text: '已从「' + oldWords + '」改为「' + choiceWords + '」，还是只算 1 人。' }
    }
    if (options && options.changeRequested) {
      return { ok: true, status: 'voted', pollId: target.publicId, text: '之前还没有你的票，这次已记下：' + choiceWords + '。截止前还可以改票或撤票。' }
    }
    return {
      ok: true, status: 'voted', pollId: target.publicId,
      text: '已记下：' + choiceWords + '。截止前还可以发「改票' + ref + ' 2」或「撤票' + ref + '」修改。',
    }
  }

  async withdraw(principalInput, input = {}, options = {}) {
    return this._public(() => this._withdrawLocked(principalInput, input, options))
  }

  async _withdrawLocked(principalInput, input, options) {
    const principal = validatePrincipal(principalInput)
    if (!principal) return failure('identity', '无法确认你的群成员身份，这次撤票没有生效。')
    const cfg = this._cfg()
    if (!cfg.enabled) return failure('disabled', '群投票功能已经在设置里关掉了，这次撤票没有生效。')
    const nowMs = this.now()
    await this._settleDueLocked(nowMs)
    const groupView = this.doc.groups[principal.groupOpenid] || this._emptyGroupView()
    const picked = this._pickActive(groupView, input && input.pollId, cfg, !!(options && options.viaCommand), nowMs)
    if (!picked.ok) {
      if (picked.silent) return { ok: true, status: 'silent', silent: true, text: '' }
      if (picked.code === 'closed') return failure('closed', this._closedActionText(picked.poll, 'withdraw', cfg))
      return picked
    }
    const poll = picked.poll
    if (!poll.votes[principal.openid]) {
      return { ok: true, status: 'nothing_to_withdraw', pollId: poll.publicId, text: '你还没有投过票，不需要撤。想投的话可以发「投' + pollRef(cfg, poll) + ' 2」。' }
    }
    const next = cloneData(this.doc)
    const group = this._ensureGroup(next, principal.groupOpenid)
    const target = group.polls.find((p) => p.publicId === poll.publicId)
    delete target.votes[principal.openid]
    target.updatedAt = nowMs
    target.revision = (target.revision || 0) + 1
    this._pruneGroup(group, nowMs, cfg)
    this._saveDoc(next)
    return { ok: true, status: 'withdrawn', pollId: target.publicId, text: '已撤回你在群投票 #' + target.publicId + ' 的票，撤票后不算参与。' }
  }

  // ── 查询结果 ──

  async result(principalInput, input = {}) {
    return this._public(() => this._resultLocked(principalInput, input))
  }

  async _resultLocked(principalInput, input) {
    const principal = validatePrincipal(principalInput)
    if (!principal) return failure('identity', '无法确认你的群成员身份，不能查看这里的群投票。')
    const cfg = this._cfg()
    const nowMs = this.now()
    await this._settleDueLocked(nowMs)
    const groupView = this.doc.groups[principal.groupOpenid]
    const group = groupView || this._emptyGroupView()
    const rawId = input && input.pollId
    const explicit = rawId !== undefined && rawId !== null && String(rawId).trim() !== ''
    let poll = null
    if (explicit) {
      const found = this._findPoll(group, rawId)
      if (!found.ok) return found
      poll = found.poll
    } else {
      const active = this._activePolls(group)
      if (!active.length) return this._noActive(false, true)
      if (cfg.maxActivePerGroup > 1 || active.length > 1) {
        return failure('poll_id_required', renderCandidates(active, cfg, nowMs, this.timeZone), { candidates: active.map((p) => p.publicId) })
      }
      poll = active[0]
    }
    return {
      ok: true, status: 'result', pollId: poll.publicId, pollStatus: poll.status,
      text: renderResult(poll, cfg, nowMs, this.timeZone, { query: true }),
    }
  }

  // ── 结束 / 取消 / 延期 ──

  async end(principalInput, input = {}, options = {}) {
    return this._public(() => this._endOrCancelLocked(principalInput, input, options, 'ended'))
  }

  async cancel(principalInput, input = {}, options = {}) {
    return this._public(() => this._endOrCancelLocked(principalInput, input, options, 'cancelled'))
  }

  async _endOrCancelLocked(principalInput, input, options, targetStatus) {
    const principal = validatePrincipal(principalInput)
    if (!principal) return failure('identity', '无法确认你的群成员身份，这次操作没有生效。')
    const cfg = this._cfg()
    const nowMs = this.now()
    await this._settleDueLocked(nowMs)
    const viaCommand = !!(options && options.viaCommand)
    const groupView = this.doc.groups[principal.groupOpenid] || this._emptyGroupView()
    const picked = this._pickActive(groupView, input && input.pollId, cfg, viaCommand, nowMs)
    if (!picked.ok) {
      if (picked.silent) return { ok: true, status: 'silent', silent: true, text: '' }
      if (picked.code === 'closed') return failure('closed', this._closedActionText(picked.poll, targetStatus === 'ended' ? 'end' : 'cancel', cfg))
      return picked
    }
    const poll = picked.poll
    if (!this._canManage(principal, poll)) {
      const action = targetStatus === 'ended' ? '结束' : '取消'
      return failure('forbidden_manage', '只有这个投票的发起人或服主可以' + action + '投票。你还可以继续投票或发「投票结果' + pollRef(cfg, poll) + '」。')
    }
    const next = cloneData(this.doc)
    const group = this._ensureGroup(next, principal.groupOpenid)
    const target = group.polls.find((p) => p.publicId === poll.publicId)
    target.status = targetStatus
    target.endReason = targetStatus === 'cancelled' ? 'cancelled' : 'manual'
    target.endedAt = nowMs
    target.updatedAt = nowMs
    target.revision = (target.revision || 0) + 1
    target.finalAnnouncement = null
    this._pruneGroup(group, nowMs, cfg)
    this._saveDoc(next)
    return {
      ok: true, status: targetStatus, pollId: target.publicId,
      text: renderResult(target, cfg, nowMs, this.timeZone, { query: false }),
    }
  }

  async extend(principalInput, input = {}, options = {}) {
    return this._public(() => this._extendLocked(principalInput, input, options))
  }

  async _extendLocked(principalInput, input, options) {
    const principal = validatePrincipal(principalInput)
    if (!principal) return failure('identity', '无法确认你的群成员身份，这次延期没有生效。')
    const cfg = this._cfg()
    if (!cfg.enabled) return failure('disabled', '群投票功能已经在设置里关掉了，这次延期没有生效。')
    const nowMs = this.now()
    await this._settleDueLocked(nowMs)
    const viaCommand = !!(options && options.viaCommand)
    const groupView = this.doc.groups[principal.groupOpenid] || this._emptyGroupView()
    const picked = this._pickActive(groupView, input && input.pollId, cfg, viaCommand, nowMs)
    if (!picked.ok) {
      if (picked.silent) return { ok: true, status: 'silent', silent: true, text: '' }
      if (picked.code === 'closed') return failure('closed', this._closedActionText(picked.poll, 'extend', cfg))
      return picked
    }
    const poll = picked.poll
    if (!this._canManage(principal, poll)) {
      return failure('forbidden_manage', '只有这个投票的发起人或服主可以延期。你还可以继续投票或发「投票结果' + pollRef(cfg, poll) + '」。')
    }
    const requestKey = options && options.requestKey ? String(options.requestKey) : ''
    if (requestKey && Array.isArray(groupView.recentOperations)) {
      const prev = groupView.recentOperations.find((op) => op && op.key === requestKey && op.action === 'extend' && op.pollId === poll.publicId && op.at >= nowMs - 10 * 60 * 1000)
      if (prev) {
        return {
          ok: true, status: 'duplicate_extend', duplicated: true, pollId: poll.publicId,
          text: '这次延期已经记过啦，没有重复延长。当前截止 ' + formatAbsoluteTime(poll.deadlineAt, this.timeZone) + '（' + this.timeZone + '，' + formatRemaining(poll.deadlineAt - nowMs) + '）。',
        }
      }
    }
    const mode = input && input.mode
    let newDeadline
    if (mode === 'until') {
      const parsed = parseDeadline(String(input.deadlineText || ''), { now: nowMs, config: cfg, timeZone: this.timeZone })
      if (!parsed.ok) return parsed
      if (parsed.inferred) {
        return failure('ambiguous_time', '延期到什么时候还不够明确（没写年份或要靠星期推算），请写完整日期和年份，例如「2026-12-21 18:00」。这次没有改动。')
      }
      newDeadline = parsed.epochMs
      if (newDeadline <= poll.deadlineAt) return failure('not_later', '新的截止时间必须晚于当前截止时间（' + formatAbsoluteTime(poll.deadlineAt, this.timeZone) + '）。这次没有改动。')
    } else {
      const dur = parseDurationMs(input && input.durationText)
      if (!dur.ok) return failure('bad_duration', dur.error + ' 例如「延期 30 分钟」。这次没有改动。')
      newDeadline = poll.deadlineAt + dur.ms
    }
    if (newDeadline - nowMs < cfg.minDurationSeconds * 1000) {
      return failure('deadline_too_soon', '延期后的截止时间距现在不足 ' + cfg.minDurationSeconds + ' 秒，这次没有改动。')
    }
    const hardMax = poll.createdAt + cfg.maxDurationDays * DAY_MS
    if (newDeadline > hardMax) {
      return failure('deadline_too_far', '延期后的截止时间超过本次投票的有效期上限（从创建起最多 ' + cfg.maxDurationDays + ' 天，最晚到 ' + formatAbsoluteTime(hardMax, this.timeZone) + '）。这次没有改动，当前截止 ' + formatAbsoluteTime(poll.deadlineAt, this.timeZone) + '。')
    }
    if (newDeadline <= nowMs) return failure('deadline_past', '延期后的截止时间已经过去了，这次没有改动。')
    const next = cloneData(this.doc)
    const group = this._ensureGroup(next, principal.groupOpenid)
    const target = group.polls.find((p) => p.publicId === poll.publicId)
    const oldDeadline = target.deadlineAt
    target.deadlineAt = newDeadline
    target.updatedAt = nowMs
    target.revision = (target.revision || 0) + 1
    target.extendedCount = (target.extendedCount || 0) + 1
    target.extensions.push({ at: nowMs, by: principal.openid, oldDeadline, newDeadline })
    if (target.extensions.length > 50) target.extensions = target.extensions.slice(-50)
    if (requestKey) group.recentOperations.push({ key: requestKey, action: 'extend', pollId: target.publicId, at: nowMs })
    this._pruneGroup(group, nowMs, cfg)
    this._saveDoc(next)
    return { ok: true, status: 'extended', pollId: target.publicId, text: renderExtendText(target, cfg, nowMs, this.timeZone) }
  }

  // ── 确定性短命令入口 ──

  async command(principalInput, rawText, options = {}) {
    return this._public(() => this._commandLocked(principalInput, rawText, options))
  }

  async _commandLocked(principalInput, rawText, options) {
    const principal = validatePrincipal(principalInput)
    if (!principal) return failure('identity', '无法确认你的群成员身份，这条群投票命令没有执行。')
    const parsed = parseDeterministicCommand(rawText)
    if (!parsed.matched) return { ok: true, status: 'not_command', silent: true, text: '' }
    const opts = options && typeof options === 'object' ? Object.assign({}, options) : {}
    if (parsed.action === 'create') {
      if (parsed.parseError) return failure('bad_command', parsed.parseError)
      const createOpts = Object.assign({}, opts)
      if (opts.createRequestKey) createOpts.requestKey = opts.createRequestKey
      return this._createLocked(principal, parsed.params, createOpts)
    }
    if (parsed.action === 'confirm') {
      const confirmOpts = Object.assign({}, opts)
      if (opts.confirmRequestKey) confirmOpts.requestKey = opts.confirmRequestKey
      return this._confirmLocked(principal, confirmOpts)
    }
    const via = Object.assign({}, opts, { viaCommand: true })
    if (parsed.action === 'vote') {
      return this._voteLocked(principal, { pollId: parsed.pollId, choices: parsed.choicesRaw }, Object.assign(via, { changeRequested: parsed.changeRequested }))
    }
    if (parsed.action === 'withdraw') return this._withdrawLocked(principal, { pollId: parsed.pollId }, via)
    if (parsed.action === 'result') return this._resultLocked(principal, { pollId: parsed.pollId })
    if (parsed.action === 'end') return this._endOrCancelLocked(principal, { pollId: parsed.pollId }, via, 'ended')
    if (parsed.action === 'cancel') return this._endOrCancelLocked(principal, { pollId: parsed.pollId }, via, 'cancelled')
    if (parsed.action === 'extend') {
      const extendVia = Object.assign({}, via)
      if (opts.extendRequestKey) extendVia.requestKey = opts.extendRequestKey
      if (parsed.extendMode === 'until') return this._extendLocked(principal, { pollId: parsed.pollId, mode: 'until', deadlineText: parsed.extendText }, extendVia)
      return this._extendLocked(principal, { pollId: parsed.pollId, mode: 'by', durationText: parsed.extendText }, extendVia)
    }
    return failure('bad_command', '没看懂这条群投票命令。')
  }

  // ── 到期结算、出站与定时器 ──

  _outboxRateWaitUntil(group, nowMs, cfg) {
    const log = Array.isArray(group.sendLog) ? group.sendLog : []
    const recent = log.filter((t) => t > nowMs - 60 * 1000 && t <= nowMs + 1000)
    let wait = 0
    if (recent.length >= cfg.maxSendPerMinute) wait = Math.max(wait, recent[0] + 60 * 1000 - nowMs)
    const today = localDayKey(nowMs, this.timeZone)
    const dayCount = log.filter((t) => localDayKey(t, this.timeZone) === today).length
    if (dayCount >= cfg.maxSendPerDay) {
      const midnight = nextLocalMidnight(nowMs, this.timeZone)
      wait = Math.max(wait, (midnight == null ? nowMs + 60 * 60 * 1000 : midnight) - nowMs)
    }
    return Math.max(0, wait)
  }

  async _settleDueLocked(nowMs) {
    const cfg = this._cfg()
    let next = null
    let changed = false
    for (const [groupOpenid, groupView] of Object.entries(this.doc.groups || {})) {
      const due = groupView.polls.filter((p) => p.status === 'active' && p.deadlineAt <= nowMs).sort((a, b) => a.deadlineAt - b.deadlineAt || a.publicId - b.publicId)
      if (!due.length) continue
      if (!next) next = cloneData(this.doc)
      const group = this._ensureGroup(next, groupOpenid)
      for (const oldPoll of due) {
        const poll = group.polls.find((p) => p.publicId === oldPoll.publicId)
        if (!poll || poll.status !== 'active') continue
        poll.status = 'ended'
        poll.endReason = 'deadline'
        poll.endedAt = nowMs
        poll.updatedAt = nowMs
        poll.revision = (poll.revision || 0) + 1
        const key = 'final:' + poll.publicId
        let fa = poll.finalAnnouncement
        if (!fa || fa.key !== key) {
          fa = { key, status: 'pending', queuedAt: nowMs, attempts: 0 }
          poll.finalAnnouncement = fa
        }
        if (fa.status === 'pending' && !group.outbox.some((e) => e.key === key)) {
          group.outbox.push({
            id: 'out-' + this.randomUUID(),
            key,
            pollId: poll.publicId,
            kind: 'final',
            text: renderResult(poll, cfg, nowMs, this.timeZone, { query: false }),
            createdAt: nowMs,
            nextAttemptAt: nowMs,
            attempts: 0,
            status: 'pending',
          })
        }
        changed = true
      }
    }
    if (!changed) return false
    for (const group of Object.values(next.groups)) this._pruneGroup(group, nowMs, cfg)
    this._saveDoc(next)
    return true
  }

  _scheduleRetry(ms) {
    if (this._disposed) return
    if (this._timer) { try { this.timers.clearTimeout(this._timer) } catch { } this._timer = null }
    const delay = Math.max(10, ms)
    this._timer = this.timers.setTimeout(() => {
      this._timer = null
      void this._runFlushCycle().catch((error) => {
        this.logger('[group-poll] 定时任务失败，稍后重试：' + sanitizeSendFailure(error, ''))
        this._scheduleRetry(5000)
      })
    }, delay)
  }

  _nextWakeLocked(nowMs) {
    if (this._disposed || this._flushing) return null
    const cfg = this._cfg()
    let earliest = Infinity
    for (const group of Object.values(this.doc.groups || {})) {
      for (const poll of group.polls) {
        if (poll.status === 'active') earliest = Math.min(earliest, poll.deadlineAt)
      }
      if (!this.sender) continue
      const pending = (group.outbox || []).filter((e) => e.status === 'pending')
      if (!pending.length) continue
      const wait = this._outboxRateWaitUntil(group, nowMs, cfg)
      for (const entry of pending) {
        const due = Math.max(entry.nextAttemptAt || entry.createdAt || nowMs, nowMs + wait)
        earliest = Math.min(earliest, due)
      }
    }
    if (!Number.isFinite(earliest)) return null
    return Math.max(0, earliest - nowMs)
  }

  _rescheduleLocked() {
    if (this._timer) {
      try { this.timers.clearTimeout(this._timer) } catch { }
      this._timer = null
    }
    if (this._disposed || this._flushing) return
    const delay = this._nextWakeLocked(this.now())
    if (delay === null) return
    const clamped = Math.min(delay, 0x7fffffff)
    this._timer = this.timers.setTimeout(() => {
      this._timer = null
      void this._runFlushCycle().catch((error) => {
        this.logger('[group-poll] 定时任务失败，稍后重试：' + sanitizeSendFailure(error, ''))
        this._scheduleRetry(5000)
      })
    }, clamped)
  }

  _prepareSendLocked(nowMs) {
    if (this._flushing || !this.sender || this._disposed) return null
    const cfg = this._cfg()
    let selected = null
    for (const [groupOpenid, group] of Object.entries(this.doc.groups || {})) {
      const pending = (group.outbox || []).filter((e) => e.status === 'pending' && (e.nextAttemptAt || e.createdAt || 0) <= nowMs)
      if (!pending.length) continue
      if (this._outboxRateWaitUntil(group, nowMs, cfg) > 0) continue
      pending.sort((a, b) => a.createdAt - b.createdAt || String(a.id).localeCompare(String(b.id)))
      const entry = pending[0]
      if (!selected || entry.createdAt < selected.entry.createdAt) selected = { groupOpenid, entry }
    }
    if (!selected) return null
    const next = cloneData(this.doc)
    const group = this._ensureGroup(next, selected.groupOpenid)
    const entry = group.outbox.find((e) => e.id === selected.entry.id)
    if (!entry) return null
    entry.status = 'sending'
    entry.attempts = (entry.attempts || 0) + 1
    entry.lastAttemptAt = nowMs
    group.sendLog.push(nowMs)
    this._pruneGroup(group, nowMs, cfg)
    this._saveDoc(next)
    this._flushing = true
    return {
      groupOpenid: selected.groupOpenid,
      id: entry.id,
      key: entry.key,
      pollId: entry.pollId,
      kind: entry.kind,
      text: entry.text,
      attempt: entry.attempts,
    }
  }

  async _sendSnapshot(snapshot) {
    try {
      const result = await this.sender.send({
        groupOpenid: snapshot.groupOpenid,
        content: snapshot.text,
        kind: snapshot.kind,
        pollId: snapshot.pollId,
        key: snapshot.key,
      })
      if (result && result.ok === true) return { ok: true }
      return { ok: false, error: sanitizeSendFailure(result && result.error ? result.error : '发送器未确认送达', snapshot.groupOpenid) }
    } catch (error) {
      return { ok: false, error: sanitizeSendFailure(error, snapshot.groupOpenid) }
    }
  }

  async _finishSendLocked(snapshot, result) {
    this._flushing = false
    if (this._disposed) return
    const nowMs = this.now()
    const next = cloneData(this.doc)
    const group = next.groups && next.groups[snapshot.groupOpenid]
    if (!group) return
    const entry = (group.outbox || []).find((e) => e.id === snapshot.id)
    if (!entry) return
    const poll = (group.polls || []).find((p) => p.publicId === snapshot.pollId)
    if (result.ok) {
      group.outbox = group.outbox.filter((e) => e.id !== snapshot.id)
      if (poll && poll.finalAnnouncement && poll.finalAnnouncement.key === entry.key) {
        poll.finalAnnouncement.status = 'sent'
        poll.finalAnnouncement.sentAt = nowMs
        poll.finalAnnouncement.attempts = entry.attempts
        delete poll.finalAnnouncement.lastError
      }
    } else {
      entry.status = 'pending'
      entry.lastError = result.error
      const attempts = Math.max(1, Number(entry.attempts) || 1)
      const backoff = Math.min(6 * 60 * 60 * 1000, 30 * 1000 * Math.pow(2, Math.min(attempts - 1, 12)))
      entry.nextAttemptAt = nowMs + backoff
      if (poll && poll.finalAnnouncement && poll.finalAnnouncement.key === entry.key) {
        poll.finalAnnouncement.status = 'pending'
        poll.finalAnnouncement.attempts = attempts
        poll.finalAnnouncement.lastError = result.error
        poll.finalAnnouncement.nextAttemptAt = entry.nextAttemptAt
      }
      this.logger('[group-poll] 投票 #' + snapshot.pollId + ' 的终局公告发送失败（第 ' + attempts + ' 次），将退避重试：' + result.error)
    }
    this._pruneGroup(group, nowMs, this._cfg())
    try {
      this._saveDoc(next)
    } catch (error) {
      // 发送结果落盘失败：内存退回可重试状态，文件里的 sending 会在下次重启恢复为 pending。
      this.logger('[group-poll] 投票 #' + snapshot.pollId + ' 的出站结果落盘失败：' + sanitizeSendFailure(error, snapshot.groupOpenid))
      const curEntry = this.doc.groups && this.doc.groups[snapshot.groupOpenid]
        ? this.doc.groups[snapshot.groupOpenid].outbox.find((e) => e.id === snapshot.id) : null
      if (curEntry) {
        curEntry.status = 'pending'
        curEntry.nextAttemptAt = nowMs + 5000
      }
    }
  }

  async _runFlushCycle() {
    if (this._disposed) return false
    let snapshot = null
    await this._enqueue(async () => {
      if (this._disposed) return
      const nowMs = this.now()
      await this._settleDueLocked(nowMs)
      snapshot = this._prepareSendLocked(nowMs)
      this._rescheduleLocked()
    })
    if (!snapshot) return false
    const result = await this._sendSnapshot(snapshot)
    await this._enqueue(async () => {
      await this._finishSendLocked(snapshot, result)
      this._rescheduleLocked()
    })
    return true
  }

  async flushOutbox() {
    try { return await this._runFlushCycle() }
    catch (error) {
      this.logger('[group-poll] 出站队列处理失败：' + sanitizeSendFailure(error, ''))
      return false
    }
  }

  async start() {
    if (this._started) return
    this._disposed = false
    this._started = true
    try {
      await this._enqueue(async () => {
        if (this._disposed) return
        const nowMs = this.now()
        const cfg = this._cfg()
        const next = cloneData(this.doc)
        let dirty = false
        for (const group of Object.values(next.groups || {})) {
          const before = JSON.stringify(group)
          if (!Array.isArray(group.outbox)) { group.outbox = []; dirty = true }
          for (const entry of group.outbox) {
            if (entry && entry.status === 'sending') { entry.status = 'pending'; entry.nextAttemptAt = Math.min(entry.nextAttemptAt || nowMs, nowMs); dirty = true }
          }
          for (const poll of group.polls || []) {
            if (poll.status === 'ended' && poll.finalAnnouncement && poll.finalAnnouncement.status === 'pending') {
              const key = poll.finalAnnouncement.key
              if (!group.outbox.some((e) => e.key === key)) {
                group.outbox.push({
                  id: 'out-' + this.randomUUID(), key, pollId: poll.publicId, kind: 'final',
                  text: renderResult(poll, cfg, nowMs, this.timeZone, { query: false }),
                  createdAt: nowMs, nextAttemptAt: nowMs, attempts: poll.finalAnnouncement.attempts || 0, status: 'pending',
                })
                dirty = true
              }
            }
          }
          this._pruneGroup(group, nowMs, cfg)
          if (JSON.stringify(group) !== before) dirty = true
        }
        if (dirty) this._saveDoc(next)
        await this._settleDueLocked(nowMs)
        this._rescheduleLocked()
      })
    } catch (error) {
      this._started = false
      this._disposed = true
      if (this._timer) {
        try { this.timers.clearTimeout(this._timer) } catch { }
        this._timer = null
      }
      throw error
    }
  }

  stop() {
    this._disposed = true
    this._started = false
    if (this._timer) {
      try { this.timers.clearTimeout(this._timer) } catch { }
      this._timer = null
    }
  }

  async refresh() {
    if (this._disposed) return
    await this._enqueue(async () => {
      if (this._disposed) return
      const nowMs = this.now()
      await this._settleDueLocked(nowMs)
      this._rescheduleLocked()
    }).catch((error) => {
      this.logger('[group-poll] 刷新配置失败：' + sanitizeSendFailure(error, ''))
    })
  }
}

/** 调试/测试辅助：根据群 openid 生成稳定的创建幂等键（供适配层复用相同规则）。 */
export function stableCreateKey(groupOpenid, senderOpenid, messageText) {
  return 'create:' + sha256(String(groupOpenid) + '\0' + String(senderOpenid) + '\0' + String(messageText))
}

export { GROUP_POLL_FILE_NAME as DEFAULT_FILE_NAME, HOST_TIME_ZONE }
