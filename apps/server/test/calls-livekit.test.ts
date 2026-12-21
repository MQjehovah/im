import { test } from 'node:test'
import assert from 'node:assert/strict'
import { jwtVerify } from 'jose'
import { TrackType } from 'livekit-server-sdk'
import { loadConfig } from '../src/config.ts'
import {
  createLiveKitProvider,
  registerLiveKitProvider,
  type LiveKitRoomService
} from '../src/calls/livekit.ts'
import {
  createCallRtcDeps,
  createDefaultRtcRegistry,
  createRtcRegistry
} from '../src/calls/provider.ts'

const baseEnv: NodeJS.ProcessEnv = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
  SSO_ISSUER: 'https://auth.xzrobot.com',
  SSO_CLIENT_ID: 'im',
  SSO_REDIRECT_URI: 'http://127.0.0.1:8095/api/auth/oidc/callback',
  SSO_SCIM_TOKEN: 'tok',
  SESSION_SECRET: 's'.repeat(48)
}

const livekitConfig = {
  url: 'wss://livekit.example.com',
  apiUrl: 'http://127.0.0.1:7880',
  apiKey: 'testkey',
  apiSecret: 'testsecret0123456789'
}

/** 可控的假 RoomService：只实现 provider 用到的 6 个方法 */
function createFakeRoomService(overrides: Record<string, unknown> = {}): {
  service: LiveKitRoomService
  muted: Array<{ room: string; identity: string; trackSid: string; muted: boolean }>
  removed: Array<{ room: string; identity: string }>
  deleted: string[]
  created: Array<{ name: string; maxParticipants?: number }>
} {
  const muted: Array<{ room: string; identity: string; trackSid: string; muted: boolean }> = []
  const removed: Array<{ room: string; identity: string }> = []
  const deleted: string[] = []
  const created: Array<{ name: string; maxParticipants?: number }> = []
  const service = {
    createRoom: async (options: { name: string; maxParticipants?: number }) => {
      created.push({ name: options.name, maxParticipants: options.maxParticipants })
      return {}
    },
    deleteRoom: async (room: string) => {
      deleted.push(room)
    },
    getParticipant: async () => ({ tracks: [] }),
    listParticipants: async () => [],
    mutePublishedTrack: async (room: string, identity: string, trackSid: string, isMuted: boolean) => {
      muted.push({ room, identity, trackSid, muted: isMuted })
      return {}
    },
    removeParticipant: async (room: string, identity: string) => {
      removed.push({ room, identity })
    },
    ...overrides
  } as unknown as LiveKitRoomService
  return { service, muted, removed, deleted, created }
}

test('LiveKit 配置只配一半时启动失败', () => {
  assert.throws(
    () =>
      loadConfig({
        ...baseEnv,
        LIVEKIT_URL: 'wss://livekit.example.com',
        LIVEKIT_API_KEY: 'key'
      } as NodeJS.ProcessEnv),
    /必须同时配置/
  )
})

test('LiveKit 三项齐全时解析配置并推导服务端地址', () => {
  const config = loadConfig({
    ...baseEnv,
    LIVEKIT_URL: 'ws://192.168.31.45:7880/',
    LIVEKIT_API_KEY: 'key',
    LIVEKIT_API_SECRET: 'secret'
  } as NodeJS.ProcessEnv)
  assert.deepEqual(config.livekit, {
    url: 'ws://192.168.31.45:7880',
    apiUrl: 'http://192.168.31.45:7880',
    apiKey: 'key',
    apiSecret: 'secret'
  })
  assert.equal(config.callsProvider, 'livekit')
})

test('未配置 LIVEKIT 时 livekit 为 null 且默认提供方仍是 livekit', () => {
  const config = loadConfig(baseEnv)
  assert.equal(config.livekit, null)
  assert.equal(config.callsProvider, 'livekit')
})

test('LiveKit provider 签发的 token 可用 API secret 验签且包含进房 grant', async () => {
  const provider = createLiveKitProvider(livekitConfig, undefined, createFakeRoomService().service)
  assert.equal(provider.name, 'livekit')
  const creds = await provider.join({
    roomName: 'call-1',
    identity: 'u-1',
    name: '张三',
    metadata: { callId: 'call-1', role: 'host' },
    ttlSeconds: 120,
    canPublish: false
  })
  assert.equal(creds.url, 'wss://livekit.example.com')
  const secret = new TextEncoder().encode(livekitConfig.apiSecret)
  const { payload } = await jwtVerify(creds.token, secret, { issuer: livekitConfig.apiKey })
  assert.equal(payload.sub, 'u-1')
  assert.equal(payload.name, '张三')
  assert.equal(payload.metadata, JSON.stringify({ callId: 'call-1', role: 'host' }))
  assert.equal(payload.video !== undefined, true)
  const video = payload.video as Record<string, unknown>
  assert.equal(video.roomJoin, true)
  assert.equal(video.room, 'call-1')
  assert.equal(video.canPublish, false)
  assert.equal(video.canSubscribe, true)
})

test('LiveKit provider ensureRoom 忽略「房间已存在」，其它错误只告警不抛', async () => {
  const logs: string[] = []
  const fake = createFakeRoomService({
    createRoom: async () => {
      throw new Error('requested room already exists')
    }
  })
  const provider = createLiveKitProvider(livekitConfig, (_detail, message) => logs.push(message), fake.service)
  await provider.ensureRoom('call-1', { maxParticipants: 100 })
  assert.equal(logs.length, 0)

  const failing = createFakeRoomService({
    createRoom: async () => {
      throw new Error('connection refused')
    }
  })
  const provider2 = createLiveKitProvider(livekitConfig, (_detail, message) => logs.push(message), failing.service)
  await assert.doesNotReject(() => provider2.ensureRoom('call-2', { maxParticipants: 100 }))
  assert.equal(logs.length, 1)
})

test('LiveKit provider 只静音匹配类型且未静音的轨道', async () => {
  const fake = createFakeRoomService({
    getParticipant: async () => ({
      tracks: [
        { sid: 'a1', type: TrackType.AUDIO, muted: false },
        { sid: 'v1', type: TrackType.VIDEO, muted: false },
        { sid: 'a2', type: TrackType.AUDIO, muted: true }
      ]
    })
  })
  const provider = createLiveKitProvider(livekitConfig, undefined, fake.service)
  assert.equal(await provider.muteParticipant('call-1', 'u-1', 'audio'), 1)
  assert.deepEqual(fake.muted, [{ room: 'call-1', identity: 'u-1', trackSid: 'a1', muted: true }])

  fake.muted.length = 0
  assert.equal(await provider.muteParticipant('call-1', 'u-1', 'all'), 2)
  assert.deepEqual(
    fake.muted.map((item) => item.trackSid),
    ['a1', 'v1']
  )
})

test('LiveKit provider muteAll 遍历成员并在故障时返回 0', async () => {
  const fake = createFakeRoomService({
    listParticipants: async () => [
      { identity: 'u-1', tracks: [{ sid: 'a1', type: TrackType.AUDIO, muted: false }] },
      {
        identity: 'u-2',
        tracks: [
          { sid: 'a2', type: TrackType.AUDIO, muted: false },
          { sid: 'v2', type: TrackType.VIDEO, muted: false }
        ]
      }
    ]
  })
  const provider = createLiveKitProvider(livekitConfig, undefined, fake.service)
  assert.equal(await provider.muteAll('call-1', 'all'), 3)
  assert.deepEqual(
    fake.muted.map((item) => `${item.identity}:${item.trackSid}`),
    ['u-1:a1', 'u-2:a2', 'u-2:v2']
  )

  const broken = createLiveKitProvider(
    livekitConfig,
    undefined,
    createFakeRoomService({
      listParticipants: async () => {
        throw new Error('boom')
      }
    }).service
  )
  assert.equal(await broken.muteAll('call-1', 'audio'), 0)
})

test('LiveKit provider closeRoom/removeParticipant 失败时只告警不抛', async () => {
  const logs: string[] = []
  const provider = createLiveKitProvider(
    livekitConfig,
    (_detail, message) => logs.push(message),
    createFakeRoomService({
      deleteRoom: async () => {
        throw new Error('gone')
      },
      removeParticipant: async () => {
        throw new Error('gone')
      }
    }).service
  )
  await assert.doesNotReject(() => provider.closeRoom('call-1'))
  await assert.doesNotReject(() => provider.removeParticipant('call-1', 'u-1'))
  assert.equal(logs.length, 2)
})

test('RTC 注册表：重复注册报错；未知提供方启动失败；未配置 LiveKit 时 active 为 null', () => {
  const registry = createRtcRegistry()
  registerLiveKitProvider(registry)
  assert.equal(registry.has('livekit'), true)
  assert.throws(() => registerLiveKitProvider(registry), /重复注册/)
  assert.equal(registry.create('nope', { provider: 'nope', livekit: null }), null)
  assert.throws(
    () => createCallRtcDeps(registry, { provider: 'nope', livekit: null }),
    /未注册的 RTC 提供方/
  )

  const deps = createCallRtcDeps(createDefaultRtcRegistry(), {
    provider: 'livekit',
    livekit: null
  })
  assert.equal(deps.active, null)
  assert.equal(deps.get('livekit'), null)

  const configured = createCallRtcDeps(createDefaultRtcRegistry(), {
    provider: 'livekit',
    livekit: livekitConfig
  })
  assert.equal(configured.active?.name, 'livekit')
  assert.equal(configured.get('livekit'), configured.active)
})
