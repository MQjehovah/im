import 'package:web_socket_channel/web_socket_channel.dart';

/// 浏览器禁止手动设置 Cookie/Origin 请求头：同源代理下浏览器会自动携带 Cookie。
WebSocketChannel connectWebSocket(Uri uri, {Map<String, String>? headers}) =>
    WebSocketChannel.connect(uri);
