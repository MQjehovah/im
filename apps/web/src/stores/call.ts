import { computed, ref, shallowRef } from 'vue'
import { defineStore } from 'pinia'
import { ElMessage } from 'element-plus'
import { api, ApiError } from '../api.ts'
import { withBase } from '../lib/base.ts'
import {
  RING_TIMEOUT_MS,
  buildMeetingLink,
  callDisplayTitle,
  callModeLabel,
  formatCallDuration,
  isCallLike,
  isRingingExpired,
  type CallLike
} from '../lib/call.ts'
import { createEngine, registerCallEngine } from '../lib/defaultCallEngine.ts'
import {
  createEmptyEngineState,
  type CallEngine,
  type CallEngineState
} from '../lib/callEngine.ts'
import { useSessionStore } from './session.ts'
import { useCallHistoryStore } from './callHistory.ts'

export { registerCallEngine }

/** 通话阶段：idle 无通话；outgoing 主叫等待接听；connecting 连接中；connected 通话中 */
export type CallPhase = 'idle' | 'outgoing' | 'connecting' | 'connected'

/** 服务端签发的进房凭证（提供方无关） */
export interface RtcInfo {
  provider: string
  url: string
  token: string
}

export interface CallRtcResponse {
  call: CallLike
  rtc: RtcInfo
}

export interface MeetingCreateInput {
  title: string
  conversationId: string | null
}

export interface MeetingCreateResponse {
  call: CallLike
  joinUrl: string
}

export interface IncomingCallsResponse {
  calls: CallLike[]
  unseenMissedCount?: number
}

/** 来电铃声句柄（WebAudio 合成双音提示，无资源依赖；失败静默） */
interface RingtoneHandle {
  stop: () => void
}

function startRingtone(): RingtoneHandle {
  let timer: number | null = null
  let ctx: AudioContext | null = null
  try {
    const w = window as typeof window & { webkitAudioContext?: typeof AudioContext }
    const AudioCtor = w.AudioContext ?? w.webkitAudioContext
    if (AudioCtor !== undefined) {
      ctx = new AudioCtor()
      const beep = (): void => {
        const current = ctx
        if (current === null) return
        try {
          if (current.state === 'suspended') void current.resume().catch(() => {})
          const now = current.currentTime
          for (const [index, freq] of [880, 660].entries()) {
            const osc = current.createOscillator()
            const gain = current.createGain()
            osc.type = 'sine'
            osc.frequency.value = freq
            const at = now + index * 0.32
            gain.gain.setValueAtTime(0.0001, at)
            gain.gain.exponentialRampToValueAtTime(0.08, at + 0.03)
            gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.28)
            osc.connect(gain)
            gain.connect(current.destination)
            osc.start(at)
            osc.stop(at + 0.3)
          }
        } catch {
          // 音频调度失败不影响来电弹窗
        }
      }
      beep()
      timer = window.setInterval(beep, 1600)
    }
  } catch {
    // 无 WebAudio 的环境静音处理
  }
  return {
    stop(): void {
      if (timer !== null) {
        window.clearInterval(timer)
        timer = null
      }
      if (ctx !== null) {
        const current = ctx
        ctx = null
        void current.close().catch(() => {})
      }
    }
  }
}

function messageOf(error: unknown, fallback: string): string {
  if (error instanceof ApiError) return error.message
  if (error instanceof Error && error.message !== '') return error.message
  return fallback
}

/**
 * 通话/会议全局状态机。
 *
 * 只与三样东西交互：
 * - REST：`/api/calls/*`（发起/接听/拒接/加入/离开/主持人控制）；
 * - WS：chat store 把 `call:*` 事件转进来（`handleRealtimeEvent`）；
 * - 通话引擎插件：`createEngine(provider, callbacks)`（缺省 LiveKit）。
 */
export const useCallStore = defineStore('call', () => {
  const session = useSessionStore()

  // 来电（仅 1 对 1 被叫）
  const incoming = ref<CallLike | null>(null)
  // 当前通话/会议（来电铃响时仍为 null，接听后才有）
  const call = ref<CallLike | null>(null)
  const phase = ref<CallPhase>('idle')
  // 引擎快照含 MediaStreamTrack，用 shallowRef 避免深层代理
  const engineState = shallowRef<CallEngineState>(createEmptyEngineState())
  const error = ref('')
  /** 会议分享链接（仅会议） */
  const joinUrl = ref('')
  const elapsed = ref(0)

  let engine: CallEngine | null = null
  let engineGeneration = 0
  let ringtone: RingtoneHandle | null = null
  let incomingTimer: number | null = null
  let outgoingTimer: number | null = null
  let durationTimer: number | null = null
  let startedAt = 0

  const selfId = computed(() => session.user?.id ?? '')
  const isActive = computed(() => call.value !== null)
  const isMeeting = computed(() => call.value?.kind === 'meeting')
  const isHost = computed(
    () => call.value !== null && call.value.creatorId === selfId.value
  )
  const title = computed(() =>
    call.value === null ? '' : callDisplayTitle(call.value, selfId.value)
  )
  const participants = computed(() => engineState.value.participants)
  const participantCount = computed(() => participants.value.length)
  const localParticipant = computed(
    () => participants.value.find((item) => item.isLocal) ?? null
  )
  const micOn = computed(() => engineState.value.localMicOn)
  const cameraOn = computed(() => engineState.value.localCameraOn)
  const screenOn = computed(() => engineState.value.localScreenOn)
  const quality = computed(() => engineState.value.quality)
  const reconnecting = computed(() => engineState.value.reconnecting)
  const shareParticipant = computed(
    () => participants.value.find((item) => item.screenOn && item.screenTrack !== null) ?? null
  )
  const durationText = computed(() => formatCallDuration(elapsed.value))
  const subtitle = computed(() => {
    const current = call.value
    if (current === null) return ''
    if (phase.value === 'outgoing') return '等待对方接听…'
    if (phase.value === 'connecting') return '正在连接…'
    if (current.kind === 'meeting') {
      return `${callModeLabel(current.mode)} · ${participantCount.value} 人 · ${durationText.value}`
    }
    return `${callModeLabel(current.mode)} · ${durationText.value}`
  })

  function stopRingtone(): void {
    ringtone?.stop()
    ringtone = null
  }

  function clearIncomingTimer(): void {
    if (incomingTimer !== null) {
      window.clearTimeout(incomingTimer)
      incomingTimer = null
    }
  }

  function clearOutgoingTimer(): void {
    if (outgoingTimer !== null) {
      window.clearTimeout(outgoingTimer)
      outgoingTimer = null
    }
  }

  function clearDurationTimer(): void {
    if (durationTimer !== null) {
      window.clearInterval(durationTimer)
      durationTimer = null
    }
  }

  function startDuration(): void {
    clearDurationTimer()
    startedAt = Date.now()
    elapsed.value = 0
    durationTimer = window.setInterval(() => {
      elapsed.value = Math.floor((Date.now() - startedAt) / 1000)
    }, 1000)
  }

  function clearIncoming(onlyId?: string): void {
    if (onlyId !== undefined && incoming.value?.id !== onlyId) return
    incoming.value = null
    stopRingtone()
    clearIncomingTimer()
  }

  function setIncoming(next: CallLike): void {
    stopRingtone()
    clearIncomingTimer()
    incoming.value = next
    ringtone = startRingtone()
    const created = Date.parse(next.createdAt)
    const remain = Number.isNaN(created)
      ? RING_TIMEOUT_MS
      : Math.max(0, RING_TIMEOUT_MS - (Date.now() - created))
    incomingTimer = window.setTimeout(() => {
      if (incoming.value?.id === next.id) {
        incoming.value = null
        stopRingtone()
        incomingTimer = null
      }
    }, remain)
  }

  /** 关闭当前通话并断开引擎（不调后端，不发提示） */
  function closeActive(): void {
    engineGeneration += 1
    const currentEngine = engine
    engine = null
    if (currentEngine !== null) {
      void currentEngine.disconnect().catch(() => {})
    }
    engineState.value = createEmptyEngineState()
    call.value = null
    phase.value = 'idle'
    error.value = ''
    joinUrl.value = ''
    elapsed.value = 0
    clearOutgoingTimer()
    clearDurationTimer()
  }

  /** 创建引擎并连接；`devices` 控制连上后是否自动开麦/开摄像头 */
  async function connectEngine(
    rtc: RtcInfo,
    devices: { mic: boolean; camera: boolean }
  ): Promise<void> {
    const generation = ++engineGeneration
    engineState.value = createEmptyEngineState()
    const nextEngine = createEngine(rtc.provider, {
      onStateChange(state): void {
        if (generation !== engineGeneration) return
        engineState.value = state
        if (state.connection === 'connected' && phase.value === 'connecting') {
          phase.value = 'connected'
          startDuration()
        } else if (
          state.connection === 'disconnected' &&
          call.value !== null &&
          (phase.value === 'connected' || phase.value === 'connecting')
        ) {
          // 非主动断开的掉线（被移出房间/房间被关闭/服务重启）：关闭界面并提示
          const dropped = call.value
          closeActive()
          ElMessage.info(dropped.kind === 'meeting' ? '会议连接已断开' : '通话连接已断开')
        }
      },
      onError(message): void {
        if (generation !== engineGeneration) return
        error.value = message
      }
    })
    engine = nextEngine
    await nextEngine.connect(rtc.url, rtc.token)
    if (generation !== engineGeneration) return
    engineState.value = nextEngine.getState()
    if (devices.mic) {
      try {
        await nextEngine.setMic(true)
      } catch (err) {
        ElMessage.warning(messageOf(err, '麦克风开启失败'))
      }
    }
    if (generation !== engineGeneration) return
    if (devices.camera) {
      try {
        await nextEngine.setCamera(true)
      } catch (err) {
        ElMessage.warning(messageOf(err, '摄像头开启失败'))
      }
    }
  }

  /** 主叫发起 1 对 1 语音/视频通话 */
  async function startDirectCall(
    conversationId: string,
    mode: 'voice' | 'video'
  ): Promise<void> {
    if (call.value !== null || phase.value !== 'idle') {
      ElMessage.warning('当前有通话进行中')
      return
    }
    if (incoming.value !== null) {
      ElMessage.warning('请先处理来电')
      return
    }
    error.value = ''
    try {
      const result = await api.post<CallRtcResponse>('/api/calls/direct', {
        conversationId,
        mode
      })
      if (!isCallLike(result.call) || typeof result.rtc?.token !== 'string') {
        throw new ApiError(500, '通话响应格式有误')
      }
      call.value = result.call
      phase.value = 'outgoing'
      joinUrl.value = ''
      const callId = result.call.id
      // 客户端兜底取消：即使 WS 丢事件也不会一直响铃
      outgoingTimer = window.setTimeout(() => {
        if (call.value?.id !== callId || phase.value !== 'outgoing') return
        closeActive()
        ElMessage.info('对方无应答')
        void api.post(`/api/calls/${encodeURIComponent(callId)}/cancel`).catch(() => {})
      }, RING_TIMEOUT_MS)
      try {
        await connectEngine(result.rtc, { mic: true, camera: mode === 'video' })
      } catch (err) {
        if (call.value?.id === callId) {
          closeActive()
          ElMessage.error(messageOf(err, '连接通话服务失败'))
          void api.post(`/api/calls/${encodeURIComponent(callId)}/cancel`).catch(() => {})
        }
      }
    } catch (err) {
      ElMessage.error(messageOf(err, '发起通话失败'))
    }
  }

  /** 被叫接听当前来电 */
  async function acceptCall(): Promise<void> {
    const pending = incoming.value
    if (pending === null) return
    clearIncoming(pending.id)
    error.value = ''
    try {
      const result = await api.post<CallRtcResponse>(
        `/api/calls/${encodeURIComponent(pending.id)}/accept`
      )
      if (!isCallLike(result.call) || typeof result.rtc?.token !== 'string') {
        throw new ApiError(500, '通话响应格式有误')
      }
      call.value = result.call
      phase.value = 'connecting'
      joinUrl.value = ''
      try {
        await connectEngine(result.rtc, { mic: true, camera: result.call.mode === 'video' })
      } catch (err) {
        ElMessage.error(messageOf(err, '连接通话服务失败'))
        closeActive()
        void api.post(`/api/calls/${encodeURIComponent(pending.id)}/leave`).catch(() => {})
      }
    } catch (err) {
      ElMessage.error(messageOf(err, '接听失败'))
    }
  }

  /** 被叫拒接当前来电 */
  async function rejectCall(): Promise<void> {
    const pending = incoming.value
    if (pending === null) return
    clearIncoming(pending.id)
    try {
      await api.post(`/api/calls/${encodeURIComponent(pending.id)}/reject`)
    } catch (err) {
      ElMessage.error(messageOf(err, '拒接失败'))
    }
  }

  /** 主叫取消等待中的通话 */
  async function cancelCall(): Promise<void> {
    const current = call.value
    if (current === null) return
    if (current.kind === 'meeting') {
      await endMeeting()
      return
    }
    closeActive()
    try {
      await api.post(`/api/calls/${encodeURIComponent(current.id)}/cancel`)
    } catch (err) {
      ElMessage.error(messageOf(err, '取消通话失败'))
    }
  }

  /** 主持人结束会议（其他人收到 call:ended 后关闭界面） */
  async function endMeeting(): Promise<void> {
    const current = call.value
    if (current === null) return
    closeActive()
    try {
      await api.post(`/api/calls/${encodeURIComponent(current.id)}/end`)
    } catch (err) {
      ElMessage.error(messageOf(err, '结束会议失败'))
    }
  }

  /** 挂断/离开当前通话：会议主持人为结束会议，其余为离开 */
  async function hangUp(): Promise<void> {
    const current = call.value
    if (current === null) return
    if (current.kind === 'meeting' && current.creatorId === selfId.value) {
      await endMeeting()
      return
    }
    closeActive()
    try {
      await api.post(`/api/calls/${encodeURIComponent(current.id)}/leave`)
    } catch {
      // 已结束/已被移出等情况忽略：界面已经关闭
    }
  }

  /** 创建会议（可绑定群聊发邀请卡片）并立即加入 */
  async function createMeeting(input: MeetingCreateInput): Promise<boolean> {
    error.value = ''
    try {
      const result = await api.post<MeetingCreateResponse>('/api/calls/meeting', {
        title: input.title,
        conversationId: input.conversationId
      })
      if (!isCallLike(result.call)) throw new ApiError(500, '会议响应格式有误')
      await joinMeeting(result.call.id)
      return call.value?.id === result.call.id
    } catch (err) {
      ElMessage.error(messageOf(err, '创建会议失败'))
      return false
    }
  }

  /** 通过会议 id 加入会议（卡片按钮 / 会议链接 / 创建后自动进入） */
  async function joinMeeting(callId: string): Promise<void> {
    const id = callId.trim()
    if (id === '') return
    if (call.value?.id === id) return
    if (call.value !== null || phase.value !== 'idle') {
      ElMessage.warning('请先退出当前通话')
      return
    }
    error.value = ''
    try {
      const result = await api.post<CallRtcResponse>(
        `/api/calls/${encodeURIComponent(id)}/join`
      )
      if (!isCallLike(result.call) || typeof result.rtc?.token !== 'string') {
        throw new ApiError(500, '通话响应格式有误')
      }
      call.value = result.call
      joinUrl.value =
        result.call.kind === 'meeting'
          ? buildMeetingLink(window.location.origin, withBase('/'), result.call.id)
          : ''
      phase.value = 'connecting'
      try {
        // 会议少发言人模式：所有人默认静音、不开摄像头，需要发言时手动开启
        await connectEngine(result.rtc, { mic: false, camera: false })
      } catch (err) {
        ElMessage.error(messageOf(err, '连接会议失败'))
        closeActive()
        void api.post(`/api/calls/${encodeURIComponent(id)}/leave`).catch(() => {})
      }
    } catch (err) {
      ElMessage.error(messageOf(err, '加入会议失败'))
    }
  }

  /** 登录/重连后补拉 60 秒内的未接来电（WS 漏事件兜底） */
  async function syncIncoming(): Promise<void> {
    if (call.value !== null || phase.value !== 'idle' || incoming.value !== null) return
    try {
      const result = await api.get<IncomingCallsResponse>('/api/calls/incoming')
      if (typeof result.unseenMissedCount === 'number') {
        useCallHistoryStore().unseenMissedCount = result.unseenMissedCount
      }
      const self = selfId.value
      const first = (result.calls ?? []).find(
        (item) =>
          isCallLike(item) &&
          item.kind === 'direct' &&
          item.status === 'ringing' &&
          item.calleeId === self &&
          !isRingingExpired(item.createdAt)
      )
      if (first !== undefined && incoming.value === null && call.value === null) {
        setIncoming(first)
      }
    } catch {
      // 补拉失败不影响正常使用
    }
  }

  interface RealtimeCallEvent {
    type?: unknown
    call?: unknown
    callId?: unknown
  }

  /** 处理 WS 推送的 `call:*` 事件（由 chat store 转发） */
  function handleRealtimeEvent(raw: unknown): void {
    if (typeof raw !== 'object' || raw === null) return
    const event = raw as RealtimeCallEvent
    if (typeof event.type !== 'string' || !event.type.startsWith('call:')) return
    const data = isCallLike(event.call) ? event.call : null
    const self = selfId.value

    if (event.type === 'call:invited') {
      if (data === null || data.kind !== 'direct' || data.status !== 'ringing') return
      if (data.calleeId !== self) return
      if (call.value !== null || phase.value !== 'idle' || incoming.value !== null) {
        // 正在通话/呼叫/已有来电：自动拒接这一通，别让对方空等 60 秒
        if (data.id !== call.value?.id && data.id !== incoming.value?.id) {
          void api.post(`/api/calls/${encodeURIComponent(data.id)}/reject`).catch(() => {})
        }
        return
      }
      setIncoming(data)
      return
    }

    if (data === null) return

    if (event.type === 'call:accepted') {
      if (incoming.value?.id === data.id) clearIncoming(data.id)
      if (call.value?.id === data.id && phase.value === 'outgoing') {
        call.value = data
        phase.value = 'connected'
        clearOutgoingTimer()
        startDuration()
      }
      return
    }

    if (event.type === 'call:rejected') {
      if (incoming.value?.id === data.id) clearIncoming(data.id)
      if (call.value?.id === data.id && data.kind === 'direct' && phase.value === 'outgoing') {
        closeActive()
        ElMessage.info('对方已拒绝')
      }
      return
    }

    if (event.type === 'call:cancelled') {
      if (incoming.value?.id === data.id) {
        clearIncoming(data.id)
        ElMessage.info('对方已取消通话')
        // 主叫取消对被叫是未接来电：刷新角标并在通话页已打开时刷新列表
        if (data.kind === 'direct' && data.calleeId === self && data.creatorId !== self) {
          const history = useCallHistoryStore()
          void history.refreshUnseen()
          void history.reloadIfLoaded()
        }
        return
      }
      if (call.value?.id === data.id) {
        closeActive()
        ElMessage.info('通话已结束')
      }
      return
    }

    if (event.type === 'call:ended') {
      if (incoming.value?.id === data.id) clearIncoming(data.id)
      if (data.kind === 'direct' && data.calleeId === self && data.status === 'missed') {
        const history = useCallHistoryStore()
        void history.refreshUnseen()
        void history.reloadIfLoaded()
      }
      if (call.value?.id === data.id) {
        const wasMeeting = data.kind === 'meeting'
        closeActive()
        ElMessage.info(wasMeeting ? '会议已结束' : '通话已结束')
      }
      return
    }

    if (event.type === 'call:removed') {
      if (typeof event.callId === 'string' && call.value?.id === event.callId) {
        closeActive()
        ElMessage.warning('你已被移出会议')
      }
    }
  }

  async function toggleMic(): Promise<void> {
    if (engine === null) return
    try {
      await engine.setMic(!micOn.value)
    } catch (err) {
      ElMessage.warning(messageOf(err, '麦克风操作失败'))
    }
  }

  async function toggleCamera(): Promise<void> {
    if (engine === null) return
    try {
      await engine.setCamera(!cameraOn.value)
    } catch (err) {
      ElMessage.warning(messageOf(err, '摄像头操作失败'))
    }
  }

  async function toggleScreenShare(): Promise<void> {
    if (engine === null) return
    try {
      await engine.setScreenShare(!screenOn.value)
    } catch (err) {
      ElMessage.warning(messageOf(err, '屏幕共享失败'))
    }
  }

  async function muteParticipant(userId: string): Promise<void> {
    const current = call.value
    if (current === null) return
    try {
      await api.post(
        `/api/calls/${encodeURIComponent(current.id)}/participants/${encodeURIComponent(userId)}/mute`,
        { kind: 'all' }
      )
      ElMessage.success('已静音该成员')
    } catch (err) {
      ElMessage.error(messageOf(err, '静音失败'))
    }
  }

  async function muteAll(): Promise<void> {
    const current = call.value
    if (current === null) return
    try {
      await api.post(`/api/calls/${encodeURIComponent(current.id)}/mute-all`, {
        kind: 'audio'
      })
      ElMessage.success('已全员静音')
    } catch (err) {
      ElMessage.error(messageOf(err, '全员静音失败'))
    }
  }

  async function removeParticipant(userId: string): Promise<void> {
    const current = call.value
    if (current === null) return
    try {
      await api.post(
        `/api/calls/${encodeURIComponent(current.id)}/participants/${encodeURIComponent(userId)}/remove`
      )
      ElMessage.success('已移出会议')
    } catch (err) {
      ElMessage.error(messageOf(err, '移出成员失败'))
    }
  }

  async function copyMeetingLink(): Promise<void> {
    if (joinUrl.value === '') return
    try {
      await navigator.clipboard.writeText(joinUrl.value)
      ElMessage.success('会议链接已复制')
    } catch {
      ElMessage.warning('复制失败，请手动复制会议链接')
    }
  }

  /** 登出/切换账号：关闭所有通话状态 */
  function reset(): void {
    clearIncoming()
    closeActive()
    incoming.value = null
  }

  return {
    incoming,
    call,
    phase,
    engineState,
    error,
    joinUrl,
    elapsed,
    selfId,
    isActive,
    isMeeting,
    isHost,
    title,
    subtitle,
    participants,
    participantCount,
    localParticipant,
    micOn,
    cameraOn,
    screenOn,
    quality,
    reconnecting,
    shareParticipant,
    activeSpeakerIds: computed(() => engineState.value.activeSpeakerIds),
    durationText,
    startDirectCall,
    acceptCall,
    rejectCall,
    cancelCall,
    hangUp,
    endMeeting,
    createMeeting,
    joinMeeting,
    syncIncoming,
    handleRealtimeEvent,
    toggleMic,
    toggleCamera,
    toggleScreenShare,
    muteParticipant,
    muteAll,
    removeParticipant,
    copyMeetingLink,
    reset
  }
})
