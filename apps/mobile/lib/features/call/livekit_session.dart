import 'dart:convert';

import 'package:flutter/widgets.dart' hide ConnectionState;
import 'package:livekit_client/livekit_client.dart';

import 'call_session.dart';

/// LiveKit 提供方实现（注册名 `livekit`）。
/// 这是手机端唯一直接使用 `livekit_client` Room/Track 类型的文件：
/// 把房间状态折叠成 `CallSessionState`，视频渲染封装成 `buildVideo`。
class LiveKitCallSession extends CallSession {
  Room? _room;
  CallSessionState _state = CallSessionState.empty();
  bool _closed = false;
  bool _disposed = false;

  @override
  String get provider => 'livekit';

  @override
  CallSessionState get state => _state;

  void _notifySafe() {
    if (!_disposed) notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    super.dispose();
  }

  void _onRoomChanged() {
    _emit();
  }

  void _emit() {
    if (_closed) return;
    _state = _snapshot();
    _notifySafe();
  }

  static String _connectionName(ConnectionState state) {
    switch (state) {
      case ConnectionState.connected:
        return 'connected';
      case ConnectionState.connecting:
        return 'connecting';
      case ConnectionState.reconnecting:
        return 'reconnecting';
      case ConnectionState.disconnected:
        return 'disconnected';
    }
  }

  static String _roleOf(String? metadata) {
    if (metadata == null || metadata.isEmpty) return 'member';
    try {
      final decoded = jsonDecode(metadata);
      if (decoded is Map && decoded['role'] == 'host') return 'host';
    } catch (_) {
      // 元数据不是 JSON 时按普通成员处理
    }
    return 'member';
  }

  CallParticipantView _buildView(Participant<dynamic> participant,
      {required bool isLocal, required Set<String> active}) {
    Object? cameraTrack;
    Object? screenTrack;
    var micOn = false;
    var cameraOn = false;
    var screenOn = false;

    for (final publication in participant.trackPublications.values) {
      final track = publication.track;
      if (publication.muted || track == null) continue;
      if (publication.kind == TrackType.VIDEO && track is VideoTrack) {
        if (publication.source == TrackSource.screenShareVideo) {
          screenTrack = track;
          screenOn = true;
        } else if (publication.source == TrackSource.camera) {
          cameraTrack = track;
          cameraOn = true;
        }
      } else if (publication.kind == TrackType.AUDIO &&
          publication.source == TrackSource.microphone) {
        micOn = true;
      }
    }

    final displayName = participant.name.trim().isEmpty ? participant.identity : participant.name.trim();
    return CallParticipantView(
      identity: participant.identity,
      name: displayName,
      isLocal: isLocal,
      role: _roleOf(participant.metadata),
      isSpeaking: participant.isSpeaking || active.contains(participant.identity),
      micOn: micOn,
      cameraOn: cameraOn,
      screenOn: screenOn,
      cameraTrack: cameraTrack,
      screenTrack: screenTrack,
    );
  }

  static String _qualityOf(ConnectionQuality q) => switch (q) {
        ConnectionQuality.excellent => 'excellent',
        ConnectionQuality.good => 'good',
        ConnectionQuality.poor => 'poor',
        _ => 'unknown',
      };

  static String _combineQuality(List<String> list) {
    final known = list.where((q) => q != 'unknown').toList();
    if (known.isEmpty) return 'unknown';
    if (known.contains('poor')) return 'poor';
    if (known.contains('good')) return 'good';
    return 'excellent';
  }

  CallSessionState _snapshot() {
    final room = _room;
    if (room == null) return _state;
    final active = room.activeSpeakers.map((p) => p.identity).toSet();
    final views = <CallParticipantView>[];
    final local = room.localParticipant;
    if (local != null) {
      views.add(_buildView(local, isLocal: true, active: active));
    }
    final remotes = room.remoteParticipants.values.toList()
      ..sort((a, b) => a.joinedAt.compareTo(b.joinedAt));
    for (final remote in remotes) {
      views.add(_buildView(remote, isLocal: false, active: active));
    }
    final localView = local == null || views.isEmpty ? null : views.first;
    final qualities = <String>[
      if (local != null) _qualityOf(local.connectionQuality),
      for (final remote in remotes) _qualityOf(remote.connectionQuality),
    ];
    return CallSessionState(
      connection: _connectionName(room.connectionState),
      selfIdentity: local?.identity ?? '',
      localMicOn: localView?.micOn ?? false,
      localCameraOn: localView?.cameraOn ?? false,
      localScreenOn: localView?.screenOn ?? false,
      participants: views,
      activeSpeakerIds: active.toList(),
      quality: _combineQuality(qualities),
    );
  }

  static String _describe(Object error) {
    final text = error.toString().replaceFirst('Exception: ', '');
    return text.isEmpty ? '未知错误' : text;
  }

  static String _deviceError(String device, Object error) {
    final text = _describe(error);
    // 权限/设备类失败给出中文提示，其余保留原始原因便于排查
    if (text.contains('Permission') || text.contains('permission') || text.contains('NotAllowed')) {
      return '$device权限被拒绝，请在系统设置中允许';
    }
    if (text.contains('NotFound') || text.contains('not found')) {
      return '未找到可用的$device设备';
    }
    return '$device操作失败：$text';
  }

  @override
  Future<void> connect(String url, String token) async {
    final room = Room();
    _room = room;
    _closed = false;
    room.addListener(_onRoomChanged);
    _state = CallSessionState.empty();
    _notifySafe();
    try {
      await room.connect(url, token);
    } catch (error) {
      throw Exception('无法连接音视频服务：${_describe(error)}');
    }
    _emit();
  }

  @override
  Future<void> disconnect() async {
    _closed = true;
    final room = _room;
    _room = null;
    if (room != null) {
      room.removeListener(_onRoomChanged);
      try {
        await room.disconnect();
      } catch (_) {
        // 断开失败无需上抛：会话随即作废
      }
      try {
        await room.dispose();
      } catch (_) {
        // 释放失败忽略
      }
    }
    _state = CallSessionState.empty();
    _notifySafe();
  }

  @override
  Future<void> setMic(bool enabled) async {
    final room = _room;
    if (room == null) throw Exception('尚未连接通话');
    try {
      await room.localParticipant?.setMicrophoneEnabled(enabled);
    } catch (error) {
      throw Exception(_deviceError('麦克风', error));
    }
    _emit();
  }

  @override
  Future<void> setCamera(bool enabled) async {
    final room = _room;
    if (room == null) throw Exception('尚未连接通话');
    try {
      await room.localParticipant?.setCameraEnabled(enabled);
    } catch (error) {
      throw Exception(_deviceError('摄像头', error));
    }
    _emit();
  }

  @override
  Future<void> setScreenShare(bool enabled) async {
    final room = _room;
    if (room == null) throw Exception('尚未连接通话');
    try {
      await room.localParticipant?.setScreenShareEnabled(enabled, captureScreenAudio: false);
    } catch (error) {
      throw Exception(_deviceError('屏幕共享', error));
    }
    _emit();
  }

  @override
  Widget buildVideo(Object track, {bool mirror = false, BoxFit fit = BoxFit.cover}) {
    return VideoTrackRenderer(
      track as VideoTrack,
      fit: fit == BoxFit.contain ? VideoViewFit.contain : VideoViewFit.cover,
      mirrorMode: mirror ? VideoViewMirrorMode.mirror : VideoViewMirrorMode.off,
    );
  }
}
