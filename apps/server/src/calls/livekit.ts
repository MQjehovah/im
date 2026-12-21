import { AccessToken, RoomServiceClient, TrackType } from 'livekit-server-sdk'
import type { LiveKitConfig } from '../config.ts'
import type {
  CallLog,
  MuteKind,
  RtcConfigBundle,
  RtcJoinCredentials,
  RtcJoinInput,
  RtcProvider,
  RtcRegistry
} from './provider.ts'

/**
 * LiveKit 提供方插件（注册名 `livekit`）。
 *
 * 这是 `RtcProvider` 契约的第一个实现，也是唯一直接 import `livekit-server-sdk` 的文件：
 * - token 用官方 `AccessToken` 签发（HS256，apiKey/apiSecret 与 LiveKit 服务端一致）；
 * - 房间管理 / 静音 / 移人走 LiveKit 的 RoomService Twirp HTTP 接口，地址必须直连 LiveKit；
 * - RoomService 调用失败只告警不抛错：通话记录已经落库、token 本地签发不依赖 RoomService，
 *   不能因为管理操作失败让主流程 500。
 */

/** 服务端调用 LiveKit 的房间管理客户端类型别名，便于单测替换 */
export type LiveKitRoomService = Pick<
  RoomServiceClient,
  | 'createRoom'
  | 'deleteRoom'
  | 'getParticipant'
  | 'listParticipants'
  | 'mutePublishedTrack'
  | 'removeParticipant'
>

/** 创建 LiveKit 提供方实例；可注入 roomService 便于单测（缺省按配置创建真实客户端） */
export function createLiveKitProvider(
  config: LiveKitConfig,
  log?: CallLog,
  roomServiceOverride?: LiveKitRoomService
): RtcProvider {
  const roomService =
    roomServiceOverride ?? new RoomServiceClient(config.apiUrl, config.apiKey, config.apiSecret)

  async function muteTracks(
    roomName: string,
    identity: string,
    tracks: ReadonlyArray<{ sid: string; type: TrackType; muted: boolean }>,
    kind: MuteKind
  ): Promise<number> {
    let muted = 0
    for (const track of tracks) {
      const matched =
        kind === 'all'
          ? track.type === TrackType.AUDIO || track.type === TrackType.VIDEO
          : kind === 'audio'
            ? track.type === TrackType.AUDIO
            : track.type === TrackType.VIDEO
      if (!matched || track.muted) continue
      try {
        await roomService.mutePublishedTrack(roomName, identity, track.sid, true)
        muted += 1
      } catch (error) {
        log?.(
          { err: describeError(error), roomName, identity, trackSid: track.sid },
          'LiveKit 静音轨道失败'
        )
      }
    }
    return muted
  }

  return {
    name: 'livekit',

    async join(input: RtcJoinInput): Promise<RtcJoinCredentials> {
      const at = new AccessToken(config.apiKey, config.apiSecret, {
        identity: input.identity,
        name: input.name,
        ttl: input.ttlSeconds ?? 2 * 60 * 60,
        ...(input.metadata === undefined ? {} : { metadata: JSON.stringify(input.metadata) })
      })
      at.addGrant({
        roomJoin: true,
        room: input.roomName,
        canPublish: input.canPublish ?? true,
        canSubscribe: true,
        canPublishData: true
      })
      return { url: config.url, token: await at.toJwt() }
    },

    async ensureRoom(roomName: string, options: { maxParticipants: number }): Promise<void> {
      try {
        await roomService.createRoom({
          name: roomName,
          maxParticipants: options.maxParticipants,
          // 房间空置 5 分钟后自动回收；参会者短暂重连有 20 秒宽限
          emptyTimeout: 300,
          departureTimeout: 20
        })
      } catch (error) {
        if (isAlreadyExists(error)) return
        log?.({ err: describeError(error), roomName }, 'LiveKit 创建房间失败（忽略，进房时会自动建房）')
      }
    },

    async closeRoom(roomName: string): Promise<void> {
      try {
        await roomService.deleteRoom(roomName)
      } catch (error) {
        log?.({ err: describeError(error), roomName }, 'LiveKit 关闭房间失败')
      }
    },

    async muteParticipant(roomName: string, identity: string, kind: MuteKind): Promise<number> {
      try {
        const participant = await roomService.getParticipant(roomName, identity)
        return await muteTracks(roomName, identity, participant.tracks, kind)
      } catch (error) {
        log?.({ err: describeError(error), roomName, identity }, 'LiveKit 静音成员失败')
        return 0
      }
    },

    async muteAll(roomName: string, kind: MuteKind): Promise<number> {
      try {
        const participants = await roomService.listParticipants(roomName)
        let muted = 0
        for (const participant of participants) {
          muted += await muteTracks(roomName, participant.identity, participant.tracks, kind)
        }
        return muted
      } catch (error) {
        log?.({ err: describeError(error), roomName }, 'LiveKit 全员静音失败')
        return 0
      }
    },

    async removeParticipant(roomName: string, identity: string): Promise<void> {
      try {
        await roomService.removeParticipant(roomName, identity)
      } catch (error) {
        log?.({ err: describeError(error), roomName, identity }, 'LiveKit 移出成员失败')
      }
    }
  }
}

/** 把 LiveKit provider 注册进注册表；工厂在未配置 LIVEKIT_* 时返回 null（功能关闭） */
export function registerLiveKitProvider(registry: RtcRegistry): void {
  registry.register('livekit', (bundle: RtcConfigBundle, log?: CallLog) =>
    bundle.livekit === null ? null : createLiveKitProvider(bundle.livekit, log)
  )
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 判断「房间已存在」类错误：createRoom 撞名不是故障 */
function isAlreadyExists(error: unknown): boolean {
  const message = describeError(error).toLowerCase()
  return message.includes('already exists') || message.includes('duplicate')
}
