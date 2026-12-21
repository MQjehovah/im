import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const { sanitizeIncomingCallInput } = require('../dist/incoming-call.js')

const here = dirname(fileURLToPath(import.meta.url))

test('sanitizeIncomingCallInput：语音/视频来电通过并裁剪姓名', () => {
  assert.deepEqual(sanitizeIncomingCallInput({ callerName: ' 张三 ', mode: 'voice' }), {
    callerName: '张三',
    mode: 'voice'
  })
  assert.deepEqual(sanitizeIncomingCallInput({ callerName: ' 李四 ', mode: 'video' }), {
    callerName: '李四',
    mode: 'video'
  })
})

test('sanitizeIncomingCallInput：空姓名回落「对方」，超长姓名截断到 60 字符', () => {
  assert.deepEqual(sanitizeIncomingCallInput({ callerName: '   ', mode: 'video' }), {
    callerName: '对方',
    mode: 'video'
  })
  assert.deepEqual(sanitizeIncomingCallInput({ callerName: '', mode: 'voice' }), {
    callerName: '对方',
    mode: 'voice'
  })

  const longName = '张'.repeat(61)
  const result = sanitizeIncomingCallInput({ callerName: longName, mode: 'voice' })
  assert.notEqual(result, null)
  assert.equal(result.callerName.length, 60)
  assert.equal(result.callerName, '张'.repeat(60))
  assert.equal(result.mode, 'voice')
})

test('sanitizeIncomingCallInput：忽略未知字段', () => {
  const result = sanitizeIncomingCallInput({
    callerName: ' 王五 ',
    mode: 'voice',
    extra: 'x',
    __proto__: { polluted: true }
  })
  assert.deepEqual(result, { callerName: '王五', mode: 'voice' })
  assert.equal(Object.keys(result).length, 2)
})

test('sanitizeIncomingCallInput：拒绝畸形入参', () => {
  assert.equal(sanitizeIncomingCallInput(null), null)
  assert.equal(sanitizeIncomingCallInput(undefined), null)
  assert.equal(sanitizeIncomingCallInput('x'), null)
  assert.equal(sanitizeIncomingCallInput([]), null)
  assert.equal(sanitizeIncomingCallInput({}), null)
  assert.equal(sanitizeIncomingCallInput({ callerName: 'a', mode: 'audio' }), null)
  assert.equal(sanitizeIncomingCallInput({ callerName: 123, mode: 'voice' }), null)
  assert.equal(sanitizeIncomingCallInput({ callerName: null, mode: 'voice' }), null)
  assert.equal(sanitizeIncomingCallInput({ mode: 'voice' }), null)
})

test('preload 白名单暴露来电相关 API 与 IPC 频道', () => {
  const source = readFileSync(join(here, '..', 'dist', 'preload.js'), 'utf8')
  assert.match(source, /incomingCall\b/)
  assert.match(source, /clearIncomingCall\b/)
  assert.match(source, /im:incoming-call/)
  assert.match(source, /im:clear-incoming-call/)
})
