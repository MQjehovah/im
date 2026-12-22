import 'package:http/http.dart' as http;

import 'http_client_stub.dart'
    if (dart.library.io) 'http_client_io.dart'
    if (dart.library.html) 'http_client_web.dart' as impl;

/// 创建跨平台 HTTP 客户端：Web 端需要 withCredentials 才能携带 im_sid Cookie。
http.Client createHttpClient() => impl.createHttpClient();
