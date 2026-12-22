import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:http/http.dart' as http;
import 'package:shared_preferences/shared_preferences.dart';

import 'config.dart';

class RagAuthException implements Exception {
  final String message;

  const RagAuthException(this.message);

  @override
  String toString() => message;
}

class StoredRagTokens {
  final String? accessToken;
  final String? refreshToken;
  final DateTime? expiresAt;

  const StoredRagTokens({this.accessToken, this.refreshToken, this.expiresAt});
}

/// 保存 RAG 访问凭证：Web 端用 localStorage（shared_preferences），原生端用安全存储。
class RagTokenStore {
  static const _accessKey = 'rag_gateway_access_token';
  static const _refreshKey = 'rag_sso_refresh_token';
  static const _expiresKey = 'rag_gateway_expires_at';

  Future<StoredRagTokens> read() async {
    if (kIsWeb) {
      try {
        final prefs = await SharedPreferences.getInstance();
        final expiresMs = prefs.getInt(_expiresKey);
        return StoredRagTokens(
          accessToken: prefs.getString(_accessKey),
          refreshToken: prefs.getString(_refreshKey),
          expiresAt: expiresMs == null
              ? null
              : DateTime.fromMillisecondsSinceEpoch(expiresMs),
        );
      } catch (_) {
        return const StoredRagTokens();
      }
    }
    try {
      const storage = FlutterSecureStorage();
      final access = await storage.read(key: _accessKey);
      final refresh = await storage.read(key: _refreshKey);
      final expiresRaw = await storage.read(key: _expiresKey);
      final expiresMs = expiresRaw == null ? null : int.tryParse(expiresRaw);
      return StoredRagTokens(
        accessToken: access,
        refreshToken: refresh,
        expiresAt: expiresMs == null
            ? null
            : DateTime.fromMillisecondsSinceEpoch(expiresMs),
      );
    } catch (_) {
      return const StoredRagTokens();
    }
  }

  Future<void> write({
    String? accessToken,
    String? refreshToken,
    DateTime? expiresAt,
  }) async {
    if (kIsWeb) {
      try {
        final prefs = await SharedPreferences.getInstance();
        if (accessToken == null) {
          await prefs.remove(_accessKey);
        } else {
          await prefs.setString(_accessKey, accessToken);
        }
        if (refreshToken == null) {
          await prefs.remove(_refreshKey);
        } else {
          await prefs.setString(_refreshKey, refreshToken);
        }
        if (expiresAt == null) {
          await prefs.remove(_expiresKey);
        } else {
          await prefs.setInt(_expiresKey, expiresAt.millisecondsSinceEpoch);
        }
      } catch (_) {}
      return;
    }
    try {
      const storage = FlutterSecureStorage();
      if (accessToken == null) {
        await storage.delete(key: _accessKey);
      } else {
        await storage.write(key: _accessKey, value: accessToken);
      }
      if (refreshToken == null) {
        await storage.delete(key: _refreshKey);
      } else {
        await storage.write(key: _refreshKey, value: refreshToken);
      }
      if (expiresAt == null) {
        await storage.delete(key: _expiresKey);
      } else {
        await storage.write(
          key: _expiresKey,
          value: expiresAt.millisecondsSinceEpoch.toString(),
        );
      }
    } catch (_) {}
  }
}

/// 通过 SSO（client=im）换取 RAG 可接受的 gateway 受众 token，并支持 refresh_token 续期。
///
/// RAG 生产配置 `SSO_AUDIENCE=gateway,dashboard-gateway`，不修改 RAG 代码即可访问其笔记 API。
class RagAuth {
  static const _tokenExchangeGrant =
      'urn:ietf:params:oauth:grant-type:token-exchange';
  static const _idTokenType = 'urn:ietf:params:oauth:token-type:id_token';

  final RagTokenStore _store;
  final http.Client? _client;

  String? _accessToken;
  String? _refreshToken;
  DateTime? _expiresAt;
  bool _loaded = false;
  Future<String?>? _pending;

  RagAuth({RagTokenStore? store, http.Client? client})
    : _store = store ?? RagTokenStore(),
      _client = client;

  Future<void> _ensureLoaded() async {
    if (_loaded) return;
    _loaded = true;
    final stored = await _store.read();
    _accessToken = stored.accessToken;
    _refreshToken = stored.refreshToken;
    _expiresAt = stored.expiresAt;
  }

  /// 登录成功后调用：保存 refresh_token 并立刻用 id_token 换 gateway 访问 token。
  ///
  /// 失败时抛出 [RagAuthException]；调用方应吞掉异常，不影响 IM 登录，
  /// 后续访问笔记时会尝试用已保存的 refresh_token 续期。
  Future<void> acceptLogin({
    required String idToken,
    String? refreshToken,
  }) async {
    await _ensureLoaded();
    if (refreshToken != null && refreshToken.trim().isNotEmpty) {
      _refreshToken = refreshToken.trim();
      await _store.write(refreshToken: _refreshToken);
    }
    await _exchangeIdToken(idToken);
  }

  Future<String?> ensureAccessToken() async {
    await _ensureLoaded();
    final expires = _expiresAt;
    if (_accessToken != null &&
        expires != null &&
        expires.isAfter(DateTime.now().add(const Duration(seconds: 30)))) {
      return _accessToken;
    }
    if (_pending != null) return _pending;
    final future = _refresh();
    _pending = future;
    try {
      return await future;
    } finally {
      _pending = null;
    }
  }

  Future<void> invalidateAccessToken() async {
    await _ensureLoaded();
    _accessToken = null;
    _expiresAt = null;
    await _store.write(
      accessToken: null,
      expiresAt: null,
      refreshToken: _refreshToken,
    );
  }

  Future<void> clear() async {
    _loaded = true;
    _accessToken = null;
    _refreshToken = null;
    _expiresAt = null;
    await _store.write(accessToken: null, refreshToken: null, expiresAt: null);
  }

  Future<String?> _refresh() async {
    final refreshToken = _refreshToken;
    if (refreshToken == null || refreshToken.isEmpty) {
      throw const RagAuthException('笔记功能需要重新登录企业账号后使用');
    }
    final body = await _postToken({
      'grant_type': 'refresh_token',
      'refresh_token': refreshToken,
      'client_id': AppConfig.ssoClientId,
    });
    final idToken = body['id_token'];
    if (idToken is! String || idToken.isEmpty) {
      await clear();
      throw const RagAuthException('登录已过期，请重新登录后使用笔记');
    }
    final rotated = body['refresh_token'];
    if (rotated is String && rotated.isNotEmpty) {
      _refreshToken = rotated;
      await _store.write(refreshToken: rotated);
    }
    await _exchangeIdToken(idToken);
    return _accessToken;
  }

  Future<void> _exchangeIdToken(String idToken) async {
    final body = await _postToken({
      'grant_type': _tokenExchangeGrant,
      'client_id': AppConfig.ssoClientId,
      'subject_token': idToken,
      'subject_token_type': _idTokenType,
      'audience': 'gateway',
    });
    final access = body['access_token'];
    if (access is! String || access.isEmpty) {
      throw const RagAuthException('获取笔记访问凭证失败：SSO 未返回 access_token');
    }
    final expiresIn = body['expires_in'];
    final seconds = expiresIn is num ? expiresIn.toInt() : 3600;
    _accessToken = access;
    _expiresAt = DateTime.now().add(
      Duration(seconds: seconds > 0 ? seconds : 3600),
    );
    await _store.write(
      accessToken: _accessToken,
      expiresAt: _expiresAt,
      refreshToken: _refreshToken,
    );
  }

  Future<Map<String, dynamic>> _postToken(Map<String, String> form) async {
    http.Response response;
    final client = _client;
    final uri = Uri.parse(AppConfig.ssoTokenUrl);
    try {
      final future = client != null
          ? client.post(
              uri,
              headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                'Accept': 'application/json',
              },
              body: form,
            )
          : http.post(
              uri,
              headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                'Accept': 'application/json',
              },
              body: form,
            );
      response = await future.timeout(const Duration(seconds: 20));
    } on TimeoutException {
      throw const RagAuthException('认证服务请求超时，请稍后重试');
    } on http.ClientException {
      throw const RagAuthException('无法连接认证服务');
    } catch (_) {
      throw const RagAuthException('无法连接认证服务');
    }
    dynamic decoded;
    try {
      decoded = jsonDecode(utf8.decode(response.bodyBytes));
    } catch (_) {
      decoded = null;
    }
    if (response.statusCode < 200 || response.statusCode >= 300) {
      final detail = decoded is Map
          ? (decoded['error_description'] ?? decoded['error'])
          : null;
      final message = detail is String && detail.isNotEmpty
          ? detail
          : '认证失败（${response.statusCode}）';
      throw RagAuthException(message);
    }
    if (decoded is! Map) {
      throw const RagAuthException('认证服务返回格式有误');
    }
    return Map<String, dynamic>.from(decoded);
  }
}
