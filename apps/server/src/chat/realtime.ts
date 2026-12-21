import type { FastifyInstance, FastifyRequest } from 'fastify'
import fastifyWebsocket from '@fastify/websocket'
import { SESSION_COOKIE_NAME, resolveSessionAuth } from '../auth/session.ts'
import type { Repos } from '../repos/types.ts'
import type { Bus } from './bus.ts'
import type { PresenceRegistry } from './presenceRegistry.ts'
import { createTypingBroadcaster, parseTypingFrame } from './typing.ts'

/** ws 的 readyState：1 = OPEN（避免为这一个常量把 `ws` 变成运行期依赖） */
const WS_OPEN = 1

/** 我们只收 ping/pong/close 等控制帧，不收业务数据；上限设小一点，避免被塞百兆帧 */
const MAX_PAYLOAD_BYTES = 64 * 1024

/** 默认心跳间隔：30 秒重校验一次会话，停用/过期最多延迟这么久就断 */
const DEFAULT_HEARTBEAT_MS = 30_000

/**
 * 连接层用到的最小 socket 形状。
 * 只需要「问状态」和「关连接」，不必为类型把 `ws` 提升成运行期依赖。
 */
interface WsConnection {
  readonly readyState: number
  close(code?: number, reason?: string): void
}

/**
 * 计算本次握手允许的 Origin 集合。
 * 显式配置（PUBLIC_ORIGIN）优先；未配置时按本请求的 Host 推导同源——
 * 现有部署都是「页面与 /ws 同端口」，这样不需要额外配置也不会放过跨站页面。
 */
function allowedOrigins(publicOrigin: string | null, request: FastifyRequest): Set<string> {
  if (publicOrigin !== null) {
    return new Set(publicOrigin.split(','))
  }
  const host = request.headers.host
  if (host === undefined) return new Set()
  try {
    return new Set([new URL(`${request.protocol}://${host}`).origin])
  } catch {
    return new Set()
  }
}

/**
 * 判断握手 Origin 是否在白名单内。
 *
 * WebSocket 不受同源策略约束：恶意页面可以 `new WebSocket('ws://内网地址/ws')`
 * 并带上受害者的 cookie（一旦 cookie 改成 SameSite=None，Lax 提供的保护就消失了）。
 * 因此 Origin 必须是明确的同源值；缺失（非浏览器客户端）默认拒绝，
 * 本期内网客户端都是浏览器，真有非浏览器客户端需求时再显式配置。
 */
function isOriginAllowed(origin: string | undefined, allowed: Set<string>): boolean {
  if (origin === undefined) return false
  try {
    return allowed.has(new URL(origin).origin)
  } catch {
    return false
  }
}

/**
 * 注册 HTTP 升级端点 `GET /ws`。
 *
 * 鉴权不在 preHandler 里做：升级请求一旦被插件接管，回复就已经是 101，
 * 只能靠关闭帧表达「拒绝」。先校验 Origin（CSWSH 防线），再复用
 * `resolveSessionAuth`（与 HTTP 完全同一套查找 + `status === 'active'` 判断），
 * 任一失败都用 1008 关闭，并且**不订阅任何频道**。
 *
 * 连接建立后仍按 `heartbeatMs` 重校验：会话过期、被登出、账号被停用都要立刻断开，
 * 不能只靠握手时那一次判断——否则一条已建立的 socket 可以一直收消息到进程重启。
 *
 * 总线故障（连续发布失败 / 订阅失败）时关闭全部连接：客户端会退避重连并两段式补拉，
 * 这样 Redis 停机期间漏掉的实时事件仍能补齐，而不是「socket 假装在线、消息永远缺失」。
 *
 * 事件格式（服务端 → 客户端）：
 * - `{ type: 'message', conversationId, message }`
 * - `{ type: 'read', conversationId, userId, lastReadSeq }`
 * - `{ type: 'message_revoked', conversationId, messageId, seq }`
 */
export function registerRealtime(
  app: FastifyInstance,
  p: {
    repos: Repos
    bus: Bus
    heartbeatMs?: number
    publicOrigin?: string | null
    presence?: PresenceRegistry
  }
): void {
  const heartbeatMs = p.heartbeatMs ?? DEFAULT_HEARTBEAT_MS
  const publicOrigin = p.publicOrigin ?? null

  /**
   * 「正在输入」广播器：整个进程共用一份节流表。
   * 同一用户开多个标签页时，每个连接都会收到同一条输入事件，
   * 共享节流表保证 3 秒内只向会话成员 fan-out 一次。
   */
  const typing = createTypingBroadcaster({
    conversations: p.repos.conversations,
    bus: p.bus
  })

  // 当前进程内全部已升级的连接：总线不可用时统一关闭，让它们各自重连
  const connections = new Set<WsConnection>()

  const offUnavailable = p.bus.onUnavailable((error) => {
    app.log.warn({ err: error }, '实时总线不可用，关闭全部 WS 连接等待客户端重连')
    for (const connection of connections) {
      try {
        connection.close(1011, '实时通道不可用')
      } catch {
        // 关一个已经断开的 socket 失败不影响其他连接
      }
    }
  })
  app.addHook('onClose', async () => {
    offUnavailable()
  })

  app.register(fastifyWebsocket, { options: { maxPayload: MAX_PAYLOAD_BYTES } })

  // 路由必须注册在 websocket 插件的子作用域里，插件才会接管 upgrade
  app.register(async (instance) => {
    instance.get('/ws', { websocket: true }, (socket, request) => {
      let unsubscribe: (() => Promise<void> | void) | undefined
      let heartbeat: NodeJS.Timeout | undefined
      let cleaned = false
      // 数据库慢时避免心跳叠加：上一轮没结束就跳过这一轮
      let checking = false
      // 只有鉴权成功且连接仍打开后才计入在线；cleanup 时据此只 disconnect 一次
      let trackedUserId: string | undefined

      connections.add(socket)

      /**
       * 连接结束时的清理：必须退订 + 清定时器，否则 Redis 频道订阅和 timer 会泄漏。
       * 已计入在线的连接同步释放在线计数；鉴权失败/建连期间已关闭的连接不会计数。
       */
      const cleanup = (): void => {
        if (cleaned) return
        cleaned = true
        connections.delete(socket)
        if (heartbeat !== undefined) {
          clearInterval(heartbeat)
          heartbeat = undefined
        }
        if (trackedUserId !== undefined) {
          p.presence?.disconnect(trackedUserId)
          trackedUserId = undefined
        }
        const fn = unsubscribe
        unsubscribe = undefined
        if (fn === undefined) return
        void Promise.resolve()
          .then(fn)
          .catch((error: unknown) => {
            request.log.warn({ err: error }, 'WS 订阅清理失败')
          })
      }

      socket.on('close', cleanup)
      socket.on('error', (error) => {
        request.log.warn({ err: error }, 'WS 连接异常')
        cleanup()
      })

      void (async () => {
        // CSWSH 防线：Origin 必须在鉴权之前校验，不匹配的连接连 cookie 都不查
        const origin = request.headers.origin
        const allowed = allowedOrigins(publicOrigin, request)
        if (!isOriginAllowed(origin, allowed)) {
          if (origin === undefined) {
            request.log.warn(
              { host: request.headers.host },
              'WS 握手缺少 Origin，按策略拒绝（非浏览器客户端需显式配置 PUBLIC_ORIGIN）'
            )
          } else {
            request.log.warn({ origin, allowed: [...allowed] }, 'WS 握手 Origin 不匹配，已拒绝')
          }
          socket.close(1008, '未登录')
          return
        }

        // 握手请求仍然是普通 Fastify 请求，cookie 由 @fastify/cookie 的解析器处理
        const cookies = app.parseCookie(request.headers.cookie ?? '')
        const token = cookies[SESSION_COOKIE_NAME]
        const auth = await resolveSessionAuth(p.repos, token)

        if (!auth.ok) {
          // 不区分「无会话」与「账号停用」：关闭帧对所有拒绝场景保持一致，少泄露一点状态
          socket.close(1008, '未登录')
          return
        }
        // 查库期间客户端可能已经断开：这时再订阅就永远没人退订
        if (socket.readyState !== WS_OPEN) return

        // 鉴权通过且连接仍打开才计入在线；cleanup 负责释放，失败/提前关闭的连接不计数
        if (p.presence !== undefined) {
          p.presence.connect(auth.user.id)
          trackedUserId = auth.user.id
        }

        // 连接期间定期重校验：停用账号 / 会话过期必须在下一个心跳内断开
        heartbeat = setInterval(() => {
          if (checking || cleaned) return
          checking = true
          void resolveSessionAuth(p.repos, token)
            .then((latest) => {
              if (latest.ok) return
              socket.close(1008, '会话已失效')
            })
            .catch((error: unknown) => {
              // 查库失败不等于会话失效：跳过本轮，避免数据库抖动把所有连接踢下线
              request.log.warn({ err: error }, 'WS 心跳校验失败')
            })
            .finally(() => {
              checking = false
            })
        }, heartbeatMs)
        // 心跳不应成为进程退出的最后一道阻碍；连接断开时仍会 clearInterval
        heartbeat.unref()

        /**
         * 客户端唯一的入站业务帧：`{ type: 'typing', conversationId }`。
         * 解析失败/未知类型静默丢弃（不断连）；成员校验与节流都在广播器里完成。
         */
        socket.on('message', (data) => {
          if (cleaned || socket.readyState !== WS_OPEN) return
          const frame = parseTypingFrame(data)
          if (frame === null) return
          void typing
            .broadcast({
              conversationId: frame.conversationId,
              userId: auth.user.id,
              name: auth.user.name
            })
            .catch((error: unknown) => {
              // 实时状态丢一条不影响聊天；下一次输入还会再发
              request.log.warn({ err: error }, 'typing 广播失败')
            })
        })

        unsubscribe = p.bus.subscribe(
          auth.user.id,
          (payload) => {
            if (socket.readyState !== WS_OPEN) return
            try {
              socket.send(JSON.stringify(payload))
            } catch (error) {
              // 单个 socket 写失败不抛出：close 事件会触发清理
              request.log.warn({ err: error }, 'WS 推送失败')
            }
          },
          {
            // 这个频道订阅失败时连接收不到任何事件：关掉让客户端重连后重新订阅
            onSubscribeError: (error) => {
              request.log.warn({ err: error }, 'WS 频道订阅失败')
              socket.close(1011, '实时通道不可用')
            }
          }
        )
      })().catch((error: unknown) => {
        // 总线故障等异常：关掉连接让客户端走重连，而不是留下一个「看似在线、实际收不到」的 socket
        request.log.warn({ err: error }, 'WS 连接建立失败')
        socket.close(1011, '实时通道不可用')
      })
    })
  })
}
