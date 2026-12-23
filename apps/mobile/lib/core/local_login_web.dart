import 'local_login_web_stub.dart'
    if (dart.library.html) 'local_login_web_html.dart' as impl;

Future<void> syncSsoBridge(String url) => impl.syncSsoBridge(url);

Stream<Map<String, String>> ssoQrCallbackStream() => impl.ssoQrCallbackStream();

/// 仅 Web 实现：用 iframe 承载 SSO 扫码页；非 Web 返回空占位。
Object? buildSsoQrView(String url) => impl.buildSsoQrViewImpl(url);
