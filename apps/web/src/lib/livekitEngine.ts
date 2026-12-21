import {
  ConnectionQuality,
  ConnectionState,
  Room,
  RoomEvent,
  Track,
  type Participant
} from 'livekit-client'
import {
  createEmptyEngineState,
  type CallEngine,
  type CallEngineCallbacks,
  type CallEngineConnection,
  type CallEngineState,
  type CallParticipantRole,
  type CallParticipantView
} from './callEngine.ts'
import { combineQuality, type CallQuality } from './callQuality.ts'

/**
 * LiveKit 通话引擎（注册名 `livekit`）。
 *
 * 这是 Web 端唯一直接 import `livekit-client` 的文件：
 * - 把 LiveKit 的房间/轨道/事件折叠成 `CallEngineState` 快照（纯 `MediaStreamTrack` + 元数据）；
 * - 视频/音频元素由界面组件通过 `MediaStream` 挂载，不接触 LiveKit 的 Track 对象。
 */

function mapConnection(state: ConnectionState): CallEngineConnection {
  if (state === ConnectionState.Connected) return 'connected'
  if (state === ConnectionState.Connecting) return 'connecting'
  if (state === ConnectionState.Reconnecting) return 'reconnecting'
  if (state === ConnectionState.Disconnected) return 'disconnected'
  return 'connecting'
}

/** 把 LiveKit 连接质量映射为界面枚举；Lost / Unknown / 非法值一律按未知处理 */
export function mapConnectionQuality(value: unknown): CallQuality {
  if (value === ConnectionQuality.Excellent) return 'excellent'
  if (value === ConnectionQuality.Good) return 'good'
  if (value === ConnectionQuality.Poor) return 'poor'
  return 'unknown'
}

function parseRole(metadata: string | undefined): CallParticipantRole {
  if (metadata === undefined || metadata === '') return 'member'
  try {
    const parsed: unknown = JSON.parse(metadata)
    if (typeof parsed === 'object' && parsed !== null) {
      const role = (parsed as { role?: unknown }).role
      if (role === 'host') return 'host'
    }
  } catch {
    // 元数据不是 JSON 时按普通成员处理
  }
  return 'member'
}

/** 从轨道发布对象里取浏览器标准 MediaStreamTrack */
function mediaTrackOf(publication: { track?: unknown }): MediaStreamTrack | null {
  const track = publication.track as { mediaStreamTrack?: MediaStreamTrack } | undefined
  return track?.mediaStreamTrack ?? null
}

function buildView(participant: Participant, activeSpeakers: ReadonlySet<string>): CallParticipantView {
  let cameraTrack: MediaStreamTrack | null = null
  let screenTrack: MediaStreamTrack | null = null
  let micOn = false
  let cameraOn = false
  let screenOn = false
  const audioTracks: MediaStreamTrack[] = []

  participant.trackPublications.forEach((publication) => {
    const mst = mediaTrackOf(publication)
    const muted = publication.isMuted === true
    if (publication.kind === Track.Kind.Video) {
      if (publication.source === Track.Source.ScreenShare) {
        if (mst !== null && !muted) {
          screenTrack = mst
          screenOn = true
        }
      } else if (publication.source === Track.Source.Camera) {
        if (mst !== null && !muted) {
          cameraTrack = mst
          cameraOn = true
        }
      }
      return
    }
    if (publication.kind === Track.Kind.Audio) {
      if (publication.source === Track.Source.Microphone && mst !== null && !muted) {
        micOn = true
      }
      // 远端音频（麦克风 + 屏幕共享音频）需要界面挂到 <audio> 上播放；本地麦克风绝不回放
      if (mst !== null && !muted && !participant.isLocal) {
        audioTracks.push(mst)
      }
    }
  })

  const displayName = (participant.name ?? '').trim()
  return {
    identity: participant.identity,
    name: displayName === '' ? participant.identity : displayName,
    isLocal: participant.isLocal,
    role: parseRole(participant.metadata),
    isSpeaking: participant.isSpeaking || activeSpeakers.has(participant.identity),
    micOn,
    cameraOn,
    screenOn,
    cameraTrack,
    screenTrack,
    audioTracks
  }
}

function describeError(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message !== '') return error.message
  return fallback
}

/** 把设备权限/占用等底层异常翻译成用户看得懂的中文 */
function toDeviceError(device: string, error: unknown): Error {
  const name =
    typeof DOMException !== 'undefined' && error instanceof DOMException ? error.name : ''
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return new Error(`${device}权限被拒绝，请在浏览器设置中允许访问`)
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') {
    return new Error(`未找到可用的${device}设备`)
  }
  if (name === 'NotReadableError' || name === 'AbortError') {
    return new Error(`${device}正被其他程序占用，或无法启动`)
  }
  return new Error(`${device}操作失败：${describeError(error, '未知错误')}`)
}

export function createLiveKitEngine(callbacks: CallEngineCallbacks): CallEngine {
  let room: Room | null = null
  let state: CallEngineState = createEmptyEngineState()
  let closed = false

  function snapshot(): CallEngineState {
    const r = room
    if (r === null) return state
    const active = new Set(r.activeSpeakers.map((participant) => participant.identity))
    const local = buildView(r.localParticipant, active)
    const participants: CallParticipantView[] = [local]
    const qualities: CallQuality[] = [mapConnectionQuality(r.localParticipant.connectionQuality)]
    r.remoteParticipants.forEach((participant) => {
      participants.push(buildView(participant, active))
      qualities.push(mapConnectionQuality(participant.connectionQuality))
    })
    const localName = (r.localParticipant.name ?? '').trim()
    return {
      connection: mapConnection(r.state),
      selfIdentity: r.localParticipant.identity,
      selfName: localName === '' ? r.localParticipant.identity : localName,
      localMicOn: local.micOn,
      localCameraOn: local.cameraOn,
      localScreenOn: local.screenOn,
      participants,
      activeSpeakerIds: [...active],
      quality: combineQuality(qualities),
      reconnecting: r.state === ConnectionState.Reconnecting
    }
  }

  function emit(): void {
    if (closed) return
    state = snapshot()
    callbacks.onStateChange(state)
  }

  function ensureRoom(): Room {
    if (room !== null) return room
    const r = new Room({ adaptiveStream: true, dynacast: true })
    const onChange = (): void => {
      emit()
    }
    r.on(RoomEvent.Connected, onChange)
    r.on(RoomEvent.Disconnected, onChange)
    r.on(RoomEvent.Reconnecting, onChange)
    r.on(RoomEvent.Reconnected, onChange)
    r.on(RoomEvent.ParticipantConnected, onChange)
    r.on(RoomEvent.ParticipantDisconnected, onChange)
    r.on(RoomEvent.TrackSubscribed, onChange)
    r.on(RoomEvent.TrackUnsubscribed, onChange)
    r.on(RoomEvent.TrackPublished, onChange)
    r.on(RoomEvent.TrackUnpublished, onChange)
    r.on(RoomEvent.TrackMuted, onChange)
    r.on(RoomEvent.TrackUnmuted, onChange)
    r.on(RoomEvent.LocalTrackPublished, onChange)
    r.on(RoomEvent.LocalTrackUnpublished, onChange)
    r.on(RoomEvent.ActiveSpeakersChanged, onChange)
    r.on(RoomEvent.ParticipantMetadataChanged, onChange)
    r.on(RoomEvent.ConnectionQualityChanged, onChange)
    room = r
    return r
  }

  function requireRoom(): Room {
    if (room === null) throw new Error('尚未连接通话')
    return room
  }

  return {
    provider: 'livekit',

    async connect(url: string, token: string): Promise<void> {
      const r = ensureRoom()
      closed = false
      state = { ...createEmptyEngineState(), connection: 'connecting' }
      callbacks.onStateChange(state)
      try {
        await r.connect(url, token, { autoSubscribe: true })
      } catch (error) {
        const message = describeError(error, '无法连接音视频服务')
        callbacks.onError(message)
        throw new Error(message)
      }
      emit()
    },

    async disconnect(): Promise<void> {
      closed = true
      const r = room
      room = null
      if (r !== null) {
        try {
          r.removeAllListeners()
          await r.disconnect()
        } catch {
          // 断开失败无需上抛：引擎实例随即作废
        }
      }
      state = { ...createEmptyEngineState(), connection: 'disconnected' }
      callbacks.onStateChange(state)
    },

    async setMic(enabled: boolean): Promise<void> {
      const r = requireRoom()
      try {
        await r.localParticipant.setMicrophoneEnabled(enabled)
      } catch (error) {
        throw toDeviceError('麦克风', error)
      }
      emit()
    },

    async setCamera(enabled: boolean): Promise<void> {
      const r = requireRoom()
      try {
        await r.localParticipant.setCameraEnabled(enabled)
      } catch (error) {
        throw toDeviceError('摄像头', error)
      }
      emit()
    },

    async setScreenShare(enabled: boolean): Promise<void> {
      const r = requireRoom()
      try {
        // 不采集系统音频：各平台支持度不一，先保证画面共享稳定
        await r.localParticipant.setScreenShareEnabled(enabled, { audio: false })
      } catch (error) {
        throw toDeviceError('屏幕共享', error)
      }
      emit()
    },

    getState(): CallEngineState {
      return state
    }
  }
}
