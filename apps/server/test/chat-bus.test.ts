import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createBus, type Bus, type RedisLike, type RedisRole } from '../src/chat/bus.ts'

// 总线核心逻辑单测：用假 client 覆盖「多标签页不误退订 / 全断开才真退订 /
// 退订后立刻重订阅仍在线」等命令顺序问题，全程不连 Redis。

/** 假 ioredis：记录命令、维护订阅集合，并可手动投递消息 */
class FakeRedis implements RedisLike {
  status = 'ready'
  readonly role: RedisRole
  readonly calls: string[] = []
  readonly subscriptions = new Set<string>()
  readonly published: Array<{ channel: string; message: string }> = []
  /** 置 true 后下一次 SUBSCRIBE 失败（模拟 Redis 抖动时命令直接报错） */
  failNextSubscribe = false
  /** 置 true 后 publish 抛错（模拟发布连接已断但 status 未及时更新） */
  failPublish = false
  private readonly errorListeners: Array<(error: Error) => void> = []
  private readonly readyListeners: Array<() => void> = []
  private readonly messageListeners: Array<(channel: string, message: string) => void> = []

  constructor(role: RedisRole) {
    this.role = role
  }

  on(event: 'error', listener: (error: Error) => void): this
  on(event: 'ready', listener: () => void): this
  on(event: 'message', listener: (channel: string, message: string) => void): this
  on(
    event: 'error' | 'ready' | 'message',
    listener:
      | ((error: Error) => void)
      | (() => void)
      | ((channel: string, message: string) => void)
  ): this {
    if (event === 'error') this.errorListeners.push(listener as (error: Error) => void)
    else if (event === 'ready') this.readyListeners.push(listener as () => void)
    else this.messageListeners.push(listener as (channel: string, message: string) => void)
    return this
  }

  async publish(channel: string, message: string): Promise<number> {
    this.calls.push(`publish ${channel}`)
    if (this.failPublish) throw new Error('发布失败')
    this.published.push({ channel, message })
    return 1
  }

  async subscribe(channel: string): Promise<number> {
    this.calls.push(`subscribe ${channel}`)
    if (this.failNextSubscribe) {
      this.failNextSubscribe = false
      throw new Error('SUBSCRIBE 失败')
    }
    this.subscriptions.add(channel)
    return 1
  }

  async unsubscribe(channel: string): Promise<number> {
    this.calls.push(`unsubscribe ${channel}`)
    this.subscriptions.delete(channel)
    return 1
  }

  async quit(): Promise<string> {
    this.calls.push('quit')
    this.status = 'end'
    return 'OK'
  }

  disconnect(): void {
    this.calls.push('disconnect')
    this.status = 'end'
  }

  emitReady(): void {
    for (const listener of this.readyListeners) listener()
  }

  emitMessage(channel: string, message: string): void {
    for (const listener of this.messageListeners) listener(channel, message)
  }
}

interface FakeBusHarness {
  bus: Bus
  clients: FakeRedis[]
  errors: unknown[]
  publisher: () => FakeRedis
  subscriber: () => FakeRedis
}

function createFakeBus(options: { onClient?: (client: FakeRedis) => void } = {}): FakeBusHarness {
  const clients: FakeRedis[] = []
  const errors: unknown[] = []
  const bus = createBus({
    url: 'redis://127.0.0.1:6379/0',
    prefix: 'im:',
    onError: (error) => errors.push(error),
    createClient: (_url, role) => {
      const client = new FakeRedis(role)
      options.onClient?.(client)
      clients.push(client)
      return client
    }
  })

  const pick = (role: RedisRole): FakeRedis => {
    const client = clients.find((item) => item.role === role)
    if (client === undefined) throw new Error(`还没有创建 ${role} 连接`)
    return client
  }

  return { bus, clients, errors, publisher: () => pick('publisher'), subscriber: () => pick('subscriber') }
}

/** 等排队中的订阅/退订命令跑完：这些操作刻意不暴露 Promise，测试用宏任务让位 */
async function flush(): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

test('同一频道只在第一次订阅时发送 SUBSCRIBE', async () => {
  const h = createFakeBus()
  try {
    const off1 = h.bus.subscribe('u1', () => undefined)
    const off2 = h.bus.subscribe('u1', () => undefined)
    await flush()

    const sub = h.subscriber()
    assert.deepEqual(
      sub.calls.filter((call) => call.startsWith('subscribe ')),
      ['subscribe im:user:u1'],
      '同用户多标签页复用同一频道，不能重复订阅'
    )

    await off1()
    await off2()
  } finally {
    await h.bus.close()
  }
})

test('一个标签页退订后频道仍在，不发 UNSUBSCRIBE，另一个标签页继续收消息', async () => {
  const h = createFakeBus()
  try {
    const first: unknown[] = []
    const second: unknown[] = []
    const off1 = h.bus.subscribe('u1', (payload) => first.push(payload))
    const off2 = h.bus.subscribe('u1', (payload) => second.push(payload))
    await flush()

    await off1()
    await flush()

    const sub = h.subscriber()
    assert.equal(
      sub.calls.some((call) => call.startsWith('unsubscribe ')),
      false,
      '还有活着的订阅者时不能退订频道'
    )
    assert.ok(sub.subscriptions.has('im:user:u1'))

    sub.emitMessage('im:user:u1', JSON.stringify({ type: 'message', seq: 1 }))
    assert.deepEqual(first, [], '已断开的标签页不再收到')
    assert.deepEqual(second, [{ type: 'message', seq: 1 }], '仍在线的标签页必须收到')

    await off2()
  } finally {
    await h.bus.close()
  }
})

test('最后一个标签页退订才 UNSUBSCRIBE，并释放订阅连接', async () => {
  const h = createFakeBus()
  try {
    const off1 = h.bus.subscribe('u1', () => undefined)
    const off2 = h.bus.subscribe('u1', () => undefined)
    await flush()

    const sub = h.subscriber()
    await off1()
    await off2()
    await flush()

    assert.deepEqual(
      sub.calls.filter((call) => call.startsWith('unsubscribe ')),
      ['unsubscribe im:user:u1']
    )
    assert.equal(sub.subscriptions.size, 0)
    assert.ok(sub.calls.includes('quit'), '没有任何频道时应释放订阅连接')
    assert.equal(sub.status, 'end')
  } finally {
    await h.bus.close()
  }
})

test('退订后立刻重订阅：无论命令先后，最终仍处于订阅态且消息可达', async () => {
  const h = createFakeBus()
  try {
    const received: unknown[] = []
    const off1 = h.bus.subscribe('u1', (payload) => received.push(payload))
    await flush()

    // 不 await：模拟「断开事件与重连几乎同时发生」，订阅/退订命令在队列里交替
    const pendingUnsubscribe = off1()
    const off2 = h.bus.subscribe('u1', (payload) => received.push(payload))
    await pendingUnsubscribe
    await flush()

    const sub = h.subscriber()
    assert.ok(sub.subscriptions.has('im:user:u1'), '重连后的频道必须仍然订阅着')
    sub.emitMessage('im:user:u1', JSON.stringify({ seq: 2 }))
    assert.deepEqual(received, [{ seq: 2 }], '重连后的标签页必须能收到消息')

    await off2()
  } finally {
    await h.bus.close()
  }
})

test('消息按频道派发：坏 JSON 与单个 handler 抛错都不影响其他订阅者', async () => {
  const h = createFakeBus()
  try {
    const received: unknown[] = []
    h.bus.subscribe('u1', () => {
      throw new Error('这个 socket 写失败了')
    })
    h.bus.subscribe('u1', (payload) => received.push(payload))
    await flush()

    const sub = h.subscriber()
    sub.emitMessage('im:user:u1', JSON.stringify({ seq: 3 }))
    sub.emitMessage('im:user:u1', '{ 坏掉的 JSON')
    // 别的用户频道不应被派发到 u1 的 handler
    sub.emitMessage('im:user:u2', JSON.stringify({ seq: 99 }))

    assert.deepEqual(received, [{ seq: 3 }])
    assert.equal(h.errors.length, 2, 'handler 抛错与坏 JSON 各记一次告警')
  } finally {
    await h.bus.close()
  }
})

test('发布连接未就绪时 publish 立即失败，不发命令（不拖住 HTTP）', async () => {
  const h = createFakeBus()
  try {
    const pub = h.publisher()
    pub.status = 'connecting'

    await assert.rejects(h.bus.publish('u1', { seq: 1 }), /未连接/)
    assert.deepEqual(
      pub.calls.filter((call) => call.startsWith('publish ')),
      [],
      '连接没就绪时不能把命令塞进队列等几秒'
    )
    assert.equal(h.errors.length, 1, '未就绪应告警一次')
  } finally {
    await h.bus.close()
  }
})

test('SUBSCRIBE 失败：通知该频道的 onSubscribeError、复位后能重试、并触发 onUnavailable', async () => {
  const h = createFakeBus({
    onClient: (client) => {
      if (client.role === 'subscriber') client.failNextSubscribe = true
    }
  })
  const unavailable: unknown[] = []
  h.bus.onUnavailable((error) => unavailable.push(error))
  try {
    const errors: unknown[] = []
    const off1 = h.bus.subscribe('u1', () => undefined, {
      onSubscribeError: (error) => errors.push(error)
    })
    await flush()

    const sub = h.subscriber()
    assert.equal(errors.length, 1, '订阅失败必须通知该频道的连接层')
    assert.equal(String(errors[0]), 'Error: SUBSCRIBE 失败')
    assert.equal(unavailable.length, 1, '订阅失败同样属于总线不可用')
    assert.equal(sub.subscriptions.has('im:user:u1'), false, '失败的订阅不能留在本地订阅状态里')

    // 第二次订阅必须真的重新发 SUBSCRIBE（复位 subscribeQueued）
    const off2 = h.bus.subscribe('u1', () => undefined)
    await flush()
    assert.equal(
      sub.calls.filter((call) => call === 'subscribe im:user:u1').length,
      2,
      '失败后必须重试，不能卡在「已订阅」'
    )
    assert.ok(sub.subscriptions.has('im:user:u1'))

    await off1()
    await off2()
  } finally {
    await h.bus.close()
  }
})

test('连续发布失败达到阈值才通知一次 onUnavailable；恢复后重新计数', async () => {
  const h = createFakeBus()
  const unavailable: unknown[] = []
  h.bus.onUnavailable((error) => unavailable.push(error))
  try {
    const pub = h.publisher()
    pub.failPublish = true
    for (let i = 0; i < 5; i += 1) {
      await assert.rejects(h.bus.publish('u1', { seq: i }))
    }
    assert.equal(unavailable.length, 1, '一次故障期只通知一次，不能刷屏')

    // Redis 恢复：成功发布一次即解锁，之后再次连续失败可以再次通知
    pub.failPublish = false
    await h.bus.publish('u1', { seq: 6 })
    pub.failPublish = true
    for (let i = 0; i < 3; i += 1) {
      await assert.rejects(h.bus.publish('u1', { seq: i }))
    }
    assert.equal(unavailable.length, 2, '恢复后再次连续失败应能再次通知')
  } finally {
    await h.bus.close()
  }
})
