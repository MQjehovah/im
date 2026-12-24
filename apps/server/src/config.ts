import { z } from 'zod'

/** 把 env 文件里的空值（`KEY=`）归一为未设置，避免可选变量被空串卡住校验。 */
const emptyToUndefined = (value: unknown): unknown => (value === '' ? undefined : value)

/**
 * 会话 cookie 的 Secure 覆盖项：只接受 `true` / `false`（大小写不敏感）。
 * 未设置时返回 undefined，交给调用方按 NODE_ENV 推导；
 * 其它取值（`yes`、`1`……）直接校验失败，避免「写错了却静默生效」。
 */
const cookieSecureOverride = z.preprocess(
  emptyToUndefined,
  z
    .string()
    .refine((value) => /^(true|false)$/i.test(value), {
      message: '只能填 true 或 false（大小写不敏感）'
    })
    .transform((value) => value.toLowerCase() === 'true')
    .optional()
)

/**
 * 布尔开关（大小写不敏感，缺省值必填）。
 * 与 cookieSecureOverride 同一套写法：写错（`yes`、`1`）直接校验失败，
 * 不允许「看似配置了、实际没生效」。
 */
function booleanFlag(defaultValue: boolean) {
  return z.preprocess(
    emptyToUndefined,
    z
      .string()
      // 默认值必须是字符串：Zod 会拿默认值再走一遍内层校验，布尔值会被 z.string() 拒掉
      .default(defaultValue ? 'true' : 'false')
      .refine((value) => /^(true|false)$/i.test(value), {
        message: '只能填 true 或 false（大小写不敏感）'
      })
      .transform((value) => value.toLowerCase() === 'true')
  )
}

/**
 * 剥掉变量名开头的 UTF-8 BOM。
 * Windows 下保存的 .env 常带 BOM，Node 的 --env-file 会把 BOM 留在键名里
 * （如 "\uFEFFNODE_ENV"），导致该变量看似缺失。
 */
function normalizeEnvKeys(env: NodeJS.ProcessEnv): Record<string, string | undefined> {
  const normalized: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(env)) {
    normalized[key.replace(/^\uFEFF/, '')] = value
  }
  return normalized
}

/**
 * 环境变量原始定义。
 * 必填项缺失时 zod 会报错，错误信息中包含变量名，便于部署时快速定位。
 */
const envSchema = z.object({
  // 运行模式：缺省按 production 处理（日志不加载 devDependency、cookie 带 Secure）
  NODE_ENV: z.preprocess(
    emptyToUndefined,
    z.enum(['development', 'production', 'test']).default('production')
  ),
  // 监听端口，默认 8095（与设计文档中的部署端口一致）
  PORT: z.coerce.number().int().positive().default(8095),
  // PostgreSQL 连接串
  DATABASE_URL: z.string().min(1),
  // OIDC 认证服务的 issuer（逐字符参与 iss 校验，保持原值，不做任何改写）
  SSO_ISSUER: z.string().min(1),
  // 本服务在 SSO 上注册的 client_id
  SSO_CLIENT_ID: z.string().min(1),
  // OIDC 回调地址，必须与 SSO 上登记的完全一致
  SSO_REDIRECT_URI: z.string().min(1),
  // SCIM 目录接口基地址，缺省（或留空）时与 SSO_ISSUER 相同
  SSO_SCIM_BASE: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  // 调用 SCIM 目录接口的服务令牌
  SSO_SCIM_TOKEN: z.string().min(1),
  // 登录事务（im_oidc）cookie 的签名密钥；太短会让签名可被暴力破解。
  // 会话 cookie（im_sid）是不透明的数据库 token、不签名，所以轮换它不会踢掉已登录用户
  SESSION_SECRET: z.string().min(32),
  // 会话 cookie 是否带 Secure：显式覆盖，未设置时按 NODE_ENV 推导（见 loadConfig）
  SESSION_COOKIE_SECURE: cookieSecureOverride,
  // 会话有效期（毫秒），缺省 12 小时
  SESSION_TTL_MS: z.coerce.number().int().positive().optional(),
  // IM 管理员工号白名单（逗号分隔）。这是绕过上游部门数据的**临时通道**：
  // SSO 按 dept_role_map 映射管理员，但目录里部门几乎全空，没人能拿到 admin 角色。
  // 只对配置字符串本身 trim；目录里的 ssoSub 逐字比较，不做任何规范化
  IM_ADMIN_SUBS: z.preprocess(emptyToUndefined, z.string().optional()),
  // Redis 连接串（实时推送用）。可选：未设置时不注册 /ws，HTTP 与消息落库照常，
  // 这样本地开发与单测不需要 Redis；生产由 compose 注入。
  // 只接受 redis:// / rediss://：畸形值不能等到 buildApp 里才由 ioredis 抛原始错误
  REDIS_URL: z.preprocess(
    emptyToUndefined,
    z
      .string()
      .regex(/^rediss?:\/\//, {
        message: '必须是 redis:// 或 rediss:// 开头的连接串'
      })
      .optional()
  ),
  // Redis 频道前缀。该实例与其他应用共用，缺省 `im:`，绝不能让推送频道裸奔
  REDIS_PREFIX: z.preprocess(emptyToUndefined, z.string().min(1).default('im:')),
  // 前端构建产物目录，仅生产模式下用于静态托管；相对路径按 process.cwd() 解析。
  // 容器里由 Dockerfile 设成绝对路径 /app/apps/web/dist，本地手工起服务时缺省指向仓库内产物
  WEB_DIST_DIR: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  // 浏览器侧部署基路径（nginx 剥前缀之前的路径），例如子路径部署时的 `/im/`。
  // 服务端内部路由仍是不带前缀的 `/api/*`、`/ws`；只有登录成功后 302 回跳的页面地址需要它。
  // 未设置 = `/`，与历史行为完全一致。
  WEB_BASE: z.preprocess(emptyToUndefined, z.string().min(1).default('/')),
  // 允许发起 /ws 握手的 Origin 白名单（逗号分隔的 `scheme://host[:port]`）。
  // 未设置时按每个请求的 Host 推导同源（见 realtime.ts）——现有部署都是同源浏览器客户端。
  // 一旦前端改到独立域名或 Electron（cookie 需要 SameSite=None），必须在这里显式列出，
  // 否则跨站握手会被 1008 拒绝：这是有意为之，别把它当成连接故障。
  PUBLIC_ORIGIN: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  // 卡片 callback 动作允许回调的 host:port 白名单（逗号分隔）。
  // 未设置或空串 = 回调功能整体关闭（点击返回 503），而不是「放行所有地址」。
  CARD_CALLBACK_ALLOWED_HOSTS: z.preprocess(emptyToUndefined, z.string().optional()),
  // 卡片回调签名密钥。与白名单一样：未配置时回调功能关闭。
  // 不复用 SESSION_SECRET：业务系统需要独立持有并轮换这把密钥。
  CARD_CALLBACK_SECRET: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  // 对象存储（MinIO）配置：附件功能全靠它。
  // endpoint/port/useSSL/bucket 给了本地开发默认值；accessKey/secretKey 默认空串，
  // 生产环境漏配时 ensureBucket() 会在启动阶段直接失败（附件不可用必须立刻暴露）。
  MINIO_ENDPOINT: z.preprocess(emptyToUndefined, z.string().min(1).default('127.0.0.1')),
  MINIO_PORT: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().positive().default(9000)
  ),
  MINIO_USE_SSL: booleanFlag(false),
  MINIO_ACCESS_KEY: z.preprocess(emptyToUndefined, z.string().default('')),
  MINIO_SECRET_KEY: z.preprocess(emptyToUndefined, z.string().default('')),
  // S3/MinIO 桶名规则：3-63 位，只能小写字母、数字、点、连字符，且首尾必须是字母或数字。
  // 这里提前校验，避免启动阶段由 minio SDK 抛一句英文 InvalidBucketNameError
  MINIO_BUCKET: z.preprocess(
    emptyToUndefined,
    z
      .string()
      .regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, {
        message: '桶名必须是 3-63 位的小写字母、数字、点或连字符，且首尾为字母或数字'
      })
      .default('im-attachments')
  ),
  // 外部机器人 webhook 允许投递的 host:port 白名单（逗号分隔）。
  // 未设置或空串 = 外部机器人功能整体关闭：创建 external 机器人返回 400，
  // 已有机器人也不会投递任何请求（防 SSRF，绝不允许请求任意地址）。
  BOT_WEBHOOK_ALLOWED_HOSTS: z.preprocess(emptyToUndefined, z.string().optional()),
  // LiveKit 音视频（自建 SFU）：客户端连接的 WebSocket 地址（如 wss://ai.xzrobot.com/livekit）。
  // 三项（URL / API_KEY / API_SECRET）必须同时配置；全部留空 = 音视频功能关闭（接口返回 503）。
  LIVEKIT_URL: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  // 服务端调用 LiveKit RoomService 的 HTTP 地址（可留空：按 LIVEKIT_URL 推导主机与端口）。
  // 子路径反代部署（wss://域名/livekit）时必须显式配置，例如 http://192.168.31.45:7880
  LIVEKIT_API_URL: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  LIVEKIT_API_KEY: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  LIVEKIT_API_SECRET: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  // 新通话/会议使用的 RTC 提供方插件名；缺省 livekit，写成未注册的名字会在启动时报错
  CALLS_PROVIDER: z.preprocess(emptyToUndefined, z.string().min(1).default('livekit')),
  // 后端功能插件启用清单（逗号分隔，如 calendar,drive）；留空 = 全部启用
  IM_PLUGINS: z.preprocess(emptyToUndefined, z.string().optional()),
  // 后端插件上游地址（默认走公网同域名；容器内可访问）
  IM_RAG_BASE_URL: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  IM_AGENT_BASE_URL: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  // Market 能力平台基地址与零号员工 Agent 名称（IM 工作台 AI 问答由此进入 Market 运行时）
  IM_MARKET_BASE_URL: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  IM_MARKET_AGENT: z.preprocess(emptyToUndefined, z.string().min(1).default('zero-employee')),
  // 每日工作台 AI 分析：直连平台模型网关（OpenAI 兼容），不占用用户 Agent worker
  IM_DAILY_AI_BASE_URL: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  IM_DAILY_AI_API_KEY: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  IM_DAILY_AI_MODEL: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  // 服务端调用 SSO token 端点地址（缺省为 SSO_ISSUER + /token）
  IM_SSO_TOKEN_URL: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  // 接受外部系统以 SSO access_token 调用 IM 工作台工具接口时的受众（默认 im）
  IM_SSO_AUDIENCE: z.preprocess(emptyToUndefined, z.string().min(1).default('im'))
})

/** 应用运行期配置：只承载解析后的值，不建立任何连接。 */
export interface Config {
  port: number
  databaseUrl: string
  ssoIssuer: string
  ssoClientId: string
  ssoRedirectUri: string
  /** 对外工具接口接受的 SSO access_token 受众 */
  ssoAudience: string
  scimBaseUrl: string
  scimToken: string
  /**
   * 一次性登录事务 cookie（`im_oidc`）的签名密钥（≥ 32 字符）。
   * 只用于签名/验签登录事务；会话 cookie `im_sid` 是不透明 DB token，不参与签名。
   */
  sessionSecret: string
  nodeEnv: 'development' | 'production' | 'test'
  /** 会话 cookie 是否带 Secure；由 SESSION_COOKIE_SECURE 显式覆盖，未设置时按 NODE_ENV 推导 */
  cookieSecure: boolean
  sessionTtlMs: number
  /**
   * 前端构建产物目录（`vite build` 输出）。
   * 只在 production 下生效；相对路径由 app.ts 按 process.cwd() 解析成绝对路径。
   */
  webDistDir: string
  /**
   * 浏览器侧部署基路径（nginx 剥前缀之前的路径），一定是「以 / 开头、以 / 结尾」：
   * 根路径部署是 `/`，子路径部署是 `/im/`。
   */
  webBase: string
  /**
   * IM 管理员工号白名单：与 SSO `roles` claim 取并集。
   * 临时通道，等目录部门数据补全后应移除（见 `auth/admin.ts`）。
   */
  adminSubs: string[]
  /** Redis 连接串；null 表示未配置，实时推送（/ws）不启用，聊天消息仍会正常落库 */
  redisUrl: string | null
  /** 实时推送的 Redis 频道前缀（默认 `im:`）；与其他应用共用实例时必须保留 */
  redisPrefix: string
  /**
   * 允许的 /ws 握手 Origin：规范化后的 `scheme://host[:port]`，逗号分隔；
   * null 表示未配置，按每个请求的 Host 做同源推导。
   */
  publicOrigin: string | null
  /**
   * 卡片 callback 动作的配置：
   * - allowedHosts 为空 → 回调功能关闭（点击返回 503）
   * - secret 为空 → 同样关闭
   */
  cardCallback: CardCallbackConfig
  /** 对象存储（MinIO）连接配置；附件上传/下载全靠它 */
  minio: MinioConfig
  /**
   * 外部机器人 webhook 允许投递的 host:port 白名单。
   * 空数组 = 外部机器人功能关闭（创建 external bot 返回 400，已有 bot 不投递）。
   */
  botWebhookAllowedHosts: string[]
  /** LiveKit 音视频配置；null 表示未配置，通话/会议接口返回 503（应用照常启动） */
  livekit: LiveKitConfig | null
  /** 新通话/会议使用的 RTC 提供方插件名（CALLS_PROVIDER，缺省 livekit） */
  callsProvider: string
  /**
   * 后端功能插件启用清单（IM_PLUGINS，逗号分隔插件 id）。
   * null 表示未配置、启用注册表中的全部插件。
   */
  imPlugins: string[] | null
  /** 后端插件访问 RAG 的基地址（默认 https://ai.xzrobot.com/rag） */
  ragBaseUrl: string
  /** 后端插件访问零号员工 Agent 的基地址（默认 https://ai.xzrobot.com/agent） */
  agentBaseUrl: string
  /** Market 能力平台基地址（默认 https://ai.xzrobot.com/market） */
  marketBaseUrl: string
  /** Market 中零号员工 Agent 能力名 */
  marketAgent: string
  /** 每日工作台 AI 直连平台模型网关（OpenAI 兼容）；apiKey 为空时自动使用规则版简报 */
  dailyAi: DailyAiConfig
  /** 服务端调用 SSO /token 的地址（缺省 SSO_ISSUER + /token） */
  ssoTokenUrl: string
}

export interface DailyAiConfig {
  /** OpenAI 兼容基地址（带 /v1，不含末尾斜杠） */
  baseUrl: string
  apiKey: string | null
  model: string
}

/** LiveKit 接入配置：客户端地址、服务端 API 地址与 API 密钥对 */
export interface LiveKitConfig {
  /** 客户端连接的 WebSocket 地址（原样下发给前端/手机端） */
  url: string
  /** 服务端 RoomService 的 HTTP 基地址（不带末尾斜杠） */
  apiUrl: string
  apiKey: string
  apiSecret: string
}

/** 卡片回调配置；host 列表已 trim + 小写，便于与 URL.host 精确比较 */
export interface CardCallbackConfig {
  allowedHosts: string[]
  secret: string | null
}

/** MinIO 连接配置；与 storage/s3.ts 的 ObjectStoreParams 字段一一对应 */
export interface MinioConfig {
  endPoint: string
  port: number
  useSSL: boolean
  accessKey: string
  secretKey: string
  bucket: string
}

/** 默认会话有效期：12 小时 */
const DEFAULT_SESSION_TTL_MS = 12 * 60 * 60 * 1000

/** 解析 IM_PLUGINS：逗号分隔插件 id；未设置或空串返回 null（全部启用）。 */
function parsePluginIds(raw: string | undefined): string[] | null {
  if (raw === undefined) return null
  const ids = raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '')
  return ids.length === 0 ? null : ids
}

/**
 * 解析 `IM_ADMIN_SUBS`：逗号分隔的工号白名单。
 * 只对配置字符串自身逐项 trim、丢弃空项；未设置或空串时是空数组（= 关闭白名单）。
 * 工号本身绝不在这里做任何规范化——匹配时是逐字比较。
 */
function parseAdminSubs(raw: string | undefined): string[] {
  if (raw === undefined) return []
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '')
}

/**
 * 解析 `PUBLIC_ORIGIN`：逗号分隔的 Origin 白名单。
 *
 * 每一项必须是 `http(s)://host[:port]`（URL 的 origin 部分），不允许带路径、查询或 hash：
 * 写错时启动即失败，而不是等到所有 WS 连接都被 1008 拒绝才发现。
 * 未设置或空串返回 null，由调用方按请求 Host 推导同源。
 */
function parsePublicOrigins(raw: string | undefined): string | null {
  if (raw === undefined) return null
  const items = raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '')
  if (items.length === 0) return null

  return items
    .map((item) => {
      let url: URL
      try {
        url = new URL(item)
      } catch {
        throw new Error(`PUBLIC_ORIGIN 含非法 Origin：${item}`)
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new Error(`PUBLIC_ORIGIN 只接受 http(s)://：${item}`)
      }
      if ((url.pathname !== '/' && url.pathname !== '') || url.search !== '' || url.hash !== '') {
        throw new Error(`PUBLIC_ORIGIN 只能填 scheme://host[:port]：${item}`)
      }
      // 统一成 URL.origin 便于与握手请求逐字比较（去掉末尾斜杠、端口规范化）
      return url.origin
    })
    .join(',')
}

/**
 * 解析逗号分隔的 host:port 白名单（`CARD_CALLBACK_ALLOWED_HOSTS` /
 * `BOT_WEBHOOK_ALLOWED_HOSTS`）。只 trim / 转小写 / 丢弃空项；
 * 不做端口补全，匹配时用 `URL.host` 精确比较。
 */
function parseHostAllowlist(raw: string | undefined): string[] {
  if (raw === undefined) return []
  return raw
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item !== '')
}

/**
 * 解析 `WEB_BASE`：浏览器侧部署基路径。
 *
 * 统一成「以 / 开头、以 / 结尾」：`/`、`/im`、`/im/`、`im` 都能落到可用值，
 * 避免部署时少写一个斜杠导致 302 跳到 `/im?login_error=...` 这种奇怪的地址。
 */
function parseWebBase(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed === '/') return '/'
  const body = trimmed.replace(/^\/+/, '').replace(/\/+$/, '')
  return body === '' ? '/' : `/${body}/`
}

/**
 * 前端产物的默认位置：仓库根目录下的 `apps/web/dist`
 * （与 apps/web/vite.config.ts 的 build.outDir 一致）。
 */
const DEFAULT_WEB_DIST_DIR = './apps/web/dist'

/** 去掉 URL 末尾斜杠：拼接子路径时保持唯一形状 */
function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '')
}

/**
 * 从客户端地址推导 RoomService 地址：ws→http、wss→https，去掉路径。
 * 仅适用于直连 LiveKit 的地址（如 ws://192.168.31.45:7880）；
 * 子路径反代部署必须显式配置 LIVEKIT_API_URL，否则会打到 nginx 上而非 LiveKit。
 */
function deriveLiveKitApiUrl(rawUrl: string): string {
  try {
    const url = new URL(rawUrl)
    url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:'
    url.pathname = ''
    url.search = ''
    url.hash = ''
    return trimTrailingSlash(url.toString())
  } catch {
    throw new Error(`LIVEKIT_URL 不是合法地址：${rawUrl}`)
  }
}

/**
 * 解析环境变量为配置对象。
 * 缺少必填项时立即抛错（快速失败），不会带着半截配置启动。
 */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const parsed = envSchema.safeParse(normalizeEnvKeys(env))
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(根)'}：${issue.message}`)
      .join('；')
    throw new Error(`环境变量配置有误：${detail}`)
  }

  const values = parsed.data

  // LiveKit 三项要么全不配（功能关闭），要么全配；只配一半属于部署写错，启动即失败
  const livekitParts = [values.LIVEKIT_URL, values.LIVEKIT_API_KEY, values.LIVEKIT_API_SECRET]
  const livekitSet = livekitParts.filter((item) => item !== undefined).length
  if (livekitSet !== 0 && livekitSet !== 3) {
    throw new Error('LIVEKIT_URL / LIVEKIT_API_KEY / LIVEKIT_API_SECRET 必须同时配置')
  }
  const livekit: LiveKitConfig | null =
    livekitSet === 3
      ? {
          url: trimTrailingSlash(values.LIVEKIT_URL ?? ''),
          apiUrl: trimTrailingSlash(values.LIVEKIT_API_URL ?? deriveLiveKitApiUrl(values.LIVEKIT_URL ?? '')),
          apiKey: values.LIVEKIT_API_KEY ?? '',
          apiSecret: values.LIVEKIT_API_SECRET ?? ''
        }
      : null

  return {
    port: values.PORT,
    databaseUrl: values.DATABASE_URL,
    ssoIssuer: values.SSO_ISSUER,
    ssoClientId: values.SSO_CLIENT_ID,
    ssoRedirectUri: values.SSO_REDIRECT_URI,
    ssoAudience: values.IM_SSO_AUDIENCE,
    scimBaseUrl: values.SSO_SCIM_BASE ?? values.SSO_ISSUER,
    scimToken: values.SSO_SCIM_TOKEN,
    sessionSecret: values.SESSION_SECRET,
    nodeEnv: values.NODE_ENV,
    // 显式覆盖优先：明文 HTTP 部署（NODE_ENV=production 但走 http://）必须能设成 false，
    // 否则浏览器不会回传 Secure cookie，表现就是「登录回调成功、下一个请求又 401」
    cookieSecure: values.SESSION_COOKIE_SECURE ?? (values.NODE_ENV === 'production'),
    sessionTtlMs: values.SESSION_TTL_MS ?? DEFAULT_SESSION_TTL_MS,
    webDistDir: values.WEB_DIST_DIR ?? DEFAULT_WEB_DIST_DIR,
    webBase: parseWebBase(values.WEB_BASE),
    adminSubs: parseAdminSubs(values.IM_ADMIN_SUBS),
    redisUrl: values.REDIS_URL ?? null,
    redisPrefix: values.REDIS_PREFIX,
    publicOrigin: parsePublicOrigins(values.PUBLIC_ORIGIN),
    cardCallback: {
      allowedHosts: parseHostAllowlist(values.CARD_CALLBACK_ALLOWED_HOSTS),
      secret: values.CARD_CALLBACK_SECRET ?? null
    },
    minio: {
      endPoint: values.MINIO_ENDPOINT,
      port: values.MINIO_PORT,
      useSSL: values.MINIO_USE_SSL,
      accessKey: values.MINIO_ACCESS_KEY,
      secretKey: values.MINIO_SECRET_KEY,
      bucket: values.MINIO_BUCKET
    },
    botWebhookAllowedHosts: parseHostAllowlist(values.BOT_WEBHOOK_ALLOWED_HOSTS),
    livekit,
    callsProvider: values.CALLS_PROVIDER,
    imPlugins: parsePluginIds(values.IM_PLUGINS),
    ragBaseUrl: trimTrailingSlash(values.IM_RAG_BASE_URL ?? 'https://ai.xzrobot.com/rag'),
    agentBaseUrl: trimTrailingSlash(values.IM_AGENT_BASE_URL ?? 'https://ai.xzrobot.com/agent'),
    marketBaseUrl: trimTrailingSlash(values.IM_MARKET_BASE_URL ?? 'https://ai.xzrobot.com/market'),
    marketAgent: values.IM_MARKET_AGENT,
    dailyAi: {
      baseUrl: trimTrailingSlash(
        values.IM_DAILY_AI_BASE_URL ?? 'https://ai.xzrobot.com/gateway/api/v1'
      ),
      apiKey: values.IM_DAILY_AI_API_KEY ?? null,
      model: values.IM_DAILY_AI_MODEL ?? 'deepseek-flash'
    },
    ssoTokenUrl:
      values.IM_SSO_TOKEN_URL ??
      `${trimTrailingSlash(values.SSO_ISSUER)}/token`
  }
}
