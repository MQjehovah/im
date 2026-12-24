import Fastify, { type FastifyInstance } from 'fastify'
import fastifyCookie from '@fastify/cookie'
import fastifyMultipart from '@fastify/multipart'
import fastifyStatic from '@fastify/static'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { PrismaClient } from '@prisma/client'
import { loadConfig, type Config } from './config.ts'
import {
  buildAuthorizeUrl,
  createJwks,
  createPkce,
  createStateNonce,
  exchangeCode,
  verifyDesktopIdToken,
  verifyIdToken
} from './auth/oidc.ts'
import { registerAuthRoutes, type OidcPort } from './auth/routes.ts'
import { SsoTokenService } from './auth/ssoTokens.ts'
import {
  createBus,
  publishToMembers,
  type Bus,
  type PublishToMembersOptions
} from './chat/bus.ts'
import { createPresenceRegistry } from './chat/presenceRegistry.ts'
import { registerRealtime } from './chat/realtime.ts'
import {
  createMemoryCardActionStore,
  type CardActionDeps,
  type CardActionStore
} from './chat/cardActions.ts'
import { registerChatRoutes, type ChatRouteHooks } from './chat/routes.ts'
import { sweepScheduledAnnouncements } from './chat/announcementHistory.ts'
import { registerGroupRoutes, type GroupRouteHooks } from './chat/groups.routes.ts'
import {
  registerGovernanceRoutes,
  type GovernanceRouteHooks
} from './chat/governance.routes.ts'
import { registerAttachmentRoutes } from './chat/attachments.routes.ts'
import { registerUploadRoutes } from './chat/uploads.routes.ts'
import { registerDirectoryRoutes } from './directory/routes.ts'
import { registerNotificationRoutes } from './me/notification.routes.ts'
import {
  createDefaultPluginRegistry,
  registerImPlugins,
  resolveEnabledPlugins
} from './plugins/registry.ts'
import type { EffectivePresence } from './me/presence.ts'
import { registerPresenceRoutes } from './me/presence.routes.ts'
import { fetchScimUsers } from './directory/scim.ts'
import { syncDirectory, createSerializedSync, type SyncResult } from './directory/sync.ts'
import { createPrismaClient } from './db.ts'
import { createAuditLogger, type AuditLogger } from './audit.ts'
import {
  createRateLimiter,
  createRedisRateLimitStore,
  createRedisSetNxStore,
  type RateLimit
} from './lib/ratelimit.ts'
import { createRedisCardActionStore } from './lib/cardActionStore.ts'
import {
  createCallbackTokenCodec,
  type CallbackTokenCodec
} from './lib/callbackToken.ts'
import { registerAuditRoutes } from './admin/audit.routes.ts'
import { registerAppAdminRoutes } from './admin/apps.routes.ts'
import { registerBotAdminRoutes } from './admin/bots.routes.ts'
import { registerAdminOverviewRoutes } from './admin/overview.routes.ts'
import { registerInboundRoutes } from './inbound/routes.ts'
import { registerAgentToolRoutes } from './agent/routes.ts'
import { registerWorkspaceToolRoutes } from './workspace/routes.ts'
import type { SsoBearerClaims } from './auth/ssoBearer.ts'
import { createCallRtcDeps, createDefaultRtcRegistry, type CallRtcDeps } from './calls/provider.ts'
import { callRoutes } from './calls/routes.ts'
import { sweepExpiredRingingCalls, type CallDeps } from './calls/service.ts'
import {
  createBotRunner,
  createMemoryBotDispatchGate,
  type BotRunner
} from './chat/bots.ts'
import { createPrismaRepos } from './repos/prisma.ts'
import type { Repos } from './repos/types.ts'
import { createObjectStore, type ObjectStore } from './storage/s3.ts'

declare module 'fastify' {
  interface FastifyInstance {
    /** 解析后的运行期配置，供各路由与插件读取。 */
    imConfig: Config
    /** 执行一次全量目录同步；启动流程与 /api/admin/sync 共用同一个入口。 */
    runDirectorySync: (options?: { force?: boolean }) => Promise<SyncResult>
    /**
     * 仓储实例：仅供进程级诊断使用（例如启动后校验管理员白名单是否真的对上了人）。
     * 路由一律通过依赖注入拿仓储，不要从这里取。
     */
    imRepos: Repos
    /**
     * 对象存储实例：仅供启动阶段 ensureBucket() 使用。
     * 路由同样通过依赖注入拿它，不要在这里取。
     */
    imObjectStore: ObjectStore
  }
}

export interface BuildAppOptions {
  /** 配置对象；测试里直接注入，生产由 index.ts 从环境变量解析后传入。 */
  config?: Config
  /** 仓储；测试注入内存 fake，缺省用 Prisma 实现（见下方 onClose 断开连接） */
  repos?: Repos
  /** OIDC 端口；测试注入 fake，缺省用真实实现（JWKS 在此绑定） */
  oidc?: OidcPort
  /** 目录同步动作；测试注入 fake 以免触网，缺省走真实 SCIM 接口 */
  directorySync?: (options?: { force?: boolean }) => Promise<SyncResult>
  /** 聊天实时推送钩子；缺省为空实现（HTTP 照常可用，只是不推事件） */
  chatHooks?: ChatRouteHooks
  /**
   * 实时推送总线；测试注入内存替身（绝不连真 Redis）。
   * 缺省按 `config.redisUrl` 创建真实总线；未配置时既不建连接也不注册 `/ws`。
   */
  bus?: Bus
  /** WS 网关参数；`heartbeatMs` 供测试把心跳间隔调小 */
  realtime?: { heartbeatMs?: number }
  /**
   * 对象存储；测试注入内存替身（绝不连 MinIO）。
   * 缺省按 `config.minio` 创建真实客户端，由 index.ts 在启动阶段 ensureBucket。
   */
  objectStore?: ObjectStore
  /**
   * 限流器；测试注入假实现（绝不连真 Redis）。
   * 缺省按 `config.redisUrl` 建一条**独立**的计数连接；未配置 Redis 时不限流。
   */
  rateLimit?: RateLimit
  /** 审计写入；测试注入替身以便断言或模拟故障。缺省走仓储落库 */
  audit?: AuditLogger
  /**
   * 卡片动作依赖；测试注入假 fetch / 假去重存储（绝不触网、不连 Redis）。
   * 缺省按配置装配：有 REDIS_URL 用 Redis 去重，否则退回进程内去重。
   */
  cardAction?: CardActionDeps
  /**
   * 外部智能体机器人执行器；测试注入假 fetch / 假幂等门（绝不触网）。
   * 缺省按配置装配：webhook 白名单为空时不投递，机器人对消息无副作用。
   */
  bot?: BotRunner
  /**
   * 一次性回调令牌编解码器；测试注入固定时钟，缺省用 SESSION_SECRET 装配。
   */
  callbackTokens?: CallbackTokenCodec
  /**
   * 音视频 RTC 提供方解析器；测试注入假提供方（绝不触网）。
   * 缺省按注册表 + CALLS_PROVIDER 装配：未配置 LIVEKIT_* 时 active 为 null（通话接口 503）。
   */
  rtc?: CallRtcDeps
  /** 后端插件访问上游（RAG/Agent/SSO token）的 fetch 实现；测试可注入替身（绝不触网） */
  upstreamFetch?: typeof fetch
  /** 工作台工具接口的 SSO access_token 校验器；测试可注入替身 */
  verifySsoToken?: (token: string) => Promise<SsoBearerClaims | null>
}

/**
 * 用真实的 OIDC 工具装配端口。
 * JWKS 取键函数在装配时创建一次并复用，避免每次回调都重建远端缓存。
 */
function createDefaultOidcPort(issuer: string): OidcPort {
  const jwks = createJwks(issuer)
  return {
    createPkce,
    createStateNonce,
    buildAuthorizeUrl,
    exchangeCode: (p) => exchangeCode(p),
    verifyIdToken: (p) => verifyIdToken({ ...p, jwks }),
    verifyDesktopIdToken: (p) => verifyDesktopIdToken({ ...p, jwks })
  }
}

/**
 * 把聊天写库成功事件接到实时总线。
 * 事件只发给会话成员（`publishToMembers` 自己查成员），从源头排除越权泄漏。
 * 群成员超过阈值时 `read` 事件不再广播（设计文档 §5.18），`message` 不受影响。
 */
function createBusChatHooks(repos: Repos, bus: Bus | undefined): ChatRouteHooks {
  if (bus === undefined) return {}
  const publish = (
    conversationId: string,
    payload: unknown,
    options?: PublishToMembersOptions
  ): Promise<void> =>
    publishToMembers(
      { conversations: repos.conversations, groups: repos.groups, bus },
      conversationId,
      payload,
      options
    )

  return {
    onMessage: (conversationId, message) =>
      publish(conversationId, { type: 'message', conversationId, message }),
    onRead: (conversationId, userId, lastReadSeq) =>
      publish(
        conversationId,
        { type: 'read', conversationId, userId, lastReadSeq },
        { suppressReadForLargeGroups: true }
      ),
    // 撤回事件只带 messageId 与 seq：客户端按 id 就地替换，不需要再传一遍正文
    onRevoked: (conversationId, messageId, seq) =>
      publish(conversationId, { type: 'message_revoked', conversationId, messageId, seq }),
    // 编辑成功后广播完整消息视图，成员按 id 就地替换正文与 editedAt
    onMessageUpdated: (conversationId, message) =>
      publish(conversationId, { type: 'message_updated', conversationId, message }),
    // 隐藏只影响本人：仅推给当前用户自己的其它设备
    onConversationHidden: (conversationId, userId) =>
      bus.publish(userId, { type: 'conversation_hidden', conversationId }),
    onMessageReactions: (conversationId, messageId, reactions) =>
      publish(conversationId, { type: 'message_reactions', conversationId, messageId, reactions })
  }
}

/**
 * 组织协同（群公告 / 群待办）的实时推送：同样只发给会话成员。
 * 公告带 null 表示已清空；待办事件带完整行，客户端可直接更新/插入。
 */
function createBusGovernanceHooks(
  repos: Repos,
  bus: Bus | undefined
): GovernanceRouteHooks {
  if (bus === undefined) return {}
  const publish = (conversationId: string, payload: unknown): Promise<void> =>
    publishToMembers(
      { conversations: repos.conversations, groups: repos.groups, bus },
      conversationId,
      payload
    )

  return {
    onConversationUpdated: (conversationId, announcement) =>
      publish(conversationId, { type: 'conversation_updated', conversationId, announcement }),
    onTodoUpdated: (conversationId, todo) =>
      publish(conversationId, { type: 'todo_updated', conversationId, todo })
  }
}

/**
 * 群成员变更的实时推送。
 *
 * 与公告的区别：成员变更会改变「谁能收到」，所以顺序很重要——
 * `publishToMembers` 在变更**之后**调用，新成员能收到、被踢的人收不到；
 * 被踢的人由 `extraUserIds` 单独补一份，再收到只发给他的 `conversation_removed`。
 */
function createBusGroupHooks(repos: Repos, bus: Bus | undefined): GroupRouteHooks {
  if (bus === undefined) return {}
  const publishMembers = (conversationId: string, payload: unknown): Promise<void> =>
    publishToMembers(
      { conversations: repos.conversations, groups: repos.groups, bus },
      conversationId,
      payload
    )

  return {
    onMessage: (conversationId, message) =>
      publishMembers(conversationId, { type: 'message', conversationId, message }),
    async onConversationUpdated(conversationId, conversation, extraUserIds = []) {
      const payload = { type: 'conversation_updated', conversationId, conversation }
      await publishMembers(conversationId, payload)
      // 逐个补发而不是 Promise.all：人数通常为 0 或 1，顺序稳定更便于测试断言
      for (const userId of extraUserIds) {
        await bus.publish(userId, payload)
      }
    },
    onConversationRemoved: (conversationId, userId) =>
      bus.publish(userId, { type: 'conversation_removed', conversationId })
  }
}

/**
 * 判断请求是否落在接口命名空间。
 * 用路径前缀精确比较而不是 `includes`：`/apix` 之类不能被当成接口。
 */
function isApiPath(url: string): boolean {
  const path = url.split('?', 1)[0] ?? ''
  return path === '/api' || path.startsWith('/api/')
}

/**
 * 生产环境静态托管：同一端口既提供 `/api/*` 又提供前端产物（单容器部署）。
 *
 * 用 `wildcard: false`：@fastify/static 只为 dist 里真实存在的文件建路由，
 * 其余路径统一落到 notFoundHandler，由这里判断是「SPA 回退」还是「接口 404」。
 */
function registerWebStatic(app: FastifyInstance, webDistDir: string): void {
  const root = resolve(webDistDir)
  const indexHtmlPath = join(root, 'index.html')
  // 缺产物就启动失败：否则容器会出现「健康检查通过、打开页面白屏」，排障成本高得多
  if (!existsSync(indexHtmlPath)) {
    throw new Error(
      `前端产物缺失：${indexHtmlPath}。请先执行 pnpm --filter @im/web build，或用 WEB_DIST_DIR 指定正确目录`
    )
  }
  // 启动时读一次：不影响 dist 更新（部署时会重启容器），但省掉每次回退都读磁盘
  const indexHtml = readFileSync(indexHtmlPath, 'utf8')

  app.register(fastifyStatic, { root, wildcard: false })

  app.setNotFoundHandler((request, reply) => {
    // 接口不存在必须是 404 JSON：回 HTML 会让前端 response.json() 直接抛错，
    // 更糟的是把「接口挂了」伪装成「页面正常」，401/404 的语义全部失真
    if (isApiPath(request.url)) {
      return reply.code(404).send({ error: '接口不存在' })
    }
    // SPA 回退只对 GET/HEAD 生效，其它方法（例如错发到页面路径的 POST）保持 404
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return reply.code(404).send({ error: '页面不存在' })
    }
    return reply.code(200).type('text/html; charset=utf-8').send(indexHtml)
  })
}

/**
 * 机器人回复要调的入站地址：优先用 PUBLIC_ORIGIN 的第一项（生产由 compose 注入，
 * 例如 `https://ai.xzrobot.com`），未配置时回落到本机监听地址。
 * 智能体平台必须能访问这个地址。
 */
function resolveBotReplyEndpoint(config: Config): string {
  const origin = config.publicOrigin?.split(',')[0]?.trim()
  const base =
    origin === undefined || origin === ''
      ? `http://127.0.0.1:${config.port}`
      : origin.replace(/\/+$/, '')
  return `${base}/api/inbound/messages`
}

/**
 * 会议邀请链接前缀：`<对外地址><前端基路径>?call=`。
 * 前端地址取 PUBLIC_ORIGIN 第一项（与机器人回调地址同一套约定），未配置时回落本机监听地址。
 */
function resolveJoinUrlBase(config: Config): string {
  const origin = config.publicOrigin?.split(',')[0]?.trim() ?? ''
  const base = origin === '' ? `http://127.0.0.1:${config.port}` : origin.replace(/\/+$/, '')
  return `${base}${config.webBase}?call=`
}

/**
 * 构造 Fastify 应用实例。
 * 只负责装配插件与路由，不负责监听端口，方便测试用 inject 直接调用。
 */
export function buildApp(opts: BuildAppOptions = {}): FastifyInstance {
  const config = opts.config ?? loadConfig(process.env)

  // 只有显式 development 才加载 pino-pretty（devDependency，--prod 安装下不存在）；
  // 生产/test/漏设 NODE_ENV 一律输出 pino 默认 JSON，便于日志采集
  const logger =
    config.nodeEnv === 'development'
      ? { level: 'info', transport: { target: 'pino-pretty' } }
      : { level: 'info' }

  const app = Fastify({ logger })

  // 健康检查：供负载均衡与容器探针使用，不访问数据库
  app.get('/healthz', async () => ({ status: 'ok' }))

  // 把配置挂到实例上，后续路由与插件直接通过 app.imConfig 读取
  app.decorate('imConfig', config)

  // cookie 解析/写入：认证路由靠它读写 im_sid 与 im_oidc
  app.register(fastifyCookie)

  // multipart 解析：只有附件上传用到，但用 fastify-plugin 封装，注册在根实例即可
  app.register(fastifyMultipart)

  // 仓储：调用方不注入时才建 Prisma 客户端，并在关闭时断开连接，
  // 否则测试与优雅退出时连接池会挂住进程
  let prisma: PrismaClient | undefined
  let repos = opts.repos
  if (repos === undefined) {
    prisma = createPrismaClient(config.databaseUrl)
    repos = createPrismaRepos(prisma)
    app.addHook('onClose', async () => {
      await prisma?.$disconnect()
    })
  }
  // 收窄成 const：下面的同步闭包会捕获它，避免 let 在闭包里失去类型收窄
  const resolvedRepos: Repos = repos
  // 暴露给进程级诊断（启动后校验管理员白名单是否真的对上了人）
  app.decorate('imRepos', resolvedRepos)

  // 审计：缺省走仓储落库；写失败只 warn（审计是旁路，不能让踢人/下载/登录变成 500）
  const audit =
    opts.audit ??
    createAuditLogger({
      repos: resolvedRepos,
      onError: (error) => app.log.warn({ err: error }, '审计日志写入失败')
    })

  /**
   * 限流：用**独立**的 Redis 连接（见 lib/ratelimit.ts 的说明，绝不复用订阅总线）。
   * 未配置 REDIS_URL 时不注入限流器——本地开发/单测不需要 Redis，功能照常可用。
   */
  let rateLimit = opts.rateLimit
  if (rateLimit === undefined && config.redisUrl !== null) {
    const store = createRedisRateLimitStore({
      url: config.redisUrl,
      onError: (error) => app.log.warn({ err: error }, 'Redis 计数连接异常（限流已降级为放行）')
    })
    // 计数连接必须在 app.close() 时收干净，否则测试与容器退出会挂住进程
    app.addHook('onClose', async () => {
      await store.close()
    })
    rateLimit = createRateLimiter({
      store,
      // 与其他应用共用 Redis：所有限流键都落在 im:rl: 下，不会被别人的键撞上
      prefix: `${config.redisPrefix}rl:`,
      onError: (error) => app.log.warn({ err: error }, '限流失败，已降级为放行')
    })
  } else if (config.redisUrl === null && config.nodeEnv !== 'test') {
    // 生产漏配 REDIS_URL 等于「既没有实时推送、也没有限流」，必须显式告警
    app.log.warn('未配置 REDIS_URL，限流已禁用（发送/上传/登录均不限流）')
  }

  // 对象存储：注入优先（测试用内存替身）；否则按配置创建真实 MinIO 客户端。
  // 建桶放在 index.ts 的启动流程里（app.imObjectStore.ensureBucket），
  // 桶不可用时附件功能整体不可用，必须让进程直接起不来，而不是等到第一次上传才暴露成 500。
  const objectStore =
    opts.objectStore ??
    createObjectStore({
      endPoint: config.minio.endPoint,
      port: config.minio.port,
      useSSL: config.minio.useSSL,
      accessKey: config.minio.accessKey,
      secretKey: config.minio.secretKey,
      bucket: config.minio.bucket
    })
  // 暴露给启动流程建桶用；路由仍走依赖注入
  app.decorate('imObjectStore', objectStore)

  const ssoTokens = new SsoTokenService({
    repos: resolvedRepos,
    config,
    ...(opts.upstreamFetch === undefined ? {} : { fetchImpl: opts.upstreamFetch })
  })

  registerAuthRoutes(app, {
    config,
    repos: resolvedRepos,
    oidc: opts.oidc ?? createDefaultOidcPort(config.ssoIssuer),
    ssoTokens,
    fetchImpl: opts.upstreamFetch ?? fetch,
    ...(rateLimit === undefined ? {} : { rateLimit }),
    audit
  })

  // 同步入口在这里装配一次：启动同步、定时同步与管理员手动同步都走它，
  // 保证三处用的是同一份 SCIM 配置与仓储；force 只能由管理员手动触发传入
  const runOnce =
    opts.directorySync ??
    ((options?: { force?: boolean }) =>
      syncDirectory({
        users: resolvedRepos.users,
        fetchUsers: () =>
          fetchScimUsers({ baseUrl: config.scimBaseUrl, token: config.scimToken }),
        force: options?.force,
        // 白名单命中的人在同步阶段就置 true，不必等他先登录一次
        adminSubs: config.adminSubs
      }))
  // 进程内串行：两个入口同时触发时，后一次排队等前一次结束再完整跑一遍
  // （而不是直接返回「正在同步」——管理员点同步就该真的同步一次）
  const runDirectorySync = createSerializedSync(runOnce)
  app.decorate('runDirectorySync', runDirectorySync)

  registerDirectoryRoutes(app, { repos: resolvedRepos, sync: runDirectorySync, audit })

  // 个人通知与免打扰设置：只读写当前登录用户自己的偏好
  registerNotificationRoutes(app, { repos: resolvedRepos })

  // 审计查询（仅管理员）：只读 AuditLog，不提供任何按消息正文检索的入口
  registerAuditRoutes(app, { repos: resolvedRepos })

  // AI 机器人管理（仅管理员）：创建/列表/启停/软删；未配置 LLM 时创建返回 503
  registerBotAdminRoutes(app, { repos: resolvedRepos, config, audit })

  // 流程入口应用管理（仅管理员）：App Key 只在创建/轮换时返回一次，列表永不含密钥
  registerAppAdminRoutes(app, { repos: resolvedRepos, audit })

  // 管理后台概览（仅管理员）：在职人数、机器人数、应用数与最近目录同步时间
  registerAdminOverviewRoutes(app, { repos: resolvedRepos })

  // 在线注册表：整个进程共用一份，WS 连接计数与 presence 接口读取必须基于同一实例
  const presence = createPresenceRegistry()

  // 实时总线：注入优先（测试用内存替身）；否则按 REDIS_URL 创建真实连接。
  // 未配置 REDIS_URL 时不注册 /ws——本地开发与单测不需要 Redis，HTTP 全流程照常可用。
  const bus =
    opts.bus ??
    (config.redisUrl === null
      ? undefined
      : createBus({
          url: config.redisUrl,
          prefix: config.redisPrefix,
          onError: (error) => {
            app.log.warn({ err: error }, 'Redis 总线异常')
          }
        }))

  if (bus === undefined) {
    // 生产环境漏配 REDIS_URL 等于「消息能发、但永远收不到实时推送」，必须显式告警
    if (config.nodeEnv !== 'test') {
      app.log.warn('未配置 REDIS_URL，实时推送（/ws）已禁用；聊天消息仍会正常落库')
    }
  } else {
    // 总线连接必须在 app.close() 时收干净，否则测试与容器退出会挂住进程
    app.addHook('onClose', async () => {
      await bus.close()
    })
    registerRealtime(app, {
      repos: resolvedRepos,
      bus,
      publicOrigin: config.publicOrigin,
      presence,
      ...opts.realtime
    })
  }

  // 在线状态接口：读取实时注册表 + 状态行；更新后只向本人与单聊对端广播
  registerPresenceRoutes(app, {
    repos: resolvedRepos,
    presence,
    ...(bus === undefined
      ? {}
      : {
          onPresenceUpdated: async (userId: string, payload: EffectivePresence) => {
            const list = await resolvedRepos.conversations.listForUser(userId)
            const targets = new Set<string>([userId])
            for (const conv of list) {
              if (conv.type === 'direct' && conv.peerId !== null) targets.add(conv.peerId)
            }
            for (const target of targets) {
              await bus.publish(target, { type: 'presence_updated', userId, presence: payload })
            }
          }
        })
  })

  const governanceHooks = createBusGovernanceHooks(resolvedRepos, bus)

  /**
   * 定时群公告 sweep：用单个 in-flight promise 串行化。
   * 定时器与 GET preHandler 同时触发时复用同一个 promise，避免同一公告被并发扫描重复广播。
   */
  let announceSweep: Promise<void> | null = null
  const sweepAnnouncements = (): Promise<void> => {
    if (announceSweep !== null) return announceSweep
    announceSweep = sweepScheduledAnnouncements({
      repos: resolvedRepos,
      hooks: governanceHooks
    })
      .then(() => undefined)
      .catch((error: unknown) => {
        app.log.warn({ err: error }, '定时群公告发布失败')
      })
      .finally(() => {
        announceSweep = null
      })
    return announceSweep
  }

  // 进入会话列表或公告列表前顺带发布到点公告；sweep 内部已吞掉错误，GET 不因其失败
  app.addHook('preHandler', async (request) => {
    if (request.method !== 'GET') return
    const path = request.url.split('?', 1)[0] ?? ''
    if (path === '/api/conversations' || /^\/api\/conversations\/[^/]+\/announcements$/.test(path)) {
      await sweepAnnouncements()
    }
  })

  // 定时群公告定时器：无论是否接入实时总线都要启动（数据库同步仍然需要）
  const announcementTimer = setInterval(() => {
    void sweepAnnouncements()
  }, 30_000)
  announcementTimer.unref()
  app.addHook('onClose', async () => {
    clearInterval(announcementTimer)
  })

  /**
   * 一次性回调令牌：IM 投递 webhook 时签发，agent 平台回复时携带。
   * 用 SESSION_SECRET 派生，不与 App Key 共用任何存储。
   */
  const callbackTokens =
    opts.callbackTokens ?? createCallbackTokenCodec({ secret: config.sessionSecret })

  /**
   * 流程入口：业务系统用 App Key、agent 平台用一次性回调令牌，以机器人身份推消息。
   * 落库后与普通消息一样走 `publishToMembers` 广播，前端零改动。
   */
  registerInboundRoutes(app, {
    repos: resolvedRepos,
    callbackTokens,
    audit,
    ...(rateLimit === undefined ? {} : { rateLimit }),
    callbackAllowedHosts: config.cardCallback.allowedHosts,
    ...(bus === undefined
      ? {}
      : {
          publish: (conversationId: string, message) =>
            publishToMembers(
              { conversations: resolvedRepos.conversations, groups: resolvedRepos.groups, bus },
              conversationId,
              { type: 'message', conversationId, message }
            )
        })
  })

  // 机器人只读工具接口：App Key 鉴权 + 绑定机器人，只访问机器人所在会话
  registerAgentToolRoutes(app, { repos: resolvedRepos })

  // 工作台用户态只读工具接口：SSO access_token(aud=im) 鉴权，按当前用户权限隔离
  registerWorkspaceToolRoutes(app, {
    repos: resolvedRepos,
    config,
    ...(opts.verifySsoToken === undefined ? {} : { verifySsoToken: opts.verifySsoToken })
  })

  /**
   * 外部智能体机器人：把 mention 事件异步投递到 bot.webhookUrl。
   * 幂等门用 Redis SET NX EX 60（messageId + botId）；未配置 Redis 时退回进程内实现。
   * 绝不能复用订阅总线那条连接——SUBSCRIBE 专用连接上跑命令会互相阻塞。
   */
  let botRunner = opts.bot
  if (botRunner === undefined) {
    let gate = createMemoryBotDispatchGate()
    if (config.redisUrl !== null) {
      const store = createRedisSetNxStore({
        url: config.redisUrl,
        onError: (error) => app.log.warn({ err: error }, '机器人幂等 Redis 连接异常')
      })
      app.addHook('onClose', async () => {
        await store.close()
      })
      gate = {
        tryAcquire: (key, ttlSeconds) => store.setIfAbsent(key, ttlSeconds)
      }
    }

    botRunner = createBotRunner({
      repos: resolvedRepos,
      replyEndpoint: resolveBotReplyEndpoint(config),
      allowedHosts: config.botWebhookAllowedHosts,
      callbackTokens,
      gate,
      log: (detail, message) => app.log.warn(detail, message),
      idempotencyKeyPrefix: `${config.redisPrefix}bot:webhook:`
    })
  }

  /**
   * 卡片动作点击：去重优先用 Redis（SET NX EX 30）；未配置 REDIS_URL 时退回进程内实现。
   * 白名单 / 签名密钥来自配置，未配置时回调功能关闭（url 动作不受影响）。
   */
  let cardAction = opts.cardAction
  if (cardAction === undefined) {
    let store: CardActionStore = createMemoryCardActionStore()
    if (config.redisUrl !== null) {
      const redisStore = createRedisCardActionStore({
        url: config.redisUrl,
        onError: (error) => app.log.warn({ err: error }, '卡片去重 Redis 连接异常')
      })
      app.addHook('onClose', async () => {
        await redisStore.close()
      })
      store = redisStore
    }
    cardAction = {
      store,
      allowedHosts: config.cardCallback.allowedHosts,
      secret: config.cardCallback.secret,
      audit,
      onError: (error) => app.log.warn({ err: error }, '卡片动作处理异常')
    }
  }
  const cardActionDeps: CardActionDeps = cardAction

  // 聊天接口：调用方注入的钩子优先（测试用它记录或模拟故障），否则接到总线推送。
  // 机器人与实时推送并排挂在「新消息已落库」这一个钩子上，互不阻塞：
  // 机器人执行器内部是后台队列，onMessage 会立即返回。
  const chatHooks = opts.chatHooks ?? createBusChatHooks(resolvedRepos, bus)
  registerChatRoutes(app, {
    repos: resolvedRepos,
    ...(rateLimit === undefined ? {} : { rateLimit }),
    cardAction: cardActionDeps,
    ...chatHooks,
    onMessage: (conversationId, message) => {
      botRunner?.onMessage(conversationId, message)
      return chatHooks.onMessage?.(conversationId, message)
    }
  })

  // 群聊管理接口：权限与人数上限在业务层判断，路由只做 HTTP 映射与参数校验
  registerGroupRoutes(app, {
    repos: resolvedRepos,
    audit,
    ...createBusGroupHooks(resolvedRepos, bus)
  })

  // 组织协同：群公告 / 群文件 / 群待办。非成员一律 404，公告与待办变更推给群成员
  registerGovernanceRoutes(app, {
    repos: resolvedRepos,
    ...governanceHooks
  })

  // 附件上传/下载：鉴权在业务层按「上传者本人 / 会话成员」判定，非成员一律 404
  registerAttachmentRoutes(app, {
    repos: resolvedRepos,
    store: objectStore,
    ...(rateLimit === undefined ? {} : { rateLimit }),
    audit
  })

  // 普通文件分片上传（≤1GB）：会话归属、分片大小、配额与合并鉴权都在业务层
  registerUploadRoutes(app, {
    repos: resolvedRepos,
    store: objectStore,
    ...(rateLimit === undefined ? {} : { rateLimit })
  })

  // 后端功能插件（日程 / 云盘等）：按 IM_PLUGINS 配置启停，核心只负责装配上下文
  const pluginRegistry = createDefaultPluginRegistry()
  const enabledPlugins = resolveEnabledPlugins(pluginRegistry, config.imPlugins)
  const unknownPluginIds = (config.imPlugins ?? []).filter(
    (id) => !pluginRegistry.some((plugin) => plugin.id === id)
  )
  if (unknownPluginIds.length > 0) {
    app.log.warn({ unknownPluginIds }, 'IM_PLUGINS 含未注册的插件 id，已忽略')
  }
  registerImPlugins(app, enabledPlugins, {
    config,
    repos: resolvedRepos,
    objectStore,
    getUpstreamToken: (userId, audience, options) =>
      ssoTokens.getToken(userId, audience, options),
    fetchImpl: opts.upstreamFetch ?? fetch,
    ...(rateLimit === undefined ? {} : { rateLimit }),
    log: (detail, message) => app.log.info(detail, message)
  })

  // 音视频通话/会议：独立 Fastify 插件；RTC 能力由提供方插件（CallRtcDeps）注入。
  // 未配置 LIVEKIT_* 时 active 为 null：所有通话接口返回 503，应用与聊天功能照常启动。
  const rtcLog = (detail: Record<string, unknown>, message: string): void => {
    app.log.warn(detail, message)
  }
  const rtc: CallRtcDeps =
    opts.rtc ??
    createCallRtcDeps(
      createDefaultRtcRegistry(),
      { provider: config.callsProvider, livekit: config.livekit },
      rtcLog
    )
  const callDeps: CallDeps = {
    repos: resolvedRepos,
    rtc,
    joinUrlBase: resolveJoinUrlBase(config),
    log: rtcLog,
    ...(bus === undefined
      ? {}
      : {
          publish: (userId: string, payload: unknown): Promise<void> => bus.publish(userId, payload),
          publishMessage: (conversationId: string, message): Promise<void> =>
            publishToMembers(
              { conversations: resolvedRepos.conversations, groups: resolvedRepos.groups, bus },
              conversationId,
              { type: 'message', conversationId, message }
            )
        })
  }
  app.register(callRoutes, callDeps)

  // 过期振铃收口定时器：只有接入实时总线时启动（测试/无 Redis 环境不启动）
  if (bus !== undefined) {
    const sweepTimer = setInterval(() => {
      void sweepExpiredRingingCalls(callDeps).catch((error: unknown) => {
        app.log.warn({ err: error }, '过期振铃通话清理失败')
      })
    }, 15_000)
    sweepTimer.unref()
    app.addHook('onClose', async () => {
      clearInterval(sweepTimer)
    })
  }

  // 生产环境才托管前端产物（单容器部署）；开发/测试的页面由 vite dev server 提供
  if (config.nodeEnv === 'production') {
    registerWebStatic(app, config.webDistDir)
  }

  return app
}
