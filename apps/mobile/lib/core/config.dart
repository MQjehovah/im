/// 编译期配置：全部可用 --dart-define 覆盖。
class AppConfig {
  static const String apiBase = String.fromEnvironment(
    'IM_API_BASE',
    defaultValue: 'https://ai.xzrobot.com/im',
  );
  static const String ssoIssuer = String.fromEnvironment(
    'IM_SSO_ISSUER',
    defaultValue: 'https://auth.xzrobot.com',
  );
  static const String ssoClientId = String.fromEnvironment(
    'IM_SSO_CLIENT_ID',
    defaultValue: 'im',
  );
  static const String oidcRedirectUri = String.fromEnvironment(
    'IM_OIDC_REDIRECT_URI',
    defaultValue: 'xzrobot-im://auth/callback',
  );
  static const String oidcScope = String.fromEnvironment(
    'IM_OIDC_SCOPE',
    defaultValue: 'openid profile',
  );

  /// WS 握手校验的 Origin，必须命中服务端 PUBLIC_ORIGIN。
  static const String wsOrigin = String.fromEnvironment(
    'IM_WS_ORIGIN',
    defaultValue: 'https://ai.xzrobot.com',
  );

  static String get normalizedApiBase => apiBase.replaceAll(RegExp(r'/+$'), '');

  static String get normalizedIssuer => ssoIssuer.replaceAll(RegExp(r'/+$'), '');

  static String apiUrl(String path) {
    final p = path.startsWith('/') ? path : '/$path';
    return '$normalizedApiBase$p';
  }

  static String get wsUrl {
    final base = Uri.parse(normalizedApiBase);
    final scheme = base.scheme == 'https' ? 'wss' : 'ws';
    final path = '${base.path.replaceAll(RegExp(r'/+$'), '')}/ws';
    return base.replace(scheme: scheme, path: path).toString();
  }

  static String get wsOriginHeader {
    if (wsOrigin.trim().isNotEmpty) return wsOrigin.trim();
    final base = Uri.parse(normalizedApiBase);
    return base.replace(path: '', query: '', fragment: '').toString();
  }
}
