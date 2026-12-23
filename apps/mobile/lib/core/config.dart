import 'package:flutter/foundation.dart' show kIsWeb;

/// 编译期配置：全部可用 --dart-define 覆盖。
class AppConfig {
  static const String _apiBaseEnv = String.fromEnvironment(
    'IM_API_BASE',
    defaultValue: '',
  );

  static const String _oidcRedirectUriEnv = String.fromEnvironment(
    'IM_OIDC_REDIRECT_URI',
    defaultValue: '',
  );

  static const String _ssoTokenUrlEnv = String.fromEnvironment(
    'IM_SSO_TOKEN_URL',
    defaultValue: '',
  );

  /// Web 端默认走同源 `/im`（配合本地调试代理），原生端默认线上地址。
  static String get apiBase {
    if (_apiBaseEnv.isNotEmpty) return _apiBaseEnv;
    if (kIsWeb) return '${Uri.base.origin}/im';
    return 'https://ai.xzrobot.com/im';
  }

  static const String platformOrigin = String.fromEnvironment(
    'IM_PLATFORM_ORIGIN',
    defaultValue: 'https://ai.xzrobot.com',
  );

  static String platformUrl(String path) {
    final origin = platformOrigin.replaceAll(RegExp(r'/+$'), '');
    final p = path.startsWith('/') ? path : '/$path';
    return '$origin$p';
  }

  static const String ssoIssuer = String.fromEnvironment(
    'IM_SSO_ISSUER',
    defaultValue: 'https://auth.xzrobot.com',
  );
  static const String ssoClientId = String.fromEnvironment(
    'IM_SSO_CLIENT_ID',
    defaultValue: 'im',
  );

  /// Web 端使用当前页面地址作为 OIDC 回调；原生端使用 App 自定义 scheme。
  static String get oidcRedirectUri {
    if (_oidcRedirectUriEnv.isNotEmpty) return _oidcRedirectUriEnv;
    if (kIsWeb) return '${Uri.base.origin}/';
    return 'xzrobot-im://auth/callback';
  }

  static const String oidcScope = String.fromEnvironment(
    'IM_OIDC_SCOPE',
    defaultValue: 'openid profile',
  );

  /// SSO token 端点；Web 调试可指向本地同源代理以避免跨域。
  static String get ssoTokenUrl {
    if (_ssoTokenUrlEnv.isNotEmpty) return _ssoTokenUrlEnv;
    return '$normalizedIssuer/token';
  }

  /// WS 握手校验的 Origin，必须命中服务端 PUBLIC_ORIGIN。
  static const String wsOrigin = String.fromEnvironment(
    'IM_WS_ORIGIN',
    defaultValue: 'https://ai.xzrobot.com',
  );

  static String get normalizedApiBase => apiBase.replaceAll(RegExp(r'/+$'), '');

  static String get normalizedIssuer =>
      ssoIssuer.replaceAll(RegExp(r'/+$'), '');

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
