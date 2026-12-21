import type { LiveKitConfig } from '../config.ts'
import { createLiveKitProvider, registerLiveKitProvider } from './livekit.ts'

/**
 * RTC 提供方插件契约。
 *
 * 业务层（calls/service.ts、calls/routes.ts）只依赖这里的 `RtcProvider` 与 `RtcRegistry`，
 * 不直接接触任何 SFU SDK。LiveKit 只是注册名为 `livekit` 的提供方；以后要换/加别的
 * SFU、TURN 中继或云服务，只需新写一个 provider 并 register，通话记录里的 `provider`
 * 字段会保留创建时的来源，历史通话仍由当时的提供方处理加入与控制。
 */

/** 日志回调，与 pino 的 warn 同形；缺省静默 */
export type CallLog = (detail: Record<string, unknown>, message: string) => void

/** 静音范围：只静音麦克风 / 只静音摄像头 / 全部 */
export type MuteKind = 'audio' | 'video' | 'all'

/** 签发进房凭证的输入 */
export interface RtcJoinInput {
  roomName: string
  /** 参会者身份：直接用 IM 的 userId，主持人控制接口按它定位成员 */
  identity: string
  /** 展示名：显式用户姓名，客户端直接拿它渲染瓦片 */
  name: string
  /** 自定义元数据（写入 token/凭证，携带 callId、角色等） */
  metadata?: Record<string, unknown>
  /** 有效期（秒） */
  ttlSeconds?: number
  /** 是否允许发布音视频；纯听众可设为 false */
  canPublish?: boolean
}

/** 加入房间所需的下发凭证（客户端地址 + token） */
export interface RtcJoinCredentials {
  url: string
  token: string
}

/** 一个 RTC 提供方需要实现的最小能力集合 */
export interface RtcProvider {
  /** 提供方名称（与注册名一致，同时写入 Call.provider） */
  readonly name: string
  /** 为某个参会者签发进房凭证 */
  join(input: RtcJoinInput): Promise<RtcJoinCredentials>
  /** 预创建房间并应用人数上限；已存在时忽略，失败只告警 */
  ensureRoom(roomName: string, options: { maxParticipants: number }): Promise<void>
  /** 关闭房间（踢出全部成员）；失败只告警 */
  closeRoom(roomName: string): Promise<void>
  /** 静音某个成员已发布的轨道，返回实际静音的轨道数；失败返回 0 */
  muteParticipant(roomName: string, identity: string, kind: MuteKind): Promise<number>
  /** 静音房间内全部成员的轨道，返回实际静音的轨道数；失败返回 0 */
  muteAll(roomName: string, kind: MuteKind): Promise<number>
  /** 把某个成员移出房间；失败只告警 */
  removeParticipant(roomName: string, identity: string): Promise<void>
}

/**
 * 提供方配置包：按 provider 名索引的配置集合。
 * 新增提供方时在 Config 里加对应的已校验字段并挂到这里即可，不改调用方。
 */
export interface RtcConfigBundle {
  /** 新通话使用的提供方名称（来自 CALLS_PROVIDER，默认 livekit） */
  provider: string
  livekit: LiveKitConfig | null
}

/** 提供方工厂：配置不完整时返回 null（表示该提供方本次未启用） */
export type RtcProviderFactory = (bundle: RtcConfigBundle, log?: CallLog) => RtcProvider | null

/** 提供方插件注册表 */
export interface RtcRegistry {
  /** 注册一个提供方工厂；同名重复注册直接抛错，避免插件顺序悄悄覆盖 */
  register(name: string, factory: RtcProviderFactory): void
  has(name: string): boolean
  /** 按名称创建提供方实例；未注册或配置不完整返回 null */
  create(name: string, bundle: RtcConfigBundle, log?: CallLog): RtcProvider | null
}

export function createRtcRegistry(): RtcRegistry {
  const factories = new Map<string, RtcProviderFactory>()
  return {
    register(name: string, factory: RtcProviderFactory): void {
      if (factories.has(name)) {
        throw new Error(`RTC 提供方重复注册：${name}`)
      }
      factories.set(name, factory)
    },
    has(name: string): boolean {
      return factories.has(name)
    },
    create(name: string, bundle: RtcConfigBundle, log?: CallLog): RtcProvider | null {
      const factory = factories.get(name)
      if (factory === undefined) return null
      const provider = factory(bundle, log)
      if (provider !== null && provider.name !== name) {
        throw new Error(`RTC 提供方名称不一致：注册名 ${name}，实例返回 ${provider.name}`)
      }
      return provider
    }
  }
}

/** 默认注册表：内置 LiveKit 提供方；后续提供方在这里追加 register */
export function createDefaultRtcRegistry(): RtcRegistry {
  const registry = createRtcRegistry()
  registerLiveKitProvider(registry)
  return registry
}

/**
 * 业务层用的提供方解析器：
 * - `active`：新建通话/会议使用的提供方（null 表示音视频未配置，接口返回 503）；
 * - `get(name)`：按历史通话记录里的 provider 名称解析，带实例缓存。
 */
export interface CallRtcDeps {
  active: RtcProvider | null
  get(name: string): RtcProvider | null
}

export function createCallRtcDeps(
  registry: RtcRegistry,
  bundle: RtcConfigBundle,
  log?: CallLog
): CallRtcDeps {
  const cache = new Map<string, RtcProvider | null>()
  // 启动时就创建一次 active：CALLS_PROVIDER 写了未注册的名字要尽早失败，而不是等到第一次通话
  if (!registry.has(bundle.provider)) {
    throw new Error(`未注册的 RTC 提供方：${bundle.provider}（CALLS_PROVIDER 配置有误）`)
  }
  const active = registry.create(bundle.provider, bundle, log)
  if (active !== null) cache.set(active.name, active)
  return {
    active,
    get(name: string): RtcProvider | null {
      if (cache.has(name)) return cache.get(name) ?? null
      const provider = registry.create(name, bundle, log)
      cache.set(name, provider)
      return provider
    }
  }
}
