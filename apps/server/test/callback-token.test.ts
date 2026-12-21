import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import {
  CALLBACK_TOKEN_MAX_TTL_SECONDS,
  CALLBACK_TOKEN_PREFIX,
  createCallbackTokenCodec
} from '../src/lib/callbackToken.ts'

// 一次性回调令牌：全部内存计算，固定时钟，不依赖网络 / 数据库 / Redis。

const SECRET = 's'.repeat(48)
const BOT_ID = 'bot-user-1'
const CONVERSATION_ID = 'conv-1'
const MESSAGE_ID = 'msg-1'

function codecAt(clock: { now: number }) {
  return createCallbackTokenCodec({ secret: SECRET, now: () => clock.now })
}

test('回调令牌：签发 → 验证通过，声明与有效期正确', () => {
  const clock = { now: 1_700_000_000_000 }
  const codec = codecAt(clock)
  const token = codec.issue({
    botId: BOT_ID,
    conversationId: CONVERSATION_ID,
    messageId: MESSAGE_ID,
    ttlSec: 60
  })

  assert.ok(token.startsWith(CALLBACK_TOKEN_PREFIX))
  assert.match(token, /^imcb_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)

  const result = codec.verify(token)
  assert.equal(result.ok, true)
  if (result.ok) {
    assert.equal(result.botId, BOT_ID)
    assert.equal(result.conversationId, CONVERSATION_ID)
    assert.equal(result.messageId, MESSAGE_ID)
    assert.equal(result.exp, Math.floor(clock.now / 1000) + 60)
  }
})

test('回调令牌：过期后验证失败', () => {
  const clock = { now: 1_700_000_000_000 }
  const codec = codecAt(clock)
  const token = codec.issue({
    botId: BOT_ID,
    conversationId: CONVERSATION_ID,
    messageId: MESSAGE_ID
  })

  clock.now += 60 * 1000
  const expired = codec.verify(token)
  assert.equal(expired.ok, false)
  if (!expired.ok) assert.match(expired.reason, /过期/)

  // 过期前一秒仍然有效
  clock.now = 1_700_000_000_000 + 59 * 1000
  assert.equal(codec.verify(token).ok, true)
})

test('回调令牌：篡改 botId / conversationId / messageId 均验签失败', () => {
  const clock = { now: 1_700_000_000_000 }
  const codec = codecAt(clock)
  const token = codec.issue({
    botId: BOT_ID,
    conversationId: CONVERSATION_ID,
    messageId: MESSAGE_ID
  })

  for (const [field, value] of [
    ['botId', 'bot-user-2'],
    ['conversationId', 'conv-2'],
    ['messageId', 'msg-2']
  ] as const) {
    const [prefix, signature] = token.split('.')
    assert.ok(prefix !== undefined && signature !== undefined)
    const body = JSON.parse(
      Buffer.from(prefix.slice(CALLBACK_TOKEN_PREFIX.length), 'base64url').toString('utf8')
    ) as Record<string, unknown>
    body[field] = value
    const tampered = `${CALLBACK_TOKEN_PREFIX}${Buffer.from(JSON.stringify(body)).toString('base64url')}.${signature}`
    const result = codec.verify(tampered)
    assert.equal(result.ok, false, `${field} 被篡改必须失败`)
    if (!result.ok) assert.match(result.reason, /签名/)
  }
})

test('回调令牌：篡改 exp 验签失败（exp 参与签名，必须重算）', () => {
  const clock = { now: 1_700_000_000_000 }
  const codec = codecAt(clock)
  const token = codec.issue({
    botId: BOT_ID,
    conversationId: CONVERSATION_ID,
    messageId: MESSAGE_ID
  })
  const [prefix, signature] = token.split('.')
  assert.ok(prefix !== undefined && signature !== undefined)
  const body = JSON.parse(
    Buffer.from(prefix.slice(CALLBACK_TOKEN_PREFIX.length), 'base64url').toString('utf8')
  ) as { exp: number; iat: number }
  // 想把有效期延长到 1 小时：只改 payload、不重签
  body.exp += 3600
  const tampered = `${CALLBACK_TOKEN_PREFIX}${Buffer.from(JSON.stringify(body)).toString('base64url')}.${signature}`
  const result = codec.verify(tampered)
  assert.equal(result.ok, false)
  if (!result.ok) assert.match(result.reason, /签名/)
})

test('回调令牌：即使签名正确，exp 超过重算上限也拒绝', () => {
  const clock = { now: 1_700_000_000_000 }
  const codec = codecAt(clock)
  const iat = Math.floor(clock.now / 1000)
  // 手工构造一个「签名正确但有效期 1 小时」的令牌，绕过 issue 的 60 秒夹取
  const body = {
    botId: BOT_ID,
    conversationId: CONVERSATION_ID,
    messageId: MESSAGE_ID,
    iat,
    exp: iat + 3600
  }
  const signature = createHmac('sha256', SECRET)
    .update(`${BOT_ID}|${CONVERSATION_ID}|${MESSAGE_ID}|${body.exp}`, 'utf8')
    .digest('base64url')
  const token = `${CALLBACK_TOKEN_PREFIX}${Buffer.from(JSON.stringify(body)).toString('base64url')}.${signature}`

  const result = codec.verify(token)
  assert.equal(result.ok, false)
  if (!result.ok) assert.match(result.reason, /有效期/)
})

test('回调令牌：发行时 ttlSec 超过上限会被夹到 60 秒', () => {
  const clock = { now: 1_700_000_000_000 }
  const codec = codecAt(clock)
  const token = codec.issue({
    botId: BOT_ID,
    conversationId: CONVERSATION_ID,
    messageId: MESSAGE_ID,
    ttlSec: 3600
  })
  const result = codec.verify(token)
  assert.equal(result.ok, true)
  if (result.ok) {
    assert.equal(result.exp - Math.floor(clock.now / 1000), CALLBACK_TOKEN_MAX_TTL_SECONDS)
  }
})

test('回调令牌：前缀 / 结构 / JSON 非法一律当无效，不抛错', () => {
  const codec = codecAt({ now: 1_700_000_000_000 })
  for (const token of [
    '',
    'im_abcdef',
    'imcb_',
    'imcb_only-payload',
    'imcb_bm90LWpzb24.signature',
    'imcb_@@@.###'
  ]) {
    const result = codec.verify(token)
    assert.equal(result.ok, false, `${token} 必须无效`)
    if (!result.ok) assert.equal(typeof result.reason, 'string')
  }
})
