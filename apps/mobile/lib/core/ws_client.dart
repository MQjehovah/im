import 'dart:async';
import 'dart:convert';

import 'package:web_socket_channel/io.dart';

import 'config.dart';

enum WsConnectionState { idle, connecting, connected, offline }

typedef WsEventHandler = void Function(Map<String, dynamic> event);

class WsClient {
  final WsEventHandler onEvent;
  final void Function(WsConnectionState state) onState;

  IOWebSocketChannel? _channel;
  StreamSubscription<dynamic>? _subscription;
  Timer? _reconnectTimer;
  String? _token;
  bool _closed = true;
  int _attempt = 0;
  WsConnectionState _state = WsConnectionState.idle;

  WsClient({required this.onEvent, required this.onState});

  WsConnectionState get state => _state;

  void _setState(WsConnectionState next) {
    if (_state == next) return;
    _state = next;
    onState(next);
  }

  void connect(String token) {
    _token = token;
    _closed = false;
    _attempt = 0;
    _open();
  }

  void _open() {
    if (_closed) return;
    _reconnectTimer?.cancel();
    _reconnectTimer = null;
    _setState(WsConnectionState.connecting);
    final token = _token;
    if (token == null || token.isEmpty) {
      _scheduleReconnect();
      return;
    }
    try {
      final channel = IOWebSocketChannel.connect(
        Uri.parse(AppConfig.wsUrl),
        headers: <String, dynamic>{
          'Cookie': 'im_sid=$token',
          'Origin': AppConfig.wsOriginHeader,
        },
        pingInterval: const Duration(seconds: 25),
        connectTimeout: const Duration(seconds: 15),
      );
      _channel = channel;
      channel.ready.then((_) {
        if (_closed || !identical(_channel, channel)) return;
        _attempt = 0;
        _setState(WsConnectionState.connected);
      }).catchError((Object _) {
        if (!identical(_channel, channel)) return;
        _handleDisconnected();
      });
      _subscription = channel.stream.listen(
        (dynamic raw) {
          if (raw is! String) return;
          try {
            final decoded = jsonDecode(raw);
            if (decoded is Map) {
              onEvent(Map<String, dynamic>.from(decoded));
            }
          } catch (_) {
            // 忽略无法解析的帧
          }
        },
        onDone: () {
          if (identical(_channel, channel)) _handleDisconnected();
        },
        onError: (Object _) {
          if (identical(_channel, channel)) _handleDisconnected();
        },
        cancelOnError: true,
      );
    } catch (_) {
      _handleDisconnected();
    }
  }

  void _handleDisconnected() {
    if (_closed) return;
    _setState(WsConnectionState.offline);
    _scheduleReconnect();
  }

  void _scheduleReconnect() {
    if (_closed) return;
    _reconnectTimer?.cancel();
    final delaySeconds = [1, 2, 4, 8, 16, 30][_attempt.clamp(0, 5)];
    _attempt += 1;
    _reconnectTimer = Timer(Duration(seconds: delaySeconds), _open);
  }

  void sendTyping(String conversationId) {
    if (_state != WsConnectionState.connected) return;
    try {
      _channel?.sink.add(jsonEncode({'type': 'typing', 'conversationId': conversationId}));
    } catch (_) {
      // 忽略瞬时写失败
    }
  }

  Future<void> close() async {
    _closed = true;
    _reconnectTimer?.cancel();
    _reconnectTimer = null;
    _token = null;
    _setState(WsConnectionState.idle);
    final sub = _subscription;
    _subscription = null;
    await sub?.cancel();
    final channel = _channel;
    _channel = null;
    try {
      await channel?.sink.close();
    } catch (_) {
      // ignore
    }
  }
}
