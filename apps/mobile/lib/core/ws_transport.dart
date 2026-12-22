import 'package:web_socket_channel/web_socket_channel.dart';

import 'ws_transport_stub.dart'
    if (dart.library.io) 'ws_transport_io.dart'
    if (dart.library.html) 'ws_transport_web.dart' as impl;

/// 建立 WebSocket：原生端可附带 Cookie/Origin 请求头；Web 端由浏览器自动携带同源 Cookie。
WebSocketChannel connectWebSocket(Uri uri, {Map<String, String>? headers}) =>
    impl.connectWebSocket(uri, headers: headers);
