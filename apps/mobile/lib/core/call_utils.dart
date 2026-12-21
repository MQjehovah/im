// 音视频通话/会议的纯函数工具（无 Flutter 依赖，有单测）。

/// 1 对 1 振铃超时：与服务端 `RING_TIMEOUT_MS` 保持一致（60 秒）
const int kRingTimeoutMs = 60000;

/// 把秒数格式化成 `mm:ss`（超过 1 小时用 `h:mm:ss`）
String formatCallDuration(int totalSeconds) {
  final safe = totalSeconds < 0 ? 0 : totalSeconds;
  final hours = safe ~/ 3600;
  final minutes = (safe % 3600) ~/ 60;
  final seconds = safe % 60;
  String pad(int value) => value.toString().padLeft(2, '0');
  return hours > 0 ? '$hours:${pad(minutes)}:${pad(seconds)}' : '${pad(minutes)}:${pad(seconds)}';
}

/// 通话类型文案
String callModeLabel(String mode) => mode == 'voice' ? '语音通话' : '视频通话';

/// 头像首字：空名回落 `?`，按 Unicode 码点取首字符（emoji 不会截半）
String nameInitial(String name) {
  final trimmed = name.trim();
  if (trimmed.isEmpty) return '?';
  return String.fromCharCode(trimmed.runes.first);
}

/// 从会议链接里解析会议 id：只接受 http(s) 且带非空 `call` 查询参数
String? parseMeetingCallId(String raw) {
  final trimmed = raw.trim();
  if (trimmed.isEmpty) return null;
  final uri = Uri.tryParse(trimmed);
  if (uri == null || (uri.scheme != 'http' && uri.scheme != 'https')) return null;
  final id = (uri.queryParameters['call'] ?? '').trim();
  return id.isEmpty ? null : id;
}

/// 振铃是否已超过 60 秒（创建时间缺失/非法按未超时处理，避免误吞来电）
bool isRingingExpired(DateTime? createdAt, {DateTime? now}) {
  if (createdAt == null) return false;
  return (now ?? DateTime.now()).difference(createdAt) > const Duration(milliseconds: kRingTimeoutMs);
}

/// 界面标题：1 对 1 显示对方姓名，会议显示会议主题
String callDisplayTitle({
  required String kind,
  required String creatorId,
  required String creatorName,
  String? calleeName,
  required String title,
  required String selfId,
}) {
  if (kind == 'meeting') {
    final trimmed = title.trim();
    return trimmed.isEmpty ? '会议' : trimmed;
  }
  final peer = creatorId == selfId ? (calleeName ?? '') : creatorName;
  final trimmed = peer.trim();
  return trimmed.isEmpty ? '对方' : trimmed;
}
