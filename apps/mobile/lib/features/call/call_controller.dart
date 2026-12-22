import 'dart:async';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';

import '../../core/api_client.dart';
import '../../core/app_messenger.dart';
import '../../core/call_utils.dart';
import '../../core/config.dart';
import '../../core/models.dart';
import 'call_session.dart';
import 'livekit_session.dart';

typedef CallSessionFactory = CallSession Function();

/// 手机端通话/会议状态机。
///
/// 与 Web 端 `stores/call.ts` 对齐：REST 调 `/api/*`，WS 的 `call:*` 事件由 AppState 转发进来，
/// RTC 能力通过可替换的 [CallSession] 插件完成（缺省 LiveKit）。
class CallController extends ChangeNotifier {
  CallController({
    required this.api,
    required this.selfId,
    required this.selfName,
    CallSessionFactory? sessionFactory,
  }) : _sessionFactory = sessionFactory ?? LiveKitCallSession.new;

  final ApiClient api;
  final String? Function() selfId;
  final String? Function() selfName;
  final CallSessionFactory _sessionFactory;

  CallInfo? _incoming;
  CallInfo? _call;
  String _phase = 'idle'; // idle | outgoing | connecting | connected
  CallSessionState _engineState = CallSessionState.empty();
  String? _error;
  String? _joinUrl;
  int _elapsedSeconds = 0;

  CallSession? _session;
  int _generation = 0;
  Timer? _incomingTimer;
  Timer? _outgoingTimer;
  Timer? _durationTimer;
  Timer? _ringTimer;
  DateTime? _startedAt;
  bool _disposed = false;

  // ------------------------------------------------------------------ //
  //  只读状态
  // ------------------------------------------------------------------ //

  CallInfo? get incoming => _incoming;
  CallInfo? get call => _call;
  String get phase => _phase;
  CallSessionState get engineState => _engineState;
  String? get error => _error;
  String? get joinUrl => _joinUrl;
  int get elapsedSeconds => _elapsedSeconds;
  CallSession? get session => _session;

  bool get isActive => _call != null;
  bool get isMeeting => _call?.isMeeting ?? false;
  bool get isHost => _call != null && _call!.creatorId == selfId();
  List<CallParticipantView> get participants => _engineState.participants;
  int get participantCount => _engineState.participants.length;
  bool get micOn => _engineState.localMicOn;
  bool get cameraOn => _engineState.localCameraOn;
  bool get screenOn => _engineState.localScreenOn;
  bool get reconnecting => _engineState.reconnecting;
  String get quality => _engineState.quality;
  bool get showQuality => quality == 'good' || quality == 'poor';
  String get qualityText => quality == 'poor' ? '较差' : '良好';
  String get qualityHint =>
      quality == 'poor' ? '网络较差，可尝试关闭视频或切换网络' : '当前通话质量良好';
  String get durationText => formatCallDuration(_elapsedSeconds);

  CallParticipantView? get localParticipant {
    for (final item in _engineState.participants) {
      if (item.isLocal) return item;
    }
    return null;
  }

  CallParticipantView? get remoteParticipant {
    for (final item in _engineState.participants) {
      if (!item.isLocal) return item;
    }
    return null;
  }

  CallParticipantView? get shareParticipant {
    for (final item in _engineState.participants) {
      if (item.screenOn && item.screenTrack != null) return item;
    }
    return null;
  }

  String get titleText {
    final current = _call;
    if (current == null) return '';
    return callDisplayTitle(
      kind: current.kind,
      creatorId: current.creatorId,
      creatorName: current.creatorName,
      calleeName: current.calleeName,
      title: current.title,
      selfId: selfId() ?? '',
    );
  }

  /// 1 对 1 等待接听时显示对方姓名（与 [titleText] 一致，单独命名便于界面语义清晰）
  String get peerLabel => _call == null ? '对方' : titleText;

  String get subtitle {
    final current = _call;
    if (current == null) return '';
    if (_phase == 'outgoing') return '等待对方接听…';
    if (_phase == 'connecting') return '正在连接…';
    if (current.isMeeting) {
      return '${callModeLabel(current.mode)} · $participantCount 人 · $durationText';
    }
    return '${callModeLabel(current.mode)} · $durationText';
  }

  Widget buildVideo(Object track, {bool mirror = false, BoxFit fit = BoxFit.cover}) {
    final current = _session;
    if (current == null) return const SizedBox.shrink();
    return current.buildVideo(track, mirror: mirror, fit: fit);
  }

  // ------------------------------------------------------------------ //
  //  内部工具
  // ------------------------------------------------------------------ //

  void _notify() {
    if (!_disposed) notifyListeners();
  }

  void _toast(String message) => showAppToast(message);

  String _messageOf(Object error, String fallback) {
    if (error is ApiException) return error.message;
    if (error is FormatException) return error.message;
    final text = error.toString().replaceFirst('Exception: ', '');
    return text.isEmpty ? fallback : text;
  }

  void _fireAndForget(Future<void> future) {
    unawaited(future.then((_) {}, onError: (Object _) {}));
  }

  void _startRing() {
    _stopRing();
    _ringTimer = Timer.periodic(const Duration(milliseconds: 1600), (_) {
      try {
        SystemSound.play(SystemSoundType.alert);
      } catch (_) {
        // 无系统提示音的环境忽略
      }
    });
  }

  void _stopRing() {
    _ringTimer?.cancel();
    _ringTimer = null;
  }

  void _setIncoming(CallInfo info) {
    _stopRing();
    _incomingTimer?.cancel();
    _incoming = info;
    _startRing();
    _notify();
    final created = info.createdAt;
    final remain = created == null
        ? kRingTimeoutMs
        : kRingTimeoutMs - DateTime.now().difference(created).inMilliseconds;
    _incomingTimer = Timer(Duration(milliseconds: remain < 0 ? 0 : remain), () {
      if (_incoming?.id == info.id) {
        _incoming = null;
        _stopRing();
        _incomingTimer = null;
        _notify();
      }
    });
  }

  void _clearIncoming({String? onlyId}) {
    if (onlyId != null && _incoming?.id != onlyId) return;
    _incoming = null;
    _stopRing();
    _incomingTimer?.cancel();
    _incomingTimer = null;
    _notify();
  }

  void _startDuration() {
    _durationTimer?.cancel();
    _startedAt = DateTime.now();
    _elapsedSeconds = 0;
    _durationTimer = Timer.periodic(const Duration(seconds: 1), (_) {
      final startedAt = _startedAt;
      if (startedAt == null) return;
      final next = DateTime.now().difference(startedAt).inSeconds;
      if (next != _elapsedSeconds) {
        _elapsedSeconds = next;
        _notify();
      }
    });
  }

  /// 关闭当前通话并断开引擎（不调后端、不发提示）
  void _closeActive() {
    _generation += 1;
    final current = _session;
    _session = null;
    if (current != null) {
      current.removeListener(_onSessionChanged);
      _fireAndForget(current.disconnect());
    }
    _engineState = CallSessionState.empty();
    _call = null;
    _phase = 'idle';
    _error = null;
    _joinUrl = null;
    _elapsedSeconds = 0;
    _startedAt = null;
    _outgoingTimer?.cancel();
    _outgoingTimer = null;
    _durationTimer?.cancel();
    _durationTimer = null;
    _notify();
  }

  void _onSessionChanged() {
    final session = _session;
    if (session == null) return;
    _engineState = session.state;
    if (_phase == 'connecting' && _engineState.connection == 'connected') {
      _phase = 'connected';
      _startDuration();
    } else if (_engineState.connection == 'disconnected' &&
        _call != null &&
        (_phase == 'connected' || _phase == 'connecting')) {
      final dropped = _call!;
      _closeActive();
      _toast(dropped.isMeeting ? '会议连接已断开' : '通话连接已断开');
      return;
    }
    _notify();
  }

  Future<void> _connectSession(RtcInfo rtc, {required bool mic, required bool camera}) async {
    final generation = ++_generation;
    final previous = _session;
    if (previous != null) {
      previous.removeListener(_onSessionChanged);
      _fireAndForget(previous.disconnect());
    }
    _engineState = CallSessionState.empty();
    final session = _sessionFactory();
    _session = session;
    session.addListener(_onSessionChanged);
    try {
      await session.connect(rtc.url, rtc.token);
      if (generation != _generation) return;
      _engineState = session.state;
      if (mic) {
        try {
          await session.setMic(true);
        } catch (error) {
          _toast(_messageOf(error, '麦克风开启失败'));
        }
      }
      if (generation != _generation) return;
      if (camera) {
        try {
          await session.setCamera(true);
        } catch (error) {
          _toast(_messageOf(error, '摄像头开启失败'));
        }
      }
      if (generation != _generation) return;
      _engineState = session.state;
      _notify();
    } catch (error) {
      if (generation != _generation) return;
      rethrow;
    }
  }

  // ------------------------------------------------------------------ //
  //  通话动作
  // ------------------------------------------------------------------ //

  /// 主叫发起 1 对 1 语音/视频通话
  Future<void> startDirectCall(String conversationId, String mode) async {
    if (_call != null || _phase != 'idle') {
      _toast('当前有通话进行中');
      return;
    }
    if (_incoming != null) {
      _toast('请先处理来电');
      return;
    }
    _error = null;
    try {
      final result = await api.startDirectCall(conversationId: conversationId, mode: mode);
      _call = result.call;
      _phase = 'outgoing';
      _joinUrl = null;
      _notify();
      final callId = result.call.id;
      _outgoingTimer?.cancel();
      _outgoingTimer = Timer(const Duration(milliseconds: kRingTimeoutMs), () {
        if (_call?.id != callId || _phase != 'outgoing') return;
        _closeActive();
        _toast('对方无应答');
        _fireAndForget(api.cancelCall(callId));
      });
      try {
        await _connectSession(result.rtc, mic: true, camera: mode == 'video');
      } catch (error) {
        if (_call?.id == callId) {
          _closeActive();
          _toast(_messageOf(error, '连接通话服务失败'));
          _fireAndForget(api.cancelCall(callId));
        }
      }
    } catch (error) {
      _toast(_messageOf(error, '发起通话失败'));
    }
  }

  /// 被叫接听当前来电
  Future<void> acceptCall() async {
    final pending = _incoming;
    if (pending == null) return;
    _clearIncoming(onlyId: pending.id);
    _error = null;
    try {
      final result = await api.acceptCall(pending.id);
      _call = result.call;
      _phase = 'connecting';
      _joinUrl = null;
      _notify();
      try {
        await _connectSession(result.rtc, mic: true, camera: result.call.isVideo);
      } catch (error) {
        _toast(_messageOf(error, '连接通话服务失败'));
        _closeActive();
        _fireAndForget(api.leaveCall(pending.id));
      }
    } catch (error) {
      _toast(_messageOf(error, '接听失败'));
    }
  }

  /// 被叫拒接当前来电
  Future<void> rejectCall() async {
    final pending = _incoming;
    if (pending == null) return;
    _clearIncoming(onlyId: pending.id);
    try {
      await api.rejectCall(pending.id);
    } catch (error) {
      _toast(_messageOf(error, '拒接失败'));
    }
  }

  /// 主叫取消等待中的通话
  Future<void> cancelCall() async {
    final current = _call;
    if (current == null) return;
    if (current.isMeeting) {
      await endMeeting();
      return;
    }
    _closeActive();
    try {
      await api.cancelCall(current.id);
    } catch (error) {
      _toast(_messageOf(error, '取消通话失败'));
    }
  }

  /// 主持人结束会议
  Future<void> endMeeting() async {
    final current = _call;
    if (current == null) return;
    _closeActive();
    try {
      await api.endCall(current.id);
    } catch (error) {
      _toast(_messageOf(error, '结束会议失败'));
    }
  }

  /// 挂断/离开：会议主持人为结束会议，其余为离开
  Future<void> hangUp() async {
    final current = _call;
    if (current == null) return;
    if (current.isMeeting && current.creatorId == (selfId() ?? '')) {
      await endMeeting();
      return;
    }
    _closeActive();
    _fireAndForget(api.leaveCall(current.id));
  }

  /// 创建会议（可绑定群聊发邀请卡片）并立即加入
  Future<bool> createMeeting({String? title, String? conversationId}) async {
    _error = null;
    try {
      final result = await api.createMeeting(title: title, conversationId: conversationId);
      await joinMeeting(result.call.id);
      return _call?.id == result.call.id;
    } catch (error) {
      _toast(_messageOf(error, '创建会议失败'));
      return false;
    }
  }

  /// 加入会议（卡片按钮 / 创建后自动进入）
  Future<void> joinMeeting(String callId) async {
    final id = callId.trim();
    if (id.isEmpty) return;
    if (_call?.id == id) return;
    if (_call != null || _phase != 'idle') {
      _toast('请先退出当前通话');
      return;
    }
    _error = null;
    try {
      final result = await api.joinCall(id);
      _call = result.call;
      _joinUrl = result.call.isMeeting ? _buildJoinUrl(result.call.id) : null;
      _phase = 'connecting';
      _notify();
      try {
        // 会议少发言人模式：默认静音、不开摄像头，需要发言时手动开启
        await _connectSession(result.rtc, mic: false, camera: false);
      } catch (error) {
        _toast(_messageOf(error, '连接会议失败'));
        _closeActive();
        _fireAndForget(api.leaveCall(id));
      }
    } catch (error) {
      _toast(_messageOf(error, '加入会议失败'));
    }
  }

  /// 会议分享链接由 API 基地址推导：`https://ai.xzrobot.com/im` → `https://ai.xzrobot.com/im/?call=<id>`
  String _buildJoinUrl(String callId) {
    final trimmed = AppConfig.normalizedApiBase;
    const suffix = '/api';
    final webBase = trimmed.endsWith(suffix) ? trimmed.substring(0, trimmed.length - suffix.length) : trimmed;
    if (webBase.isEmpty) return '';
    return '$webBase/?call=${Uri.encodeComponent(callId)}';
  }

  /// 登录/重连后补拉 60 秒内的未接来电
  Future<void> syncIncoming() async {
    if (_call != null || _phase != 'idle' || _incoming != null) return;
    try {
      final list = await api.incomingCalls();
      final self = selfId() ?? '';
      if (_call != null || _incoming != null) return;
      for (final item in list) {
        if (item.isDirect &&
            item.status == 'ringing' &&
            item.calleeId == self &&
            !isRingingExpired(item.createdAt)) {
          _setIncoming(item);
          return;
        }
      }
    } catch (_) {
      // 补拉失败不影响正常使用
    }
  }

  static CallInfo? _parseEventCall(dynamic raw) {
    if (raw is! Map) return null;
    try {
      return CallInfo.fromJson(Map<String, dynamic>.from(raw));
    } catch (_) {
      return null;
    }
  }

  /// 处理 WS 推送的 `call:*` 事件（由 AppState 转发）
  void handleRealtimeEvent(Map<String, dynamic> event) {
    final type = event['type'];
    if (type is! String || !type.startsWith('call:')) return;
    final data = _parseEventCall(event['call']);
    final self = selfId() ?? '';

    if (type == 'call:invited') {
      if (data == null || !data.isDirect || data.status != 'ringing') return;
      if (data.calleeId != self) return;
      if (_call != null || _phase != 'idle' || _incoming != null) {
        if (data.id != _call?.id && data.id != _incoming?.id) {
          _fireAndForget(api.rejectCall(data.id));
        }
        return;
      }
      _setIncoming(data);
      return;
    }

    if (data == null) return;

    if (type == 'call:accepted') {
      if (_incoming?.id == data.id) _clearIncoming(onlyId: data.id);
      if (_call?.id == data.id && _phase == 'outgoing') {
        _call = data;
        _phase = 'connected';
        _outgoingTimer?.cancel();
        _outgoingTimer = null;
        _startDuration();
        _notify();
      }
      return;
    }

    if (type == 'call:rejected') {
      if (_incoming?.id == data.id) _clearIncoming(onlyId: data.id);
      if (_call?.id == data.id && data.isDirect && _phase == 'outgoing') {
        _closeActive();
        _toast('对方已拒绝');
      }
      return;
    }

    if (type == 'call:cancelled') {
      if (_incoming?.id == data.id) {
        _clearIncoming(onlyId: data.id);
        _toast('对方已取消通话');
        return;
      }
      if (_call?.id == data.id) {
        _closeActive();
        _toast('通话已结束');
      }
      return;
    }

    if (type == 'call:ended') {
      if (_incoming?.id == data.id) _clearIncoming(onlyId: data.id);
      if (_call?.id == data.id) {
        final wasMeeting = data.isMeeting;
        _closeActive();
        _toast(wasMeeting ? '会议已结束' : '通话已结束');
      }
      return;
    }

    if (type == 'call:removed') {
      final callId = event['callId'];
      if (callId is String && _call?.id == callId) {
        _closeActive();
        _toast('你已被移出会议');
      }
    }
  }

  // ------------------------------------------------------------------ //
  //  设备开关 / 主持人操作
  // ------------------------------------------------------------------ //

  Future<void> toggleMic() async {
    final current = _session;
    if (current == null) return;
    try {
      await current.setMic(!micOn);
    } catch (error) {
      _toast(_messageOf(error, '麦克风操作失败'));
    }
  }

  Future<void> toggleCamera() async {
    final current = _session;
    if (current == null) return;
    try {
      await current.setCamera(!cameraOn);
    } catch (error) {
      _toast(_messageOf(error, '摄像头操作失败'));
    }
  }

  Future<void> muteParticipant(String userId) async {
    final current = _call;
    if (current == null) return;
    try {
      await api.muteParticipant(current.id, userId);
      _toast('已静音该成员');
    } catch (error) {
      _toast(_messageOf(error, '静音失败'));
    }
  }

  Future<void> muteAll() async {
    final current = _call;
    if (current == null) return;
    try {
      await api.muteAll(current.id);
      _toast('已全员静音');
    } catch (error) {
      _toast(_messageOf(error, '全员静音失败'));
    }
  }

  Future<void> removeParticipant(String userId) async {
    final current = _call;
    if (current == null) return;
    try {
      await api.removeParticipant(current.id, userId);
      _toast('已移出会议');
    } catch (error) {
      _toast(_messageOf(error, '移出成员失败'));
    }
  }

  Future<void> copyMeetingLink() async {
    final link = _joinUrl;
    if (link == null || link.isEmpty) return;
    try {
      await Clipboard.setData(ClipboardData(text: link));
      _toast('会议链接已复制');
    } catch (_) {
      _toast('复制失败，请稍后重试');
    }
  }

  /// 登出/切换账号：关闭所有通话状态
  void reset() {
    _incoming = null;
    _stopRing();
    _incomingTimer?.cancel();
    _incomingTimer = null;
    _closeActive();
  }

  @override
  void dispose() {
    _disposed = true;
    _stopRing();
    _incomingTimer?.cancel();
    _outgoingTimer?.cancel();
    _durationTimer?.cancel();
    final current = _session;
    _session = null;
    if (current != null) {
      current.removeListener(_onSessionChanged);
      _fireAndForget(current.disconnect());
      current.dispose();
    }
    super.dispose();
  }
}
