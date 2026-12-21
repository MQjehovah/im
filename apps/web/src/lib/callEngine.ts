/**
 * 通话引擎插件契约（与具体 RTC SDK 无关）。
 *
 * 为什么要有这一层：UI 和 call store 只依赖 `CallEngine` / `CallEngineState`，
 * `MediaStreamTrack` 是浏览器标准对象，不绑定 LiveKit 类型。
 * LiveKit 只是注册名为 `livekit` 的引擎实现（`lib/livekitEngine.ts`）；
 * 以后要换/加提供方只需实现同一接口并 register，store 与界面零改动。
 */

import type { CallQuality } from './callQuality.ts'

export type { CallQuality } from './callQuality.ts'

export type CallEngineConnection =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'

export type CallParticipantRole = 'host' | 'member'

/** 界面渲染一个参会者瓦片所需的全部信息 */
export interface CallParticipantView {
  identity: string
  name: string
  isLocal: boolean
  role: CallParticipantRole
  isSpeaking: boolean
  micOn: boolean
  cameraOn: boolean
  screenOn: boolean
  /** 摄像头视频轨；未开摄像头或未订阅时为 null */
  cameraTrack: MediaStreamTrack | null
  /** 屏幕共享视频轨；没有共享时为 null */
  screenTrack: MediaStreamTrack | null
  /** 远端需要播放的音频轨（麦克风 + 屏幕共享音频）；本地参与者恒为空 */
  audioTracks: MediaStreamTrack[]
}

/** 引擎推给 store 的不可变快照 */
export interface CallEngineState {
  connection: CallEngineConnection
  selfIdentity: string
  selfName: string
  localMicOn: boolean
  localCameraOn: boolean
  localScreenOn: boolean
  /** 本地参与者排第一，其后按远端加入顺序 */
  participants: CallParticipantView[]
  activeSpeakerIds: string[]
  /** 本地与所有远端参与者合并后的通话质量（取已知最差档） */
  quality: CallQuality
  /** 连接是否处于重连中 */
  reconnecting: boolean
}

export function createEmptyEngineState(): CallEngineState {
  return {
    connection: 'idle',
    selfIdentity: '',
    selfName: '',
    localMicOn: false,
    localCameraOn: false,
    localScreenOn: false,
    participants: [],
    activeSpeakerIds: [],
    quality: 'unknown',
    reconnecting: false
  }
}

export interface CallEngineCallbacks {
  onStateChange(state: CallEngineState): void
  /** 连接类异常（断线、认证失败等），由 store 转成界面提示 */
  onError(message: string): void
}

/** 一个通话引擎（一次通话会话对应一个实例；断开后不复用） */
export interface CallEngine {
  /** 提供方名称，与后端 `Call.provider` / `CALLS_PROVIDER` 对应 */
  readonly provider: string
  connect(url: string, token: string): Promise<void>
  disconnect(): Promise<void>
  setMic(enabled: boolean): Promise<void>
  setCamera(enabled: boolean): Promise<void>
  /** 屏幕共享（桌面浏览器 / Electron）；失败抛带中文原因的 Error */
  setScreenShare(enabled: boolean): Promise<void>
  getState(): CallEngineState
}

/** 引擎工厂：接收回调，返回引擎实例 */
export type CallEngineFactory = (callbacks: CallEngineCallbacks) => CallEngine

export interface CallEngineRegistry {
  register(provider: string, factory: CallEngineFactory): void
  has(provider: string): boolean
  create(provider: string, callbacks: CallEngineCallbacks): CallEngine
}

/** 引擎插件注册表 */
export function createCallEngineRegistry(): CallEngineRegistry {
  const factories = new Map<string, CallEngineFactory>()
  return {
    register(provider: string, factory: CallEngineFactory): void {
      if (factories.has(provider)) {
        throw new Error(`通话引擎提供方重复注册：${provider}`)
      }
      factories.set(provider, factory)
    },
    has(provider: string): boolean {
      return factories.has(provider)
    },
    create(provider: string, callbacks: CallEngineCallbacks): CallEngine {
      const factory = factories.get(provider)
      if (factory === undefined) {
        throw new Error(`不支持的音视频提供方：${provider}`)
      }
      return factory(callbacks)
    }
  }
}
