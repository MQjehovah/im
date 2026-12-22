import 'package:web_socket_channel/io.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

WebSocketChannel connectWebSocket(Uri uri, {Map<String, String>? headers}) =>
    IOWebSocketChannel.connect(
      uri,
      headers: headers ?? const <String, String>{},
      pingInterval: const Duration(seconds: 25),
      connectTimeout: const Duration(seconds: 15),
    );
