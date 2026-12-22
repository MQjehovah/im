import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'package:crypto/crypto.dart';
import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/services.dart';
import 'package:http/http.dart' as http;
import 'package:url_launcher/url_launcher.dart';

import 'api_client.dart';
import 'config.dart';
import 'models.dart';
import 'rag_auth.dart';
import 'session_store.dart';
import 'web_browser.dart';

class SsoCodeExchangeResult {
  final String idToken;
  final String? refreshToken;

  const SsoCodeExchangeResult({required this.idToken, this.refreshToken});
}

/// 原生端通过 MethodChannel 把 OIDC 回调 URI 回传给 Flutter。
class AuthCallbackBridge {
  static const MethodChannel _channel = MethodChannel('im/mobile_auth');

  final StreamController<String> _controller =
      StreamController<String>.broadcast();
  bool _initialized = false;

  void init() {
    if (_initialized) return;
    _initialized = true;
    _channel.setMethodCallHandler((call) async {
      if (call.method == 'onAuthCallback' && call.arguments is String) {
        final raw = call.arguments as String;
        if (raw.isNotEmpty) _controller.add(raw);
      }
      return null;
    });
  }

  Future<String?> takeInitialLink() async {
    init();
    try {
      final link = await _channel.invokeMethod<String>('getInitialLink');
      if (link != null && link.isNotEmpty) return link;
    } catch (_) {
      // 非移动端/通道未注册时忽略
    }
    return null;
  }

  Stream<String> get callbacks => _controller.stream;

  Future<void> dispose() async {
    await _controller.close();
  }
}

class AuthService {
  static const String _webPendingKey = 'im_mobile_oidc_pending';

  final ApiClient api;
  final SessionStore store;
  final AuthCallbackBridge bridge;
  final RagAuth? ragAuth;

  AuthService({
    required this.api,
    required this.store,
    AuthCallbackBridge? bridge,
    this.ragAuth,
  }) : bridge = bridge ?? AuthCallbackBridge();

  /// 登录换到 id_token 后顺带换取访问 RAG 笔记的 gateway token；失败不阻断 IM 登录。
  Future<void> _acceptRagLogin(SsoCodeExchangeResult tokens) async {
    final auth = ragAuth;
    if (auth == null) return;
    try {
      await auth.acceptLogin(
        idToken: tokens.idToken,
        refreshToken: tokens.refreshToken,
      );
    } catch (_) {
      // 笔记凭证可稍后通过 refresh_token 续期；当前先保证 IM 正常进入
    }
  }

  /// 已存会话恢复：token 有效返回 Me，401 自动清理；网络异常向上抛。
  Future<Me?> restoreSession() async {
    if (kIsWeb) {
      // Web 端会话在浏览器 Cookie 中（HttpOnly），直接探测 /api/auth/me。
      api.cookieToken = 'web-session';
      try {
        return await api.me();
      } on ApiException catch (e) {
        if (e.statusCode == 401) {
          api.cookieToken = null;
          return null;
        }
        rethrow;
      }
    }
    final token = await store.readToken();
    if (token == null || token.isEmpty) return null;
    api.cookieToken = token;
    try {
      return await api.me();
    } on ApiException catch (e) {
      if (e.statusCode == 401) {
        api.cookieToken = null;
        await store.clear();
        return null;
      }
      rethrow;
    }
  }

  /// Web 端处理 SSO 回调：校验 state、换 id_token、换 IM Cookie 并清理地址栏参数。
  Future<Me?> consumeWebCallback() async {
    if (!kIsWeb) return null;
    final uri = currentWebUri();
    final params = uri.queryParameters;
    final hasCallback =
        params.containsKey('code') ||
        params.containsKey('error') ||
        params.containsKey('state');
    if (!hasCallback) return null;

    final cleanPath = uri.path.isEmpty ? '/' : uri.path;
    replaceWebUrl(cleanPath);

    final error = params['error'];
    if (error != null && error.isNotEmpty) {
      final desc = params['error_description'] ?? error;
      throw ApiException(400, '登录失败：$desc');
    }
    final rawPending = readWebSession(_webPendingKey);
    removeWebSession(_webPendingKey);
    if (rawPending == null || rawPending.isEmpty) {
      throw const ApiException(400, '登录状态已失效，请重新登录');
    }
    Map<String, dynamic> pending;
    try {
      pending = Map<String, dynamic>.from(jsonDecode(rawPending) as Map);
    } catch (_) {
      throw const ApiException(400, '登录状态已失效，请重新登录');
    }
    final expectedState = pending['state'];
    if (expectedState is! String || params['state'] != expectedState) {
      throw const ApiException(400, '登录状态校验失败，请重试');
    }
    final code = params['code'] ?? '';
    if (code.isEmpty) {
      throw const ApiException(400, '登录未返回授权码，请重试');
    }
    final verifier = pending['verifier'];
    final redirectUri = pending['redirectUri'];
    if (verifier is! String || redirectUri is! String) {
      throw const ApiException(400, '登录状态已失效，请重新登录');
    }

    final tokens = await _exchangeCode(
      code: code,
      verifier: verifier,
      redirectUri: redirectUri,
    );
    await api.exchangeDesktopIdToken(tokens.idToken);
    await _acceptRagLogin(tokens);
    if (!kIsWeb) {
      final sessionToken = api.cookieToken;
      if (sessionToken != null && sessionToken.isNotEmpty) {
        await store.writeToken(sessionToken);
      }
    }
    return api.me();
  }

  /// Web 端发起登录：把 PKCE 事务存入 sessionStorage 后整页跳转 SSO 授权地址。
  Future<Me> _loginWeb() {
    final verifier = _randomBase64Url(32);
    final challenge = base64UrlEncode(
      sha256.convert(utf8.encode(verifier)).bytes,
    ).replaceAll('=', '');
    final state = _randomBase64Url(16);
    final nonce = _randomBase64Url(16);
    final redirectUri = AppConfig.oidcRedirectUri;
    writeWebSession(
      _webPendingKey,
      jsonEncode({
        'verifier': verifier,
        'state': state,
        'nonce': nonce,
        'redirectUri': redirectUri,
      }),
    );
    final authorizeUri = Uri.parse('${AppConfig.normalizedIssuer}/authorize')
        .replace(
          queryParameters: {
            'response_type': 'code',
            'client_id': AppConfig.ssoClientId,
            'redirect_uri': redirectUri,
            'scope': AppConfig.oidcScope,
            'state': state,
            'nonce': nonce,
            'code_challenge': challenge,
            'code_challenge_method': 'S256',
          },
        );
    navigateWebTo(authorizeUri.toString());
    return Completer<Me>().future;
  }

  /// RFC 8252 公共客户端授权码 + PKCE；换到 id_token 后走 IM desktop-exchange 换会话。
  Future<Me> login() async {
    if (kIsWeb) return _loginWeb();
    bridge.init();
    await bridge.takeInitialLink();

    final verifier = _randomBase64Url(32);
    final challenge = base64UrlEncode(
      sha256.convert(utf8.encode(verifier)).bytes,
    ).replaceAll('=', '');
    final state = _randomBase64Url(16);
    final nonce = _randomBase64Url(16);
    final redirectUri = AppConfig.oidcRedirectUri;

    final authorizeUri = Uri.parse('${AppConfig.normalizedIssuer}/authorize')
        .replace(
          queryParameters: {
            'response_type': 'code',
            'client_id': AppConfig.ssoClientId,
            'redirect_uri': redirectUri,
            'scope': AppConfig.oidcScope,
            'state': state,
            'nonce': nonce,
            'code_challenge': challenge,
            'code_challenge_method': 'S256',
          },
        );

    final launched = await launchUrl(
      authorizeUri,
      mode: LaunchMode.externalApplication,
    );
    if (!launched) {
      throw const ApiException(0, '无法打开系统浏览器完成登录');
    }

    String callbackUrl;
    try {
      callbackUrl = await bridge.callbacks
          .firstWhere((raw) => _isRedirectCallback(raw, redirectUri))
          .timeout(const Duration(minutes: 3));
    } on TimeoutException {
      throw const ApiException(0, '登录超时，请重试');
    }

    final callback = Uri.parse(callbackUrl);
    final error = callback.queryParameters['error'];
    if (error != null && error.isNotEmpty) {
      final desc = callback.queryParameters['error_description'] ?? error;
      throw ApiException(400, '登录失败：$desc');
    }
    if (callback.queryParameters['state'] != state) {
      throw const ApiException(400, '登录状态校验失败，请重试');
    }
    final code = callback.queryParameters['code'] ?? '';
    if (code.isEmpty) {
      throw const ApiException(400, '登录未返回授权码，请重试');
    }

    final tokens = await _exchangeCode(
      code: code,
      verifier: verifier,
      redirectUri: redirectUri,
    );

    await api.exchangeDesktopIdToken(tokens.idToken);
    await _acceptRagLogin(tokens);
    final sessionToken = api.cookieToken;
    if (sessionToken == null || sessionToken.isEmpty) {
      throw const ApiException(401, '登录凭证无效或已过期，请重试');
    }
    await store.writeToken(sessionToken);
    return api.me();
  }

  Future<SsoCodeExchangeResult> _exchangeCode({
    required String code,
    required String verifier,
    required String redirectUri,
  }) async {
    http.Response response;
    try {
      response = await http
          .post(
            Uri.parse(AppConfig.ssoTokenUrl),
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              'Accept': 'application/json',
            },
            body: {
              'grant_type': 'authorization_code',
              'code': code,
              'redirect_uri': redirectUri,
              'client_id': AppConfig.ssoClientId,
              'code_verifier': verifier,
            },
          )
          .timeout(const Duration(seconds: 20));
    } on TimeoutException {
      throw const ApiException(0, 'SSO 令牌接口请求超时');
    } on http.ClientException {
      throw const ApiException(0, '无法连接 SSO 服务');
    } catch (_) {
      throw const ApiException(0, '无法连接 SSO 服务');
    }

    dynamic body;
    try {
      body = jsonDecode(utf8.decode(response.bodyBytes));
    } catch (_) {
      body = null;
    }
    if (response.statusCode < 200 || response.statusCode >= 300) {
      final detail = body is Map
          ? (body['error_description'] ?? body['error'])
          : null;
      throw ApiException(
        response.statusCode,
        detail is String && detail.isNotEmpty
            ? 'SSO 登录失败：$detail'
            : 'SSO 登录失败（${response.statusCode}）',
      );
    }
    if (body is! Map ||
        body['id_token'] is! String ||
        (body['id_token'] as String).isEmpty) {
      throw const ApiException(400, 'SSO 返回缺少 id_token');
    }
    final refresh = body['refresh_token'];
    return SsoCodeExchangeResult(
      idToken: body['id_token'] as String,
      refreshToken: refresh is String && refresh.isNotEmpty ? refresh : null,
    );
  }

  bool _isRedirectCallback(String raw, String redirectUri) {
    try {
      final target = Uri.parse(redirectUri);
      final uri = Uri.parse(raw);
      return uri.scheme == target.scheme &&
          uri.host == target.host &&
          uri.path == target.path;
    } catch (_) {
      return false;
    }
  }

  String _randomBase64Url(int byteLength) {
    final random = Random.secure();
    final bytes = List<int>.generate(byteLength, (_) => random.nextInt(256));
    return base64UrlEncode(bytes).replaceAll('=', '');
  }
}
