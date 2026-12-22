import 'package:flutter/widgets.dart';

/// 通话引擎插件契约（手机端）。
///
/// CallController 与界面只依赖 `CallSession` / `CallSessionState`：
/// 提供方返回的视频轨是 `Object?`（不暴露 SDK 类型），渲染交给 `buildVideo`。
/// LiveKit 只是第一个实现（`LiveKitCallSession`，provider = 'livekit'），
/// 以后替换/新增提供方时实现同一接口即可，状态机与页面零改动。

/// 一个参会者瓦片需要的信息
class CallParticipantView {
  final String identity;
  final String name;
  final bool isLocal;
  final String role; // host | member
  final bool isSpeaking;
  final bool micOn;
  final bool cameraOn;
  final bool screenOn;

  /// 提供方相关的视频轨对象；界面不要直接操作，交给 `CallSession.buildVideo`
  final Object? cameraTrack;
  final Object? screenTrack;

  const CallParticipantView({
    required this.identity,
    required this.name,
    required this.isLocal,
    required this.role,
    required this.isSpeaking,
    required this.micOn,
    required this.cameraOn,
    required this.screenOn,
    required this.cameraTrack,
    required this.screenTrack,
  });
}

/// 引擎推给控制器的不可变快照
class CallSessionState {
  /// idle | connecting | connected | reconnecting | disconnected
  final String connection;
  final String selfIdentity;
  final bool localMicOn;
  final bool localCameraOn;
  final bool localScreenOn;
  final List<CallParticipantView> participants;
  final List<String> activeSpeakerIds;
  /// excellent | good | poor | unknown（本地+远端取最差）
  final String quality;

  const CallSessionState({
    required this.connection,
    required this.selfIdentity,
    required this.localMicOn,
    required this.localCameraOn,
    required this.localScreenOn,
    required this.participants,
    required this.activeSpeakerIds,
    this.quality = 'unknown',
  });

  bool get reconnecting => connection == 'reconnecting';

  factory CallSessionState.empty() => const CallSessionState(
        connection: 'idle',
        selfIdentity: '',
        localMicOn: false,
        localCameraOn: false,
        localScreenOn: false,
        participants: [],
        activeSpeakerIds: [],
        quality: 'unknown',
      );
}

/// 一次通话会话对应的引擎实例；断开后不复用
abstract class CallSession extends ChangeNotifier {
  /// 提供方名称，与后端 `Call.provider` / `CALLS_PROVIDER` 对应
  String get provider;

  CallSessionState get state;

  Future<void> connect(String url, String token);

  Future<void> disconnect();

  Future<void> setMic(bool enabled);

  Future<void> setCamera(bool enabled);

  Future<void> setScreenShare(bool enabled);

  /// 把 `CallParticipantView.cameraTrack / screenTrack` 渲染成画面
  Widget buildVideo(Object track, {bool mirror = false, BoxFit fit = BoxFit.cover});
}
