import { createHmac } from 'node:crypto'
import type { BotRow, MessageRow, Repos } from '../repos/types.ts'
import {
  CALLBACK_TOKEN_TTL_SECONDS,
  type CallbackTokenCodec
} from '../lib/callbackToken.ts'

/**
 * 外部智能体机器人：
 *
 * 1. 用户发出一条**新消息**后，由路由层 fire-and-forget 调用 `onMessage`；
 * 2. 这里找出「被 @ 的机器人」或「单聊对方是机器人」，校验 enabled / 成员关系；
 * 3. 用最近 30 条消息拼上下文，把**通用通道信封**（`channel` + `event` + `reply`）POST 给 webhook；
 * 4. agent 平台按 `reply.bodyTemplate` 调 `POST /api/inbound/messages` 回复，
 *    `reply.headers.Authorization` 里是本次投递专属的一次性回调令牌（不含 App Key）。
 *
 * IM 本身不调用任何模型，也不生成回答。任何失败都不能影响用户发消息的 HTTP 响应：
 * webhook 投递失败只记日志，不给用户发错误消息（智能体平台可能自己会回）。
 */

/** 上下文最多取多少条消息（用户要求的「最近 30 条」） */
export const BOT_CONTEXT_MESSAGE_LIMIT = 30
/** 上下文拼完后的总字符上限，超出时保留最新的部分 */
export const BOT_CONTEXT_MAX_CHARS = 12_000
/** webhook 投递超时（毫秒） */
export const BOT_WEBHOOK_TIMEOUT_MS = 10_000
/** 同时最多几个 webhook 投递任务 */
export const BOT_WEBHOOK_MAX_CONCURRENT = 4
/** 幂等键有效期（秒）：同一条消息 + 同一个机器人只投递一次 */
export const BOT_WEBHOOK_IDEMPOTENCY_TTL_SECONDS = 60

/** 会进入上下文的非系统消息类型 */
const CONTEXT_MESSAGE_TYPES = new Set(['text', 'image', 'file', 'voice', 'card'])

/** 幂等门：Redis 里用 SET NX EX 实现，测试注入内存假实现 */
export interface BotDispatchGate {
  /** 成功抢占返回 true；已投递过（60 秒内）返回 false */
  tryAcquire(key: string, ttlSeconds: number): Promise<boolean>
}

/** 日志出口：与 pino 的 warn 同形，测试注入 spy 断言真实原因落了日志 */
export type BotLog = (detail: Record<string, unknown>, message: string) => void

/** webhook 上下文里的一条消息（IM 内部结构） */
export interface BotContextEntry {
  senderName: string
  text: string
  /** ISO 8601 */
  createdAt: string
}

/** 通用通道信封里的一条上下文 */
export interface BotChannelContextEntry {
  role: 'user'
  name: string
  content: string
  /** ISO 8601 */
  timestamp: string
}

/** 回复正文占位符：agent 平台把它替换成真正的回答 */
export const BOT_REPLY_PLACEHOLDER = '{{answer}}'

/** 引用消息正文上限（按字符）：防止信封被一条超长引用撑爆 */
export const BOT_QUOTED_TEXT_MAX_CHARS = 2000

export interface BotChannelQuotedMessage {
  messageId: string
  seq: number
  senderName: string
  text: string
}

/**
 * 投递给 agent 平台的通用通道信封。
 *
 * 与 IM 专用结构解耦：agent 侧只需识别 `channel` / `event`，
 * 回答通过 `reply` 里的回调令牌按 `bodyTemplate` 回投。
 * 信封里**不含任何 App Key**（明文、前缀、应用 id 都不放）。
 */
export interface BotChannelEnvelope {
  channel: 'im'
  event: 'mention'
  /** 触发消息的正文（附件按 `[图片]` / `[文件] 文件名` 占位） */
  text: string
  /** 本会话最近 30 条（按时间升序，含触发消息） */
  context: BotChannelContextEntry[]
  /** 提问者引用的消息（若触发消息带 replyTo）；无引用时不出现该字段 */
  quoted?: BotChannelQuotedMessage
  /** 提问者身份 */
  identity: {
    userId: string
    name: string
  }
  reply: {
    mode: 'callback'
    /** 本服务对外地址 + `/api/inbound/messages` */
    url: string
    method: 'POST'
    /** 回复时必须原样带回的请求头（一次性回调令牌） */
    headers: {
      Authorization: string
    }
    /** 请求体模板；`text` 由 agent 平台替换成回答内容 */
    bodyTemplate: {
      target: { conversationId: string }
      senderBotId: string
      type: 'text'
      text: string
    }
  }
  metadata: {
    /** 机器人身份（与 `bodyTemplate.senderBotId` 同值） */
    botId: string
    botName: string
    conversationType: 'direct' | 'group'
    conversationName: string
    messageId: string
    messageSeq: number
  }
}

export interface BotRunnerOptions {
  repos: Repos
  /** 本服务对外地址 + `/api/inbound/messages`，由调用方按部署环境拼好 */
  replyEndpoint: string
  /** 允许投递的 host:port 白名单；空数组 = 外部机器人功能关闭（不投递） */
  allowedHosts: readonly string[]
  /** 一次性回调令牌编解码器（SESSION_SECRET 派生，不含 App Key） */
  callbackTokens: CallbackTokenCodec
  /** 测试注入；缺省用全局 fetch */
  fetchImpl?: typeof fetch
  gate: BotDispatchGate
  log: BotLog
  /** 同时最多几个投递任务，默认 4 */
  maxConcurrent?: number
  /** 单次 webhook 超时，默认 10 秒 */
  timeoutMs?: number
  /** 幂等键前缀，默认 `im:bot:webhook:` */
  idempotencyKeyPrefix?: string
}

export interface BotRunner {
  /**
   * 消息落库后的触发入口：立即返回，真正的 webhook 投递在后台队列里执行。
   * 不抛错（失败只影响机器人自己那次投递）。
   */
  onMessage: (conversationId: string, message: MessageRow) => void
  /**
   * 与 onMessage 相同，但返回任务完成信号；测试与需要等待结果的调用方使用。
   */
  handle: (conversationId: string, message: MessageRow) => Promise<void>
  /** 等待当前队列清空（测试用） */
  idle: () => Promise<void>
}

/** 进程内并发队列：最多 maxConcurrent 个任务同时执行，其余排队 */
function createScheduler(maxConcurrent: number) {
  const limit = Math.max(1, Math.floor(maxConcurrent))
  let active = 0
  const waiting: Array<() => void> = []

  const pump = (): void => {
    while (active < limit && waiting.length > 0) {
      const start = waiting.shift()
      if (start === undefined) break
      active += 1
      start()
    }
  }

  return function schedule<T>(task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      waiting.push(() => {
        task()
          .then(resolve, reject)
          .finally(() => {
            active -= 1
            pump()
          })
      })
      pump()
    })
  }
}

/** 运行时判断普通对象 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 按「字符」计数并截断，避免把 emoji 劈成半个 */
function charLength(value: string): number {
  return Array.from(value).length
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** 消息正文里被 @ 的 userId 列表 */
function mentionIds(content: unknown): string[] {
  if (!isRecord(content)) return []
  const mentions = content.mentions
  if (!Array.isArray(mentions)) return []
  return [...new Set(mentions.filter((id): id is string => typeof id === 'string' && id !== ''))]
}

/** 单条消息进入上下文时的正文（不含发送者标签） */
function renderMessageBody(row: MessageRow, attachmentName: string | null): string | null {
  const content = isRecord(row.content) ? row.content : {}

  if (row.type === 'card') {
    const card = isRecord(content.card) ? content.card : undefined
    const title = card === undefined ? '' : asText(card.title).trim()
    if (title === '') return null
    return title
  }
  if (row.type === 'image') return '[图片]'
  if (row.type === 'voice') return '[语音]'
  if (row.type === 'file') {
    const name = (attachmentName ?? '').trim()
    return name === '' ? '[文件]' : `[文件] ${name}`
  }
  if (row.type === 'text') {
    const text = asText(content.text).trim()
    return text === '' ? null : text
  }
  // system 等其它类型不进入上下文
  return null
}

/**
 * 把最近消息整理成上下文条目（按行序，最旧在前）。
 *
 * 附件写成 `[图片]` / `[文件] 文件名`，卡片只取 title；
 * 总长度超过 12000 字符时从**最旧**开始丢弃（保留最新）。
 */
export function buildBotContextEntries(
  rows: readonly MessageRow[],
  senderNames: ReadonlyMap<string, string>,
  attachmentNames: ReadonlyMap<string, string>
): BotContextEntry[] {
  const prepared: Array<{ entry: BotContextEntry; line: string }> = []
  for (const row of rows) {
    if (row.revokedAt !== null) continue
    if (!CONTEXT_MESSAGE_TYPES.has(row.type)) continue
    const senderName = senderNames.get(row.senderId) ?? '未知用户'
    const body = renderMessageBody(row, attachmentNames.get(row.id) ?? null)
    if (body === null) continue
    prepared.push({
      entry: { senderName, text: body, createdAt: row.createdAt.toISOString() },
      line: `[${senderName}] ${body}`
    })
  }

  const kept: Array<{ entry: BotContextEntry; line: string }> = []
  let total = 0
  for (let index = prepared.length - 1; index >= 0; index -= 1) {
    const item = prepared[index]
    if (item === undefined) continue
    const length = charLength(item.line)
    // 单行本身就超长：从尾部截断，至少保证最新内容有一部分
    if (kept.length === 0 && length > BOT_CONTEXT_MAX_CHARS) {
      const body = Array.from(item.entry.text).slice(-BOT_CONTEXT_MAX_CHARS).join('')
      kept.push({
        entry: { ...item.entry, text: body },
        line: `[${item.entry.senderName}] ${body}`
      })
      break
    }
    const cost = length + (kept.length === 0 ? 0 : 1)
    if (total + cost > BOT_CONTEXT_MAX_CHARS) break
    kept.push(item)
    total += cost
  }
  return kept.reverse().map((item) => item.entry)
}

/**
 * 拼成纯文本上下文：`[发送者名] 内容`，附件写成 `[图片]` / `[文件] 文件名`，卡片只取 title。
 * 外部模式下给 webhook 传结构化 context；这个函数保留给需要纯文本的调用方与测试。
 */
export function buildBotContext(
  rows: readonly MessageRow[],
  senderNames: ReadonlyMap<string, string>,
  attachmentNames: ReadonlyMap<string, string>
): string {
  return buildBotContextEntries(rows, senderNames, attachmentNames)
    .map((entry) => `[${entry.senderName}] ${entry.text}`)
    .join('\n')
}

/** 判断 webhook 地址是否命中 host:port 白名单；非法 URL 一律拒绝 */
export function isWebhookHostAllowed(
  webhookUrl: string,
  allowedHosts: readonly string[]
): boolean {
  if (allowedHosts.length === 0) return false
  let url: URL
  try {
    url = new URL(webhookUrl)
  } catch {
    return false
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  const host = url.host.toLowerCase()
  if (allowedHosts.includes(host)) return true
  // URL.host 会省略协议默认端口：同时接受显式写 :443 / :80 的白名单项
  if (url.port === '') {
    const withDefaultPort = `${url.hostname.toLowerCase()}:${url.protocol === 'https:' ? 443 : 80}`
    return allowedHosts.includes(withDefaultPort)
  }
  return false
}

/** 找出本次消息要触发的机器人（已过滤 disabled） */
async function resolveTargets(
  repos: Repos,
  conversationId: string,
  message: MessageRow
): Promise<BotRow[]> {
  // 机器人自己发的消息绝不触发，否则单聊会自问自答形成死循环
  if ((await repos.bots.findByUserId(message.senderId)) !== null) return []

  const conversation = await repos.conversations.findById(conversationId)
  if (conversation === null) return []

  const candidateIds = new Set<string>(mentionIds(message.content))
  if (conversation.type === 'direct') {
    // 单聊：会话里的另一个成员是机器人时自动触发，不要求 @
    const members = await repos.conversations.memberIds(conversationId)
    for (const id of members) {
      if (id !== message.senderId) candidateIds.add(id)
    }
  }

  const targets: BotRow[] = []
  for (const userId of candidateIds) {
    const bot = await repos.bots.findByUserId(userId)
    if (bot !== null && bot.enabled) targets.push(bot)
  }
  return targets
}

/** 组装 webhook 请求头（含可选 HMAC 签名） */
function buildHeaders(p: {
  bot: BotRow
  messageId: string
  timestamp: string
  body: string
}): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-im-timestamp': p.timestamp,
    'x-im-event': 'mention',
    'idempotency-key': `${p.messageId}:${p.bot.id}`
  }
  if (p.bot.webhookSecret !== null && p.bot.webhookSecret !== '') {
    const signature = createHmac('sha256', p.bot.webhookSecret)
      .update(`${p.timestamp}.${p.body}`, 'utf8')
      .digest('hex')
    headers['x-im-signature'] = `sha256=${signature}`
  }
  return headers
}

/** 组装一次 `mention` 事件的通用信封 */
async function buildMentionPayload(p: {
  repos: Repos
  conversationId: string
  message: MessageRow
  bot: BotRow
  replyEndpoint: string
  /** 本次投递专属的一次性回调令牌 */
  callbackToken: string
}): Promise<BotChannelEnvelope | null> {
  const { repos, conversationId, message, bot } = p
  const conversation = await repos.conversations.findById(conversationId)
  if (conversation === null) return null

  const requester = await repos.users.findById(message.senderId)
  if (requester === null) return null

  const rows = await repos.messages.list({
    conversationId,
    limit: BOT_CONTEXT_MESSAGE_LIMIT
  })
  const attachmentRows = await repos.attachments.listByMessageIds(rows.map((row) => row.id))
  const senderNames = new Map(
    [...(await repos.users.findByIds([...new Set(rows.map((row) => row.senderId))]))].map(
      ([id, user]) => [id, user.name]
    )
  )
  const attachmentNames = new Map<string, string>()
  for (const [messageId, attachments] of attachmentRows) {
    const first = attachments[0]
    if (first !== undefined) attachmentNames.set(messageId, first.name)
  }

  const context = buildBotContextEntries(rows, senderNames, attachmentNames)
  // 触发消息的正文：文本用原文，附件用占位符（与 context 保持一致）
  const text = renderMessageBody(message, attachmentNames.get(message.id) ?? null) ?? ''

  // 被引用消息：优先取同一会话内未撤回的完整正文，否则回退 replyTo 快照
  let quoted: BotChannelQuotedMessage | undefined
  const contentRecord = isRecord(message.content) ? message.content : null
  const replyTo = contentRecord !== null && isRecord(contentRecord.replyTo) ? contentRecord.replyTo : null
  if (replyTo !== null && asText(replyTo.messageId) !== '') {
    const target = await repos.messages.findById(asText(replyTo.messageId))
    let senderName = ''
    let quotedText = ''
    let seq = Number.isInteger(replyTo.seq) ? Number(replyTo.seq) : 0
    if (target !== null && target.conversationId === conversationId && target.revokedAt === null) {
      const targetSender = await repos.users.findById(target.senderId)
      senderName = targetSender?.name ?? '未知用户'
      const targetAttachments = await repos.attachments.listByMessage(target.id)
      quotedText =
        renderMessageBody(target, targetAttachments[0]?.name ?? null) ?? asText(replyTo.preview)
      seq = target.seq
    } else {
      senderName = asText(replyTo.senderName)
      quotedText = asText(replyTo.preview)
    }
    if (senderName !== '' || quotedText !== '') {
      const chars = Array.from(quotedText)
      const clipped =
        chars.length > BOT_QUOTED_TEXT_MAX_CHARS
          ? `${chars.slice(0, BOT_QUOTED_TEXT_MAX_CHARS).join('')}…`
          : quotedText
      quoted = { messageId: asText(replyTo.messageId), seq, senderName, text: clipped }
    }
  }

  return {
    channel: 'im',
    event: 'mention',
    text,
    ...(quoted === undefined ? {} : { quoted }),
    context: context.map((entry) => ({
      role: 'user',
      name: entry.senderName,
      content: entry.text,
      timestamp: entry.createdAt
    })),
    identity: {
      userId: requester.id,
      name: requester.name
    },
    reply: {
      mode: 'callback',
      url: p.replyEndpoint,
      method: 'POST',
      headers: { Authorization: `Bearer ${p.callbackToken}` },
      bodyTemplate: {
        target: { conversationId },
        senderBotId: bot.userId,
        type: 'text',
        text: BOT_REPLY_PLACEHOLDER
      }
    },
    metadata: {
      botId: bot.userId,
      botName: bot.name,
      conversationType: conversation.type,
      conversationName: conversation.name,
      messageId: message.id,
      messageSeq: message.seq
    }
  }
}

export function createBotRunner(options: BotRunnerOptions): BotRunner {
  const { repos, gate, log } = options
  const fetchImpl = options.fetchImpl ?? fetch
  const keyPrefix = options.idempotencyKeyPrefix ?? 'im:bot:webhook:'
  const timeoutMs = options.timeoutMs ?? BOT_WEBHOOK_TIMEOUT_MS
  const allowedHosts = options.allowedHosts
  const schedule = createScheduler(options.maxConcurrent ?? BOT_WEBHOOK_MAX_CONCURRENT)
  // 记录所有后台触发任务：不串行等待，交给 schedule 统一限制并发数
  const inflight = new Set<Promise<void>>()

  /** 完整处理一个 webhook 投递；所有异常在这里消化 */
  async function dispatchOnce(
    conversationId: string,
    message: MessageRow,
    bot: BotRow
  ): Promise<void> {
    try {
      // 触发与执行之间机器人可能被停用 / 被踢出群，执行前再确认一次
      const latest = await repos.bots.findByUserId(bot.userId)
      if (latest === null || !latest.enabled) return
      // builtin 已下线：没有模型调用，也没有 webhook
      if (latest.mode !== 'external') return
      if (latest.webhookUrl === null || latest.webhookUrl.trim() === '') {
        log({ botId: latest.id, conversationId }, '外部机器人未配置 webhookUrl，跳过投递')
        return
      }
      if (!(await repos.conversations.isMember(conversationId, latest.userId))) return
      if (!isWebhookHostAllowed(latest.webhookUrl, allowedHosts)) {
        log(
          { botId: latest.id, conversationId, host: safeHost(latest.webhookUrl) },
          'webhook 地址不在 BOT_WEBHOOK_ALLOWED_HOSTS 白名单内，已拒绝投递'
        )
        return
      }

      // 同一 messageId + botId 只投递一次：重发 / 重复触发不会打两次
      const acquired = await gate.tryAcquire(
        `${keyPrefix}${message.id}:${latest.id}`,
        BOT_WEBHOOK_IDEMPOTENCY_TTL_SECONDS
      )
      if (!acquired) return

      // 每次投递签发一枚短时令牌：只绑定这条消息、这个会话、这个机器人。
      // 不把 App Key 放进 payload，agent 平台拿令牌即可回复一次。
      const callbackToken = options.callbackTokens.issue({
        botId: latest.userId,
        conversationId,
        messageId: message.id,
        ttlSec: CALLBACK_TOKEN_TTL_SECONDS
      })

      const payload = await buildMentionPayload({
        repos,
        conversationId,
        message,
        bot: latest,
        replyEndpoint: options.replyEndpoint,
        callbackToken
      })
      if (payload === null) return

      const body = JSON.stringify(payload)
      const timestamp = String(Math.floor(Date.now() / 1000))
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)

      try {
        const response = await fetchImpl(latest.webhookUrl, {
          method: 'POST',
          headers: buildHeaders({
            bot: latest,
            messageId: message.id,
            timestamp,
            body
          }),
          body,
          signal: controller.signal
        })
        if (!response.ok) {
          log(
            { botId: latest.id, conversationId, status: response.status },
            '向智能体平台投递 mention 事件失败（非 2xx）'
          )
        }
      } catch (error) {
        log(
          {
            err: error,
            botId: latest.id,
            conversationId,
            aborted: controller.signal.aborted
          },
          controller.signal.aborted
            ? '向智能体平台投递 mention 事件超时'
            : '向智能体平台投递 mention 事件失败'
        )
      } finally {
        clearTimeout(timer)
      }
    } catch (error) {
      // 仓储 / 网络等未预期异常：只记日志，不向调用方抛
      log({ err: error, conversationId, botId: bot.id }, '机器人 webhook 处理失败')
    }
  }

  async function handle(conversationId: string, message: MessageRow): Promise<void> {
    let targets: BotRow[]
    try {
      targets = await resolveTargets(repos, conversationId, message)
    } catch (error) {
      log({ err: error, conversationId }, '机器人触发判定失败')
      return
    }
    if (targets.length === 0) return
    await Promise.all(targets.map((bot) => schedule(() => dispatchOnce(conversationId, message, bot))))
  }

  return {
    onMessage(conversationId, message) {
      // 不 await：路由的 HTTP 响应不能被 webhook 投递拖住。
      // 多个群的触发可以同时进入 schedule，由 maxConcurrent 限制真正的并发数。
      const task = handle(conversationId, message).catch(() => undefined)
      inflight.add(task)
      void task.finally(() => inflight.delete(task))
    },
    handle,
    async idle() {
      // 等所有后台任务自然清空（任务执行期间可能再派生子任务，循环直到集合为空）
      while (inflight.size > 0) {
        await Promise.all([...inflight])
      }
    }
  }
}

/** 安全提取 URL 的 host，仅用于日志；非法 URL 返回 null */
function safeHost(raw: string): string | null {
  try {
    return new URL(raw).host
  } catch {
    return null
  }
}

/** 内存版幂等门：没配 Redis 时仍保证单进程内不重复投递；测试也可直接复用 */
export function createMemoryBotDispatchGate(
  now: () => number = Date.now
): BotDispatchGate {
  const deadlines = new Map<string, number>()
  return {
    async tryAcquire(key, ttlSeconds) {
      const current = now()
      const deadline = deadlines.get(key)
      if (deadline !== undefined && deadline > current) return false
      deadlines.set(key, current + Math.max(1, ttlSeconds) * 1000)
      return true
    }
  }
}
