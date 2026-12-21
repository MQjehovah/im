import { Redis } from 'ioredis'
import type { ConversationRepo, GroupRepo } from '../repos/types.ts'

/** 单次订阅的可选钩子 */
export interface SubscribeHooks {
  /**
   * 该频道的 `SUBSCRIBE` 命令失败时回调（典型场景：Redis 抖动，命令直接失败）。
   * 总线不会自动重试已失败的频道：连接层应据此主动断开，让客户端重连后重新订阅。
   */
  onSubscribeError?: (error: unknown) => void
}

/**
 * 进程间实时推送总线。
 *
 * 频道按用户划分（`${prefix}user:${userId}`）：任何实例把事件发给某个用户，
 * 该用户在所有实例上的 WS 连接都能收到。进程内不保存会话状态，
 * 所以多实例部署不需要粘性会话，也不需要额外的路由表。
 */
export interface Bus {
  /** 向某个用户的频道发布一条事件；Redis 不可用时抛错，由调用方告警 */
  publish(userId: string, payload: unknown): Promise<void>
  /**
   * 订阅某个用户的频道。
   * 返回退订函数：必须在连接关闭时调用，否则频道订阅会一直留在 Redis 连接上。
   */
  subscribe(
    userId: string,
    handler: (payload: unknown) => void,
    hooks?: SubscribeHooks
  ): () => Promise<void> | void
  /**
   * 注册「总线不可用」监听（连续发布失败或订阅失败）。
   * 连接层收到后必须主动关闭全部 WS 连接，让客户端走重连 + 补拉，
   * 而不是留下「看似在线、实际收不到消息」的 socket。
   * 返回注销函数。
   */
  onUnavailable(listener: (error: unknown) => void): () => void
  /** 关闭底层连接；重复调用安全 */
  close(): Promise<void>
}

/** 测试用总线替身：内存里完成 pub/sub，并记录每次发布/订阅，绝不连网络 */
export type BusStub = Bus & {
  /** 按调用顺序记录的发布事件 */
  published: Array<{ userId: string; payload: unknown }>
  /** 按调用顺序记录成功订阅的用户 id（多标签页会出现多次） */
  subscribed: string[]
  /** 按调用顺序记录退订的用户 id */
  unsubscribes: string[]
  /** 是否已关闭（只读用途） */
  closed: boolean
  /** 测试用：手动模拟「总线不可用」信号，验证 WS 层会主动关闭全部连接 */
  triggerUnavailable: (error?: unknown) => void
}

/**
 * 频道名：`${prefix}user:${userId}`。
 * 前缀由部署配置提供（默认 `im:`），因为该 Redis 实例与其他应用共用。
 */
export function userChannel(prefix: string, userId: string): string {
  return `${prefix}user:${userId}`
}

/** 连接角色：发布连接与订阅连接的重试策略不同，工厂按角色创建 */
export type RedisRole = 'publisher' | 'subscriber'

/**
 * `createBus` 用到的最小 ioredis 能力子集。
 * 单独抽象出来是为了让引用计数、命令顺序这些核心逻辑能用假实现做单测，不必连真 Redis。
 */
export interface RedisLike {
  readonly status: string
  on(event: 'error', listener: (error: Error) => void): unknown
  on(event: 'ready', listener: () => void): unknown
  on(event: 'message', listener: (channel: string, message: string) => void): unknown
  publish(channel: string, message: string): Promise<unknown>
  subscribe(channel: string): Promise<unknown>
  unsubscribe(channel: string): Promise<unknown>
  quit(): Promise<unknown>
  disconnect(): void
}

/** 默认客户端工厂：按角色给出不同的重试策略，其余行为交给 ioredis 默认值 */
function createRedisClient(url: string, role: RedisRole): RedisLike {
  if (role === 'publisher') {
    return new Redis(url, {
      // 命令不进离线队列：Redis 不可用时 publish 立即失败，而不是把发消息的请求拖住几秒
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      connectTimeout: 3000,
      // 后台一直重连（间隔上限 3 秒），Redis 恢复后无需重启服务
      retryStrategy: (attempt) => Math.min(attempt * 200, 3000)
    })
  }
  return new Redis(url, {
    // 订阅连接上的命令重连期间不设上限：断线只是延迟，不应该把订阅命令整体失败掉
    maxRetriesPerRequest: null,
    connectTimeout: 3000,
    retryStrategy: (attempt) => Math.min(attempt * 200, 3000)
  })
}

/** 单个频道上的订阅者集合；handler 是同步回调，只往本进程的 socket 写数据 */
interface ChannelState {
  handlers: Set<(payload: unknown) => void>
  /** 每个 handler 对应的订阅失败回调（连接层据此断开单个 socket） */
  subscribeErrors: Map<(payload: unknown) => void, (error: unknown) => void>
  /** 是否已经把 subscribe 命令排进操作队列（避免重复订阅同一频道） */
  subscribeQueued: boolean
}

/** 把客户端关掉：优先优雅 quit，失败再强制断开，绝不把关闭错误抛给调用方 */
async function quitQuietly(client: RedisLike): Promise<void> {
  try {
    await client.quit()
  } catch {
    client.disconnect()
  }
}

/**
 * 创建真实总线。
 *
 * 用两条连接：
 * - 发布连接启动即连，`enableOfflineQueue: false` 让 Redis 抖动时 publish 立刻失败
 *   （消息已经落库，HTTP 仍然返回 200，只丢一条实时事件，由重连补拉兜底）；
 * - 订阅连接按需创建，`maxRetriesPerRequest: null` 配合 ioredis 的自动重订阅，
 *   断线重连后频道订阅不会丢。
 */
export function createBus(p: {
  url: string
  prefix: string
  /** 连接级异常（重连失败、消息解析失败等）；由调用方接入日志，默认忽略 */
  onError?: (error: unknown) => void
  /**
   * 客户端工厂。默认按角色创建 ioredis 连接；测试注入假实现即可覆盖
   * 「多标签页不误退订 / 全断开才真退订 / 退订后立刻重订阅」等命令顺序逻辑。
   */
  createClient?: (url: string, role: RedisRole) => RedisLike
}): Bus {
  const onError = (error: unknown): void => {
    p.onError?.(error)
  }
  const createClient = p.createClient ?? createRedisClient

  let publisher: RedisLike | undefined
  let subscriber: RedisLike | undefined
  let closed = false
  let publisherErrorLogged = false

  /** 连续发布失败达到该次数才判定「总线不可用」，避免单次抖动把所有连接踢下线 */
  const PUBLISH_FAILURE_THRESHOLD = 3
  let publishFailures = 0
  /** 一次故障期内只通知一次，Redis 长时间不可用时不能刷屏 */
  let unavailableNotified = false
  const unavailableListeners = new Set<(error: unknown) => void>()

  function notifyUnavailable(error: unknown): void {
    if (unavailableNotified) return
    unavailableNotified = true
    for (const listener of unavailableListeners) {
      try {
        listener(error)
      } catch (listenerError) {
        // 监听器自身抛错不能吞掉总线，也不能让异常传回发布方
        onError(listenerError)
      }
    }
  }

  function markAvailable(): void {
    publishFailures = 0
    unavailableNotified = false
  }

  function markPublishFailure(error: unknown): void {
    publishFailures += 1
    if (publishFailures >= PUBLISH_FAILURE_THRESHOLD) notifyUnavailable(error)
  }

  // 频道 → 订阅者；用一条订阅连接承载所有频道，连接数不随在线人数翻倍
  const channels = new Map<string, ChannelState>()
  // Redis 频道操作串行化：订阅/退订交替时保证命令顺序与本地状态一致，
  // 否则「刚退订又订阅同一用户」可能以退订收尾，导致该用户静默收不到消息
  let operationQueue: Promise<unknown> = Promise.resolve()

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = operationQueue.then(task, task)
    operationQueue = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  function ensurePublisher(): RedisLike {
    if (publisher !== undefined) return publisher
    const client = createClient(p.url, 'publisher')
    client.on('error', (error) => {
      // ioredis 的 error 事件必须有人监听，否则会变成未捕获异常把进程带崩
      onError(error)
    })
    publisher = client
    return client
  }

  function ensureSubscriber(): RedisLike {
    if (subscriber !== undefined) return subscriber
    const client = createClient(p.url, 'subscriber')
    client.on('error', (error) => onError(error))
    client.on('message', (channel, raw) => {
      const state = channels.get(channel)
      if (state === undefined) return
      let payload: unknown
      try {
        payload = JSON.parse(raw)
      } catch (error) {
        // 别的应用也在这个 Redis 上：频道前缀已隔离，解析失败只可能是我们写坏了，
        // 记一条告警即可，绝不能让单个坏消息打断整条连接
        onError(error)
        return
      }
      for (const handler of state.handlers) {
        try {
          handler(payload)
        } catch (error) {
          // 单个 socket 写失败不影响同频道的其他标签页
          onError(error)
        }
      }
    })
    subscriber = client
    return client
  }

  /** 没有任何频道的订阅者时释放订阅连接，避免长期运行后连接只增不减 */
  async function releaseSubscriberIfIdle(): Promise<void> {
    if (channels.size > 0) return
    const client = subscriber
    if (client === undefined) return
    subscriber = undefined
    await quitQuietly(client)
  }

  // 发布连接启动即建立：等到第一条消息才连的话，那条消息会因「连接未就绪」被丢掉
  ensurePublisher().on('ready', () => {
    publisherErrorLogged = false
    // 重新连上即解除「不可用」锁：之后再次连续失败时还能再通知一次
    markAvailable()
  })

  return {
    async publish(userId: string, payload: unknown): Promise<void> {
      if (closed) throw new Error('实时总线已关闭')
      // 先序列化再发布：payload 不可序列化是调用方的 bug，不该计入 Redis 故障
      const message = JSON.stringify(payload)
      const client = ensurePublisher()
      try {
        if (client.status !== 'ready') {
          // 只告警一次，避免 Redis 长时间不可用时日志被刷爆
          if (!publisherErrorLogged) {
            publisherErrorLogged = true
            onError(new Error(`Redis 发布连接未就绪（${client.status}），本次实时推送已跳过`))
          }
          throw new Error('Redis 未连接，实时推送已跳过')
        }
        await client.publish(userChannel(p.prefix, userId), message)
        markAvailable()
      } catch (error) {
        markPublishFailure(error)
        throw error
      }
    },

    subscribe(
      userId: string,
      handler: (payload: unknown) => void,
      hooks?: SubscribeHooks
    ): () => Promise<void> | void {
      if (closed) throw new Error('实时总线已关闭')
      const channel = userChannel(p.prefix, userId)
      const client = ensureSubscriber()

      let state = channels.get(channel)
      if (state === undefined) {
        state = { handlers: new Set(), subscribeErrors: new Map(), subscribeQueued: false }
        channels.set(channel, state)
      }
      state.handlers.add(handler)
      if (hooks?.onSubscribeError !== undefined) {
        state.subscribeErrors.set(handler, hooks.onSubscribeError)
      }

      const subscribedState = state

      // SUBSCRIBE 失败必须复位 subscribeQueued 并通知连接层：
      // 否则该频道会在本地状态里「已订阅」，进程再也不重试，这个 socket 整个生命周期都收不到消息。
      if (!subscribedState.subscribeQueued) {
        subscribedState.subscribeQueued = true
        void enqueue(() => client.subscribe(channel)).catch((error: unknown) => {
          // 频道可能已经没人订阅（socket 在这期间断开）：只记错误，不再打扰已离开的 handler
          if (channels.get(channel) !== subscribedState) {
            onError(error)
            return
          }
          subscribedState.subscribeQueued = false
          notifyUnavailable(error)
          for (const notify of subscribedState.subscribeErrors.values()) {
            try {
              notify(error)
            } catch (notifyError) {
              onError(notifyError)
            }
          }
          onError(error)
        })
      }

      return async (): Promise<void> => {
        await enqueue(async () => {
          subscribedState.handlers.delete(handler)
          subscribedState.subscribeErrors.delete(handler)
          if (subscribedState.handlers.size > 0) return
          // 退订执行时可能已经有新连接接管了同一频道：那种情况下不能退订
          if (channels.get(channel) !== subscribedState) return
          channels.delete(channel)
          try {
            await client.unsubscribe(channel)
          } catch (error) {
            onError(error)
          }
          await releaseSubscriberIfIdle()
        })
      }
    },

    onUnavailable(listener: (error: unknown) => void): () => void {
      unavailableListeners.add(listener)
      return (): void => {
        unavailableListeners.delete(listener)
      }
    },

    async close(): Promise<void> {
      if (closed) return
      closed = true
      channels.clear()
      unavailableListeners.clear()
      const pub = publisher
      const sub = subscriber
      publisher = undefined
      subscriber = undefined
      await Promise.all([
        pub === undefined ? undefined : quitQuietly(pub),
        sub === undefined ? undefined : quitQuietly(sub)
      ])
    }
  }
}

/**
 * 测试用总线替身：不连 Redis，`publish` 立即同步派发给本进程内的订阅者，
 * 行为与真实总线在单实例下等价（事件按调用顺序到达）。
 */
export function createBusStub(): BusStub {
  const handlers = new Map<string, Set<(payload: unknown) => void>>()
  const unavailableListeners = new Set<(error: unknown) => void>()
  const stub: BusStub = {
    published: [],
    subscribed: [],
    unsubscribes: [],
    closed: false,

    async publish(userId: string, payload: unknown): Promise<void> {
      if (stub.closed) throw new Error('实时总线已关闭')
      stub.published.push({ userId, payload })
      for (const handler of handlers.get(userId) ?? []) {
        handler(payload)
      }
    },

    subscribe(
      userId: string,
      handler: (payload: unknown) => void,
      _hooks?: SubscribeHooks
    ): () => Promise<void> {
      let set = handlers.get(userId)
      if (set === undefined) {
        set = new Set()
        handlers.set(userId, set)
      }
      set.add(handler)
      stub.subscribed.push(userId)
      return async (): Promise<void> => {
        set.delete(handler)
        stub.unsubscribes.push(userId)
      }
    },

    onUnavailable(listener: (error: unknown) => void): () => void {
      unavailableListeners.add(listener)
      return (): void => {
        unavailableListeners.delete(listener)
      }
    },

    triggerUnavailable(error: unknown = new Error('总线不可用')): void {
      for (const listener of unavailableListeners) listener(error)
    },

    async close(): Promise<void> {
      stub.closed = true
      handlers.clear()
      unavailableListeners.clear()
    }
  }
  return stub
}

/**
 * `read` 事件的成员数上限（设计文档 §5.18）。
 *
 * 群越大，已读回执的扇出越不成比例：500 人的群只要有 20 个人点开消息，
 * 每条消息就会产生 20 × 500 = 1 万次 publish/分钟，而它展示的只是一个「已读」标记。
 * 因此超过该人数就干脆不广播 `read`，客户端靠重连补拉/下次拉历史自己纠正；
 * `message` 事件不受此限制——消息必须实时到达。
 */
export const READ_FANOUT_MEMBER_LIMIT = 100

/** `publishToMembers` 的发布选项 */
export interface PublishToMembersOptions {
  /**
   * 是否按群规模抑制 `read` 事件（见 `READ_FANOUT_MEMBER_LIMIT`）。
   * 只有已读钩子会打开它；message 等事件必须始终广播，所以默认关闭。
   */
  suppressReadForLargeGroups?: boolean
}

/**
 * 把事件发给会话的全部成员。
 *
 * 先查成员再从各自的用户频道发布：非成员没有频道订阅，天然收不到；
 * 这里绝不做「广播给所有人再由客户端过滤」——那样任何客户端都能收到别人的消息。
 *
 * 某个用户发布失败不连累其他成员，但会把第一个错误抛给调用方（HTTP 钩子会记警告）。
 */
export async function publishToMembers(
  p: { conversations: ConversationRepo; groups: GroupRepo; bus: Bus },
  conversationId: string,
  payload: unknown,
  options: PublishToMembersOptions = {}
): Promise<void> {
  if (options.suppressReadForLargeGroups === true) {
    // 先 count 再决定要不要取 memberIds：被抑制时省掉一次几百行的成员查询
    const memberCount = await p.groups.countMembers(conversationId)
    if (memberCount > READ_FANOUT_MEMBER_LIMIT) return
  }

  const memberIds = await p.conversations.memberIds(conversationId)
  const results = await Promise.allSettled(
    memberIds.map((userId) => p.bus.publish(userId, payload))
  )
  const failure = results.find(
    (result): result is PromiseRejectedResult => result.status === 'rejected'
  )
  if (failure !== undefined) {
    throw failure.reason
  }
}
