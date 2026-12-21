import 'package:flutter_secure_storage/flutter_secure_storage.dart';

/// 会话凭证安全存储：只保存 im_sid 会话 token。
class SessionStore {
  static const _tokenKey = 'im_sid';

  final FlutterSecureStorage _storage;

  SessionStore([FlutterSecureStorage? storage])
      : _storage = storage ?? const FlutterSecureStorage();

  Future<String?> readToken() async {
    try {
      return await _storage.read(key: _tokenKey);
    } catch (_) {
      return null;
    }
  }

  Future<void> writeToken(String token) async {
    await _storage.write(key: _tokenKey, value: token);
  }

  Future<void> clear() async {
    try {
      await _storage.delete(key: _tokenKey);
    } catch (_) {
      // 清理失败不阻塞登出
    }
  }
}
