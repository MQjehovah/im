import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:http/http.dart' as http;
import 'package:http_parser/http_parser.dart';
import 'package:uuid/uuid.dart';

import 'config.dart';
import 'daily_models.dart';
import 'http_client.dart';
import 'models.dart';
import 'note_models.dart';

class ApiException implements Exception {
  final int statusCode;
  final String message;

  const ApiException(this.statusCode, this.message);

  @override
  String toString() => message;
}

class ApiClient {
  final http.Client _client = createHttpClient();
  final Uuid _uuid = const Uuid();

  String? cookieToken;
  void Function()? onUnauthorized;

  Map<String, String> _headers({bool json = false}) {
    final headers = <String, String>{'Accept': 'application/json'};
    if (json) headers['Content-Type'] = 'application/json; charset=utf-8';
    // Web 端浏览器会自动携带同源 Cookie，手动设置 Cookie 头会被浏览器拒绝。
    if (!kIsWeb) {
      final token = cookieToken;
      if (token != null && token.isNotEmpty) {
        headers['Cookie'] = 'im_sid=$token';
      }
    }
    return headers;
  }

  Uri _uri(String path, [Map<String, String?>? query]) {
    final uri = Uri.parse(AppConfig.apiUrl(path));
    if (query == null || query.isEmpty) return uri;
    final cleaned = <String, String>{};
    query.forEach((key, value) {
      if (value != null && value.isNotEmpty) cleaned[key] = value;
    });
    if (cleaned.isEmpty) return uri;
    return uri.replace(queryParameters: {...uri.queryParameters, ...cleaned});
  }

  dynamic _decodeBody(http.Response response) {
    final text = utf8.decode(response.bodyBytes);
    if (text.trim().isEmpty) return null;
    try {
      return jsonDecode(text);
    } catch (_) {
      return null;
    }
  }

  String _messageFrom(http.Response response, dynamic body) {
    if (body is Map &&
        body['error'] is String &&
        (body['error'] as String).isNotEmpty) {
      return body['error'] as String;
    }
    return '请求失败（${response.statusCode}）';
  }

  Future<dynamic> _request(
    String method,
    String path, {
    Map<String, String?>? query,
    Object? body,
    bool expectJson = true,
    Duration timeout = const Duration(seconds: 25),
  }) async {
    final uri = _uri(path, query);
    http.Response response;
    try {
      final request = http.Request(method, uri);
      request.headers.addAll(_headers(json: body != null));
      if (body != null) request.body = jsonEncode(body);
      final streamed = await _client.send(request).timeout(timeout);
      response = await http.Response.fromStream(streamed);
    } on TimeoutException {
      throw const ApiException(0, '请求超时，请检查网络后重试');
    } on http.ClientException catch (e) {
      throw ApiException(0, '网络请求失败：${e.message}');
    } catch (_) {
      throw const ApiException(0, '无法连接服务器，请检查网络');
    }

    final decoded = _decodeBody(response);
    if (response.statusCode < 200 || response.statusCode >= 300) {
      if (response.statusCode == 401) onUnauthorized?.call();
      throw ApiException(response.statusCode, _messageFrom(response, decoded));
    }
    if (!expectJson) return decoded;
    if (decoded == null && response.statusCode != 204) {
      throw const ApiException(500, '服务器返回了非 JSON 响应');
    }
    return decoded;
  }

  Future<Me> me() async {
    final data = await _request('GET', '/api/auth/me');
    if (data is! Map) throw const ApiException(500, '登录状态响应格式有误');
    return Me.fromJson(Map<String, dynamic>.from(data));
  }

  Future<void> logout() async {
    try {
      await _request('POST', '/api/auth/logout', expectJson: false);
    } finally {
      cookieToken = null;
    }
  }

  /// 用 SSO 的 id_token 换 IM 会话 Cookie（复用桌面端接口）。
  /// [refreshToken] 由 IM 后端加密托管，供后端插件代换 RAG/Agent 下游令牌。
  Future<void> exchangeDesktopIdToken(
    String idToken, {
    String? refreshToken,
  }) async {
    final uri = Uri.parse(AppConfig.apiUrl('/api/auth/desktop-exchange'));
    http.Response response;
    try {
      response = await _client
          .post(
            uri,
            headers: {
              'Content-Type': 'application/json',
              'Accept': 'application/json',
            },
            body: jsonEncode({
              'idToken': idToken,
              if (refreshToken != null && refreshToken.isNotEmpty)
                'refreshToken': refreshToken,
            }),
          )
          .timeout(const Duration(seconds: 20));
    } on TimeoutException {
      throw const ApiException(0, '登录服务请求超时');
    } on http.ClientException {
      throw const ApiException(0, '无法连接 IM 服务器');
    } catch (_) {
      throw const ApiException(0, '无法连接 IM 服务器');
    }
    final body = _decodeBody(response);
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw ApiException(response.statusCode, _messageFrom(response, body));
    }
    if (kIsWeb) {
      // 浏览器通过 Set-Cookie 自动保存会话，JS 读不到响应头；用哨兵表示已有会话。
      cookieToken = 'web-session';
      return;
    }
    final setCookie = response.headers['set-cookie'] ?? '';
    final token = extractSessionToken(setCookie);
    if (token == null) {
      throw const ApiException(401, '登录凭证无效或已过期，请重试');
    }
    cookieToken = token;
  }

  /// 本机登录页能力：是否启用钉钉扫码、SSO 源站（用于校验扫码 postMessage）
  Future<Map<String, dynamic>> getLocalLoginConfig() async {
    final data = await _request('GET', '/api/auth/local/config');
    if (data is Map) return Map<String, dynamic>.from(data);
    return const {'dingtalkEnabled': false};
  }

  /// 本地账号密码登录：SSO 在后端校验，浏览器/客户端不跳转 SSO 页面。
  Future<String?> localPasswordLogin(String username, String password) async {
    final uri = Uri.parse(AppConfig.apiUrl('/api/auth/local/password'));
    http.Response response;
    try {
      response = await _client
          .post(
            uri,
            headers: {
              'Content-Type': 'application/json',
              'Accept': 'application/json',
            },
            body: jsonEncode({'username': username, 'password': password}),
          )
          .timeout(const Duration(seconds: 25));
    } on TimeoutException {
      throw const ApiException(0, '登录请求超时，请检查网络后重试');
    } on http.ClientException {
      throw const ApiException(0, '无法连接 IM 服务器');
    } catch (_) {
      throw const ApiException(0, '无法连接 IM 服务器');
    }
    final body = _decodeBody(response);
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw ApiException(response.statusCode, _messageFrom(response, body));
    }
    if (kIsWeb) {
      cookieToken = 'web-session';
    } else {
      final token = extractSessionToken(response.headers['set-cookie'] ?? '');
      if (token == null) {
        throw const ApiException(401, '登录凭证无效或已过期，请重试');
      }
      cookieToken = token;
    }
    if (body is Map && body['sso_bridge_url'] is String) {
      return body['sso_bridge_url'] as String;
    }
    return null;
  }

  /// 本地钉钉扫码开始：返回可嵌入 iframe 的 SSO 扫码地址
  Future<String> startLocalDingTalk() async {
    final data = await _request('POST', '/api/auth/local/dingtalk/start');
    if (data is Map && data['qr_url'] is String) {
      return data['qr_url'] as String;
    }
    throw const ApiException(500, '二维码响应格式有误');
  }

  /// 本地钉钉扫码完成：提交 iframe 回传的授权码与 state，换取 IM 会话
  Future<void> completeLocalDingTalk(String code, String state) async {
    final uri = Uri.parse(AppConfig.apiUrl('/api/auth/local/dingtalk/complete'));
    http.Response response;
    try {
      response = await _client
          .post(
            uri,
            headers: {
              'Content-Type': 'application/json',
              'Accept': 'application/json',
              ..._headers(),
            },
            body: jsonEncode({'code': code, 'state': state}),
          )
          .timeout(const Duration(seconds: 25));
    } on TimeoutException {
      throw const ApiException(0, '登录请求超时，请检查网络后重试');
    } on http.ClientException {
      throw const ApiException(0, '无法连接 IM 服务器');
    } catch (_) {
      throw const ApiException(0, '无法连接 IM 服务器');
    }
    final body = _decodeBody(response);
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw ApiException(response.statusCode, _messageFrom(response, body));
    }
    if (kIsWeb) {
      cookieToken = 'web-session';
    } else {
      final token = extractSessionToken(response.headers['set-cookie'] ?? '');
      if (token == null) {
        throw const ApiException(401, '登录凭证无效或已过期，请重试');
      }
      cookieToken = token;
    }
  }

  Future<List<Conversation>> getConversations() async {
    final data = await _request('GET', '/api/conversations');
    if (data is! Map) return [];
    final list = data['conversations'];
    if (list is! List) return [];
    return list
        .whereType<Map>()
        .map((e) => Conversation.fromJson(Map<String, dynamic>.from(e)))
        .toList();
  }

  Future<List<Message>> getMessages(
    String conversationId, {
    int? beforeSeq,
    int limit = 30,
  }) async {
    final data = await _request(
      'GET',
      '/api/conversations/${Uri.encodeComponent(conversationId)}/messages',
      query: {
        'limit': '$limit',
        if (beforeSeq != null) 'beforeSeq': '$beforeSeq',
      },
    );
    if (data is! Map) return [];
    final list = data['messages'];
    if (list is! List) return [];
    return list
        .whereType<Map>()
        .map((e) => Message.fromJson(Map<String, dynamic>.from(e)))
        .toList();
  }

  Future<Message> sendTextMessage(String conversationId, String text) async {
    final data = await _request(
      'POST',
      '/api/conversations/${Uri.encodeComponent(conversationId)}/messages',
      body: {'clientMsgId': _uuid.v4(), 'type': 'text', 'text': text},
    );
    if (data is Map && data['message'] is Map) {
      return Message.fromJson(
        Map<String, dynamic>.from(data['message'] as Map),
      );
    }
    throw const ApiException(500, '发送消息响应格式有误');
  }

  Future<Message> sendAttachmentMessage(
    String conversationId, {
    required String attachmentId,
    required String type,
  }) async {
    final data = await _request(
      'POST',
      '/api/conversations/${Uri.encodeComponent(conversationId)}/messages',
      body: {
        'clientMsgId': _uuid.v4(),
        'type': type,
        'attachmentId': attachmentId,
      },
    );
    if (data is Map && data['message'] is Map) {
      return Message.fromJson(
        Map<String, dynamic>.from(data['message'] as Map),
      );
    }
    throw const ApiException(500, '发送附件消息响应格式有误');
  }

  Future<String> uploadAttachment({
    required List<int> bytes,
    required String kind,
    String? fileName,
  }) async {
    final rawName = (fileName ?? '').trim();
    final name = rawName.isEmpty ? 'file' : rawName;
    final request = http.MultipartRequest('POST', _uri('/api/attachments'));
    request.headers.addAll(_headers());
    request.fields['kind'] = kind;
    request.files.add(
      http.MultipartFile.fromBytes(
        'file',
        bytes,
        filename: name,
        contentType: _mediaTypeFor(name, kind),
      ),
    );
    http.Response response;
    try {
      final streamed = await _client
          .send(request)
          .timeout(const Duration(seconds: 120));
      response = await http.Response.fromStream(streamed);
    } on TimeoutException {
      throw const ApiException(0, '上传超时，请检查网络后重试');
    } on http.ClientException {
      throw const ApiException(0, '无法连接服务器');
    } catch (_) {
      throw const ApiException(0, '无法连接服务器');
    }
    final decoded = _decodeBody(response);
    if (response.statusCode < 200 || response.statusCode >= 300) {
      if (response.statusCode == 401) onUnauthorized?.call();
      throw ApiException(response.statusCode, _messageFrom(response, decoded));
    }
    if (decoded is Map && decoded['attachmentId'] is String) {
      return decoded['attachmentId'] as String;
    }
    throw const ApiException(500, '上传附件响应格式有误');
  }

  /// 大文件分片上传（普通文件 ≤1GB，每片 8MB；服务端中转 S3 Multipart）。
  Future<String> uploadFileChunked({
    required List<int> bytes,
    required String fileName,
    String? mime,
    void Function(int percent)? onProgress,
  }) async {
    final name = fileName.trim().isEmpty ? 'file' : fileName.trim();
    final resolvedMime = (mime == null || mime.trim().isEmpty)
        ? _mediaTypeFor(name, 'file').mimeType
        : mime.trim();
    final created = await _request(
      'POST',
      '/api/uploads',
      body: {
        'kind': 'file',
        'name': name,
        'size': bytes.length,
        'mime': resolvedMime,
      },
    );
    if (created is! Map ||
        created['uploadId'] is! String ||
        created['partSize'] is! num) {
      throw const ApiException(500, '初始化分片上传失败');
    }
    final uploadId = created['uploadId'] as String;
    final partSize = (created['partSize'] as num).toInt();
    if (partSize <= 0) throw const ApiException(500, '分片大小配置有误');
    final partsTotal = (bytes.length + partSize - 1) ~/ partSize;
    var uploaded = 0;
    try {
      for (var partNumber = 1; partNumber <= partsTotal; partNumber++) {
        final start = (partNumber - 1) * partSize;
        final end = start + partSize > bytes.length
            ? bytes.length
            : start + partSize;
        final chunk = bytes.sublist(start, end);
        var attempt = 0;
        for (;;) {
          try {
            final uri = _uri(
              '/api/uploads/${Uri.encodeComponent(uploadId)}/parts/$partNumber',
            );
            final headers = _headers();
            headers['Content-Type'] = 'application/octet-stream';
            final response = await _client
                .put(uri, headers: headers, body: chunk)
                .timeout(const Duration(seconds: 120));
            final decoded = _decodeBody(response);
            if (response.statusCode < 200 || response.statusCode >= 300) {
              if (response.statusCode == 401) onUnauthorized?.call();
              final retryable =
                  response.statusCode >= 500 ||
                  response.statusCode == 429 ||
                  response.statusCode == 408;
              if (retryable && attempt < 1) {
                attempt += 1;
                await Future<void>.delayed(const Duration(milliseconds: 300));
                continue;
              }
              throw ApiException(
                response.statusCode,
                _messageFrom(response, decoded),
              );
            }
            break;
          } on TimeoutException {
            if (attempt < 1) {
              attempt += 1;
              continue;
            }
            throw const ApiException(0, '分片上传超时，请重试');
          } on http.ClientException {
            if (attempt < 1) {
              attempt += 1;
              await Future<void>.delayed(const Duration(milliseconds: 300));
              continue;
            }
            throw const ApiException(0, '分片上传网络失败，请重试');
          }
        }
        uploaded = end;
        onProgress?.call(
          bytes.isEmpty
              ? 100
              : ((uploaded / bytes.length) * 100).floor().clamp(0, 100),
        );
      }
      final completed = await _request(
        'POST',
        '/api/uploads/${Uri.encodeComponent(uploadId)}/complete',
      );
      if (completed is Map && completed['attachmentId'] is String) {
        return completed['attachmentId'] as String;
      }
      throw const ApiException(500, '分片上传完成响应格式有误');
    } catch (_) {
      try {
        await _request(
          'DELETE',
          '/api/uploads/${Uri.encodeComponent(uploadId)}',
          expectJson: false,
        );
      } catch (_) {}
      rethrow;
    }
  }

  Future<int> markRead(String conversationId, int seq) async {
    final data = await _request(
      'POST',
      '/api/conversations/${Uri.encodeComponent(conversationId)}/read',
      body: {'seq': seq},
    );
    if (data is Map && data['lastReadSeq'] is num) {
      return (data['lastReadSeq'] as num).toInt();
    }
    return seq;
  }

  Future<List<Contact>> getUsers({String query = '', int limit = 500}) async {
    final data = await _request(
      'GET',
      '/api/users',
      query: {'q': query, 'limit': '$limit'},
    );
    if (data is! Map) return [];
    final list = data['users'];
    if (list is! List) return [];
    return list
        .whereType<Map>()
        .map((e) => Contact.fromJson(Map<String, dynamic>.from(e)))
        .toList();
  }

  Future<String> openDirect(String userId) async {
    final data = await _request(
      'POST',
      '/api/conversations/direct',
      body: {'userId': userId},
    );
    if (data is Map && data['conversation'] is Map) {
      final conv = data['conversation'] as Map;
      if (conv['id'] is String) return conv['id'] as String;
    }
    throw const ApiException(500, '创建单聊响应格式有误');
  }

  // ------------------------------------------------------------------ //
  //  音视频通话 / 会议
  // ------------------------------------------------------------------ //

  CallJoinResult _parseCallJoin(dynamic data) {
    if (data is Map && data['call'] is Map && data['rtc'] is Map) {
      return CallJoinResult(
        call: CallInfo.fromJson(Map<String, dynamic>.from(data['call'] as Map)),
        rtc: RtcInfo.fromJson(Map<String, dynamic>.from(data['rtc'] as Map)),
      );
    }
    throw const ApiException(500, '通话响应格式有误');
  }

  /// 在单聊里发起 1 对 1 语音/视频通话
  Future<CallJoinResult> startDirectCall({
    required String conversationId,
    required String mode,
  }) async {
    final data = await _request(
      'POST',
      '/api/calls/direct',
      body: {'conversationId': conversationId, 'mode': mode},
    );
    return _parseCallJoin(data);
  }

  /// 被叫接听来电
  Future<CallJoinResult> acceptCall(String callId) async {
    final data = await _request(
      'POST',
      '/api/calls/${Uri.encodeComponent(callId)}/accept',
    );
    return _parseCallJoin(data);
  }

  Future<void> rejectCall(String callId) async {
    await _request('POST', '/api/calls/${Uri.encodeComponent(callId)}/reject');
  }

  Future<void> cancelCall(String callId) async {
    await _request('POST', '/api/calls/${Uri.encodeComponent(callId)}/cancel');
  }

  Future<void> leaveCall(String callId) async {
    await _request('POST', '/api/calls/${Uri.encodeComponent(callId)}/leave');
  }

  Future<void> endCall(String callId) async {
    await _request('POST', '/api/calls/${Uri.encodeComponent(callId)}/end');
  }

  /// 创建会议（可绑定群聊发邀请卡片），返回会议记录与分享链接
  Future<MeetingCreateResult> createMeeting({
    String? title,
    String? conversationId,
  }) async {
    final data = await _request(
      'POST',
      '/api/calls/meeting',
      body: {'title': ?title, 'conversationId': ?conversationId},
    );
    if (data is Map && data['call'] is Map) {
      return MeetingCreateResult(
        call: CallInfo.fromJson(Map<String, dynamic>.from(data['call'] as Map)),
        joinUrl: data['joinUrl'] is String ? data['joinUrl'] as String : '',
      );
    }
    throw const ApiException(500, '创建会议响应格式有误');
  }

  /// 加入会议（返回进房凭证）
  Future<CallJoinResult> joinCall(String callId) async {
    final data = await _request(
      'POST',
      '/api/calls/${Uri.encodeComponent(callId)}/join',
    );
    return _parseCallJoin(data);
  }

  /// 60 秒内的未接来电（刷新/重连后补拉）
  Future<List<CallInfo>> incomingCalls() async {
    final data = await _request('GET', '/api/calls/incoming');
    if (data is! Map) return [];
    final list = data['calls'];
    if (list is! List) return [];
    final out = <CallInfo>[];
    for (final item in list) {
      if (item is Map) {
        try {
          out.add(CallInfo.fromJson(Map<String, dynamic>.from(item)));
        } catch (_) {
          // 跳过结构异常的行
        }
      }
    }
    return out;
  }

  Future<void> muteParticipant(
    String callId,
    String userId, {
    String kind = 'all',
  }) async {
    await _request(
      'POST',
      '/api/calls/${Uri.encodeComponent(callId)}/participants/${Uri.encodeComponent(userId)}/mute',
      body: {'kind': kind},
    );
  }

  Future<void> muteAll(String callId, {String kind = 'audio'}) async {
    await _request(
      'POST',
      '/api/calls/${Uri.encodeComponent(callId)}/mute-all',
      body: {'kind': kind},
    );
  }

  Future<void> removeParticipant(String callId, String userId) async {
    await _request(
      'POST',
      '/api/calls/${Uri.encodeComponent(callId)}/participants/${Uri.encodeComponent(userId)}/remove',
    );
  }

  // ------------------------------------------------------------------ //
  //  消息编辑 / 撤回 / 表情回应 / 删除 / 偏好 / 草稿
  // ------------------------------------------------------------------ //

  Future<Message> editMessage(String messageId, String text) async {
    final data = await _request(
      'PATCH',
      '/api/messages/${Uri.encodeComponent(messageId)}',
      body: {'text': text},
    );
    if (data is Map && data['message'] is Map) {
      return Message.fromJson(
        Map<String, dynamic>.from(data['message'] as Map),
      );
    }
    throw const ApiException(500, '编辑消息响应格式有误');
  }

  Future<Message?> recallMessage(
    String conversationId,
    String messageId,
  ) async {
    final data = await _request(
      'POST',
      '/api/conversations/${Uri.encodeComponent(conversationId)}/messages/${Uri.encodeComponent(messageId)}/revoke',
      expectJson: false,
    );
    if (data is Map && data['message'] is Map) {
      return Message.fromJson(
        Map<String, dynamic>.from(data['message'] as Map),
      );
    }
    return null;
  }

  Future<List<MessageReaction>> toggleReaction(
    String messageId,
    String emoji, {
    required bool add,
  }) async {
    final data = await _request(
      'POST',
      '/api/messages/${Uri.encodeComponent(messageId)}/reactions',
      body: {'emoji': emoji, 'op': add ? 'add' : 'remove'},
    );
    if (data is Map && data['reactions'] is List) {
      return (data['reactions'] as List)
          .whereType<Map>()
          .map((e) => MessageReaction.fromJson(Map<String, dynamic>.from(e)))
          .where((r) => r.emoji.isNotEmpty && r.userIds.isNotEmpty)
          .toList();
    }
    return const [];
  }

  Future<void> deleteConversation(String conversationId) async {
    await _request(
      'DELETE',
      '/api/conversations/${Uri.encodeComponent(conversationId)}',
      expectJson: false,
    );
  }

  Future<Map<String, dynamic>> updateConversationPrefs(
    String conversationId, {
    bool? pinned,
    String? muted,
    bool? markUnread,
  }) async {
    final body = <String, dynamic>{};
    if (pinned != null) body['pinned'] = pinned;
    if (muted != null) body['muted'] = muted;
    if (markUnread != null) body['markUnread'] = markUnread;
    final data = await _request(
      'PATCH',
      '/api/conversations/${Uri.encodeComponent(conversationId)}/prefs',
      body: body,
    );
    if (data is Map) return Map<String, dynamic>.from(data);
    return const {};
  }

  Future<String> getDraft(String conversationId) async {
    final data = await _request(
      'GET',
      '/api/conversations/${Uri.encodeComponent(conversationId)}/draft',
    );
    if (data is Map && data['text'] is String) return data['text'] as String;
    return '';
  }

  Future<void> saveDraft(String conversationId, String text) async {
    await _request(
      'PUT',
      '/api/conversations/${Uri.encodeComponent(conversationId)}/draft',
      body: {'text': text},
      expectJson: false,
    );
  }

  Future<Map<String, dynamic>> searchMessages({
    required String q,
    String? conversationId,
    String? senderId,
    int limit = 20,
    String? cursor,
  }) async {
    final data = await _request(
      'GET',
      '/api/search/messages',
      query: {
        'q': q,
        'limit': '$limit',
        if (conversationId != null && conversationId.isNotEmpty)
          'conversationId': conversationId,
        if (senderId != null && senderId.isNotEmpty) 'senderId': senderId,
        if (cursor != null && cursor.isNotEmpty) 'cursor': cursor,
      },
    );
    if (data is! Map) return const {'results': [], 'nextCursor': null};
    final results =
        (data['results'] is List ? data['results'] as List : const [])
            .whereType<Map>()
            .map((e) => SearchHit.fromJson(Map<String, dynamic>.from(e)))
            .toList();
    return {
      'results': results,
      'nextCursor': data['nextCursor'] is String
          ? data['nextCursor'] as String
          : null,
    };
  }

  // ------------------------------------------------------------------ //
  //  在线状态 / 通知设置 / 群公告 / 群待办 / 群文件 / 通话记录
  // ------------------------------------------------------------------ //

  Future<Map<String, PresenceEntry>> getPresence(List<String> userIds) async {
    if (userIds.isEmpty) return const {};
    final unique = userIds.where((id) => id.isNotEmpty).toSet().toList();
    if (unique.isEmpty) return const {};
    final data = await _request(
      'GET',
      '/api/presence',
      query: {'userIds': unique.take(200).join(',')},
    );
    if (data is! Map || data['presences'] is! Map) return const {};
    final out = <String, PresenceEntry>{};
    (data['presences'] as Map).forEach((key, value) {
      if (key is String && value is Map) {
        out[key] = PresenceEntry.fromJson(Map<String, dynamic>.from(value));
      }
    });
    return out;
  }

  Future<void> updateMyPresence({
    required String status,
    String? customStatus,
    String? customEmoji,
    int? ttlSeconds,
    bool clearTtl = false,
  }) async {
    final body = <String, dynamic>{
      'status': status,
      'customStatus': customStatus,
      'customEmoji': customEmoji,
    };
    if (clearTtl) {
      body['ttlSeconds'] = null;
    } else if (ttlSeconds != null) {
      body['ttlSeconds'] = ttlSeconds;
    }
    await _request('PUT', '/api/me/presence', body: body);
  }

  Future<NotificationSettings> getNotificationSettings() async {
    final data = await _request('GET', '/api/me/notification-settings');
    if (data is Map && data['settings'] is Map) {
      return NotificationSettings.fromJson(
        Map<String, dynamic>.from(data['settings'] as Map),
      );
    }
    return const NotificationSettings();
  }

  Future<NotificationSettings> updateNotificationSettings(
    Map<String, dynamic> patch,
  ) async {
    final data = await _request(
      'PATCH',
      '/api/me/notification-settings',
      body: patch,
    );
    if (data is Map && data['settings'] is Map) {
      return NotificationSettings.fromJson(
        Map<String, dynamic>.from(data['settings'] as Map),
      );
    }
    return getNotificationSettings();
  }

  Future<Map<String, dynamic>> getAnnouncements(
    String conversationId, {
    int limit = 30,
  }) async {
    final data = await _request(
      'GET',
      '/api/conversations/${Uri.encodeComponent(conversationId)}/announcements',
      query: {'limit': '$limit'},
    );
    if (data is! Map) {
      return const {'announcements': [], 'nextCursor': null, 'current': null};
    }
    final announcements =
        (data['announcements'] is List
                ? data['announcements'] as List
                : const [])
            .whereType<Map>()
            .map(
              (e) => GroupAnnouncement.fromJson(Map<String, dynamic>.from(e)),
            )
            .toList();
    final current = data['current'] is Map
        ? GroupCurrentAnnouncement.fromJson(
            Map<String, dynamic>.from(data['current'] as Map),
          )
        : null;
    return {
      'announcements': announcements,
      'nextCursor': data['nextCursor'] is String
          ? data['nextCursor'] as String
          : null,
      'current': current,
    };
  }

  Future<void> markAnnouncementRead(
    String conversationId,
    String announcementId,
  ) async {
    await _request(
      'POST',
      '/api/conversations/${Uri.encodeComponent(conversationId)}/announcements/${Uri.encodeComponent(announcementId)}/read',
      expectJson: false,
    );
  }

  Future<List<GroupTodo>> getGroupTodos(String conversationId) async {
    final data = await _request(
      'GET',
      '/api/conversations/${Uri.encodeComponent(conversationId)}/todos',
    );
    if (data is! Map || data['todos'] is! List) return const [];
    return (data['todos'] as List)
        .whereType<Map>()
        .map((e) => GroupTodo.fromJson(Map<String, dynamic>.from(e)))
        .toList();
  }

  Future<GroupTodo> createGroupTodo(
    String conversationId,
    String text, {
    String? assigneeId,
  }) async {
    final body = <String, dynamic>{'text': text};
    if (assigneeId != null) body['assigneeId'] = assigneeId;
    final data = await _request(
      'POST',
      '/api/conversations/${Uri.encodeComponent(conversationId)}/todos',
      body: body,
    );
    if (data is Map && data['todo'] is Map) {
      return GroupTodo.fromJson(Map<String, dynamic>.from(data['todo'] as Map));
    }
    throw const ApiException(500, '创建待办响应格式有误');
  }

  Future<GroupTodo> setGroupTodoDone(
    String conversationId,
    String todoId,
    bool done,
  ) async {
    final data = await _request(
      'PATCH',
      '/api/conversations/${Uri.encodeComponent(conversationId)}/todos/${Uri.encodeComponent(todoId)}',
      body: {'done': done},
    );
    if (data is Map && data['todo'] is Map) {
      return GroupTodo.fromJson(Map<String, dynamic>.from(data['todo'] as Map));
    }
    throw const ApiException(500, '更新待办响应格式有误');
  }

  Future<void> deleteGroupTodo(String conversationId, String todoId) async {
    await _request(
      'DELETE',
      '/api/conversations/${Uri.encodeComponent(conversationId)}/todos/${Uri.encodeComponent(todoId)}',
      expectJson: false,
    );
  }

  Future<List<GroupFileItem>> getGroupFiles(String conversationId) async {
    final data = await _request(
      'GET',
      '/api/conversations/${Uri.encodeComponent(conversationId)}/files',
      query: {'limit': '50'},
    );
    if (data is! Map || data['files'] is! List) return const [];
    return (data['files'] as List)
        .whereType<Map>()
        .map((e) => GroupFileItem.fromJson(Map<String, dynamic>.from(e)))
        .toList();
  }

  Future<Map<String, dynamic>> getCallHistory({
    String filter = 'all',
    String? before,
    int limit = 30,
  }) async {
    final data = await _request(
      'GET',
      '/api/calls/history',
      query: {
        'filter': filter,
        'limit': '$limit',
        if (before != null && before.isNotEmpty) 'before': before,
      },
    );
    if (data is! Map) {
      return const {'items': [], 'nextCursor': null, 'unseenMissedCount': 0};
    }
    final items = (data['items'] is List ? data['items'] as List : const [])
        .whereType<Map>()
        .map((e) => CallHistoryItem.fromJson(Map<String, dynamic>.from(e)))
        .toList();
    return {
      'items': items,
      'nextCursor': data['nextCursor'] is String
          ? data['nextCursor'] as String
          : null,
      'unseenMissedCount': data['unseenMissedCount'] is num
          ? (data['unseenMissedCount'] as num).toInt()
          : 0,
    };
  }

  Future<int> markMissedCallsSeen() async {
    final data = await _request('POST', '/api/calls/missed/read');
    if (data is Map && data['unseenMissedCount'] is num) {
      return (data['unseenMissedCount'] as num).toInt();
    }
    return 0;
  }

  // ------------------------------------------------------------------ //
  //  笔记（IM 后端 notes 插件，封装 RAG 现有能力）
  // ------------------------------------------------------------------ //

  Future<List<RagNotebook>> listNotebooks() async {
    final data = await _request('GET', '/api/notes/notebooks');
    if (data is! Map || data['notebooks'] is! List) return const [];
    return (data['notebooks'] as List)
        .whereType<Map>()
        .map((e) => RagNotebook.fromJson(Map<String, dynamic>.from(e)))
        .toList();
  }

  Future<List<RagNoteSummary>> listNotes({
    String? notebookId,
    int page = 1,
    int pageSize = 50,
  }) async {
    final data = await _request(
      'GET',
      '/api/notes',
      query: {
        'page': '$page',
        'page_size': '$pageSize',
        if (notebookId != null && notebookId.isNotEmpty) 'notebook_id': notebookId,
      },
    );
    if (data is! Map || data['items'] is! List) return const [];
    return (data['items'] as List)
        .whereType<Map>()
        .map((e) => RagNoteSummary.fromJson(Map<String, dynamic>.from(e)))
        .toList();
  }

  Future<List<RagNoteSummary>> listRecentNotes({int limit = 12}) async {
    final data = await _request(
      'GET',
      '/api/notes/recent',
      query: {'limit': '$limit'},
    );
    if (data is! Map || data['items'] is! List) return const [];
    return (data['items'] as List)
        .whereType<Map>()
        .map((e) => RagNoteSummary.fromJson(Map<String, dynamic>.from(e)))
        .toList();
  }

  Future<void> touchRecentNote(String id) async {
    try {
      await _request(
        'POST',
        '/api/notes/${Uri.encodeComponent(id)}/recent',
      );
    } catch (_) {
      // 记录最近访问失败不影响编辑
    }
  }

  Future<RagNote> getNote(String id) async {
    final data = await _request(
      'GET',
      '/api/notes/${Uri.encodeComponent(id)}',
    );
    if (data is! Map) throw const ApiException(500, '笔记响应格式有误');
    return RagNote.fromJson(Map<String, dynamic>.from(data));
  }

  Future<RagNote> createNote({
    required String title,
    String content = '',
    String? notebookId,
  }) async {
    final body = <String, dynamic>{'title': title, 'content': content};
    if (notebookId != null && notebookId.isNotEmpty) {
      body['notebook_id'] = notebookId;
    }
    final data = await _request('POST', '/api/notes', body: body);
    if (data is! Map) throw const ApiException(500, '笔记保存响应格式有误');
    return RagNote.fromJson(Map<String, dynamic>.from(data));
  }

  Future<RagNote> updateNote(
    String id, {
    String? title,
    String? content,
  }) async {
    final body = <String, dynamic>{};
    if (title != null) body['title'] = title;
    if (content != null) body['content'] = content;
    final data = await _request(
      'PUT',
      '/api/notes/${Uri.encodeComponent(id)}',
      body: body,
    );
    if (data is! Map) throw const ApiException(500, '笔记保存响应格式有误');
    return RagNote.fromJson(Map<String, dynamic>.from(data));
  }

  Future<void> deleteNote(String id) async {
    await _request('DELETE', '/api/notes/${Uri.encodeComponent(id)}');
  }

  Future<List<RagSearchHit>> searchNotes(String query, {int topK = 20}) async {
    final data = await _request(
      'POST',
      '/api/notes/search',
      body: {'query': query, 'top_k': topK},
    );
    if (data is! Map || data['results'] is! List) return const [];
    return (data['results'] as List)
        .whereType<Map>()
        .map((e) => RagSearchHit.fromJson(Map<String, dynamic>.from(e)))
        .toList();
  }

  // ------------------------------------------------------------------ //
  //  零号员工（IM 后端 agent 插件，封装 Agent 能力）
  // ------------------------------------------------------------------ //

  Future<ZeroEmployeeStatus> getZeroEmployeeStatus() async {
    final data = await _request('GET', '/api/agent/status');
    if (data is! Map) throw const ApiException(500, '零号员工状态响应格式有误');
    return ZeroEmployeeStatus.fromJson(Map<String, dynamic>.from(data));
  }

  Future<List<ZeroEmployeeSession>> getZeroEmployeeSessions({int limit = 5}) async {
    final data = await _request(
      'GET',
      '/api/agent/sessions',
      query: {'limit': '$limit'},
    );
    if (data is! Map || data['sessions'] is! List) return const [];
    return (data['sessions'] as List)
        .whereType<Map>()
        .map((e) => ZeroEmployeeSession.fromJson(Map<String, dynamic>.from(e)))
        .toList();
  }

  Future<Map<String, dynamic>> askZeroEmployee(
    String message, {
    String? sessionId,
  }) async {
    final body = <String, dynamic>{'message': message};
    if (sessionId != null && sessionId.isNotEmpty) body['session_id'] = sessionId;
    final data = await _request('POST', '/api/agent/chat', body: body);
    if (data is! Map) throw const ApiException(500, '零号员工对话响应格式有误');
    return Map<String, dynamic>.from(data);
  }

  /// 工作台 AI 助手同步提问：服务端等待 Agent 完成后返回最终回答（非流式）。
  Future<DailyAskResult> askAgent(
    String message, {
    String? sessionId,
  }) async {
    final body = <String, dynamic>{'message': message};
    if (sessionId != null && sessionId.isNotEmpty) body['session_id'] = sessionId;
    final data = await _request(
      'POST',
      '/api/agent/ask',
      body: body,
      timeout: const Duration(minutes: 3),
    );
    if (data is! Map) throw const ApiException(500, 'AI 助手响应格式有误');
    return DailyAskResult(
      sessionId: data['session_id'] is String ? data['session_id'] as String : '',
      content: data['content'] is String ? data['content'] as String : '',
    );
  }

  // ------------------------------------------------------------------ //
  //  AI 每日工作台
  // ------------------------------------------------------------------ //

  Future<DailyBrief> getDailyBrief({bool refresh = false}) async {
    final data = refresh
        ? await _request(
            'POST',
            '/api/daily/refresh',
            timeout: const Duration(minutes: 3),
          )
        : await _request(
            'GET',
            '/api/daily/today',
            timeout: const Duration(minutes: 3),
          );
    if (data is! Map) throw const ApiException(500, '每日工作内容响应格式有误');
    return DailyBrief.fromJson(Map<String, dynamic>.from(data));
  }

  /// 工作台置顶 AI 助手问答：经 IM 后端代理进入 Market 零号员工会话运行时。
  Future<DailyAskResult> askDailyAssistant(
    String message, {
    List<Map<String, String>> history = const [],
    String? sessionId,
  }) async {
    final body = <String, dynamic>{
      'message': message,
      'history': history.length > 6 ? history.sublist(history.length - 6) : history,
    };
    if (sessionId != null && sessionId.isNotEmpty) {
      body['conversation_id'] = sessionId;
    }
    final data = await _request(
      'POST',
      '/api/ai/ask',
      body: body,
      timeout: const Duration(seconds: 120),
    );
    if (data is Map && data['content'] is String) {
      return DailyAskResult(
        sessionId: data['conversation_id'] is String
            ? data['conversation_id'] as String
            : '',
        content: data['content'] as String,
      );
    }
    throw const ApiException(500, 'AI 助手响应格式有误');
  }

  // ------------------------------------------------------------------ //
  //  日程
  // ------------------------------------------------------------------ //

  Future<List<CalendarEvent>> getCalendarEvents({
    DateTime? from,
    DateTime? to,
  }) async {
    final data = await _request(
      'GET',
      '/api/calendar/events',
      query: {
        if (from != null) 'from': from.toUtc().toIso8601String(),
        if (to != null) 'to': to.toUtc().toIso8601String(),
      },
    );
    if (data is! Map || data['events'] is! List) return const [];
    return (data['events'] as List)
        .whereType<Map>()
        .map((e) => CalendarEvent.fromJson(Map<String, dynamic>.from(e)))
        .toList();
  }

  Future<CalendarEvent> createCalendarEvent({
    required String title,
    String description = '',
    String location = '',
    required DateTime startAt,
    required DateTime endAt,
    bool allDay = false,
    int? remindMinutes,
  }) async {
    final data = await _request(
      'POST',
      '/api/calendar/events',
      body: {
        'title': title,
        'description': description,
        'location': location,
        'startAt': startAt.toUtc().toIso8601String(),
        'endAt': endAt.toUtc().toIso8601String(),
        'allDay': allDay,
        'remindMinutes': remindMinutes,
      },
    );
    if (data is! Map || data['event'] is! Map) {
      throw const ApiException(500, '日程保存响应格式有误');
    }
    return CalendarEvent.fromJson(
      Map<String, dynamic>.from(data['event'] as Map),
    );
  }

  Future<CalendarEvent> updateCalendarEvent(
    String id, {
    required String title,
    required String description,
    required String location,
    required DateTime startAt,
    required DateTime endAt,
    required bool allDay,
    int? remindMinutes,
  }) async {
    final data = await _request(
      'PATCH',
      '/api/calendar/events/${Uri.encodeComponent(id)}',
      body: {
        'title': title,
        'description': description,
        'location': location,
        'startAt': startAt.toUtc().toIso8601String(),
        'endAt': endAt.toUtc().toIso8601String(),
        'allDay': allDay,
        'remindMinutes': remindMinutes,
      },
    );
    if (data is! Map || data['event'] is! Map) {
      throw const ApiException(500, '日程保存响应格式有误');
    }
    return CalendarEvent.fromJson(
      Map<String, dynamic>.from(data['event'] as Map),
    );
  }

  Future<void> deleteCalendarEvent(String id) async {
    await _request('DELETE', '/api/calendar/events/${Uri.encodeComponent(id)}');
  }

  // ------------------------------------------------------------------ //
  //  云盘
  // ------------------------------------------------------------------ //

  Future<DriveListing> listDriveItems({String? parentId}) async {
    final data = await _request(
      'GET',
      '/api/drive/items',
      query: {
        if (parentId != null && parentId.isNotEmpty) 'parentId': parentId,
      },
    );
    if (data is! Map) throw const ApiException(500, '云盘列表响应格式有误');
    return DriveListing.fromJson(Map<String, dynamic>.from(data));
  }

  Future<DriveItem> createDriveFolder(String name, {String? parentId}) async {
    final body = <String, dynamic>{'name': name};
    if (parentId != null && parentId.isNotEmpty) body['parentId'] = parentId;
    final data = await _request('POST', '/api/drive/folders', body: body);
    if (data is! Map || data['item'] is! Map) {
      throw const ApiException(500, '新建文件夹响应格式有误');
    }
    return DriveItem.fromJson(Map<String, dynamic>.from(data['item'] as Map));
  }

  Future<DriveItem> uploadDriveFile({
    required List<int> bytes,
    required String fileName,
    String? mime,
    String? parentId,
  }) async {
    final request = http.MultipartRequest('POST', _uri('/api/drive/files'));
    request.headers.addAll(_headers());
    request.headers.remove('Content-Type');
    if (parentId != null && parentId.isNotEmpty) {
      request.fields['parentId'] = parentId;
    }
    final contentType = (mime != null && mime.trim().isNotEmpty)
        ? MediaType.parse(mime.trim())
        : _mediaTypeFor(fileName, 'file');
    request.files.add(
      http.MultipartFile.fromBytes(
        'file',
        bytes,
        filename: fileName,
        contentType: contentType,
      ),
    );
    http.Response response;
    try {
      final streamed = await _client
          .send(request)
          .timeout(const Duration(minutes: 5));
      response = await http.Response.fromStream(streamed);
    } on TimeoutException {
      throw const ApiException(0, '上传超时，请检查网络后重试');
    } on http.ClientException catch (e) {
      throw ApiException(0, '上传失败：${e.message}');
    } catch (_) {
      throw const ApiException(0, '上传失败，请检查网络');
    }
    final decoded = _decodeBody(response);
    if (response.statusCode < 200 || response.statusCode >= 300) {
      if (response.statusCode == 401) onUnauthorized?.call();
      throw ApiException(response.statusCode, _messageFrom(response, decoded));
    }
    if (decoded is! Map || decoded['item'] is! Map) {
      throw const ApiException(500, '上传响应格式有误');
    }
    return DriveItem.fromJson(
      Map<String, dynamic>.from(decoded['item'] as Map),
    );
  }

  Future<DriveItem> renameDriveItem(String id, String name) async {
    final data = await _request(
      'PATCH',
      '/api/drive/items/${Uri.encodeComponent(id)}',
      body: {'name': name},
    );
    if (data is! Map || data['item'] is! Map) {
      throw const ApiException(500, '重命名响应格式有误');
    }
    return DriveItem.fromJson(Map<String, dynamic>.from(data['item'] as Map));
  }

  Future<DriveItem> moveDriveItem(String id, String? parentId) async {
    final data = await _request(
      'PATCH',
      '/api/drive/items/${Uri.encodeComponent(id)}',
      body: {'parentId': parentId},
    );
    if (data is! Map || data['item'] is! Map) {
      throw const ApiException(500, '移动响应格式有误');
    }
    return DriveItem.fromJson(Map<String, dynamic>.from(data['item'] as Map));
  }

  Future<void> deleteDriveItem(String id) async {
    await _request('DELETE', '/api/drive/items/${Uri.encodeComponent(id)}');
  }

  Future<List<DriveItem>> getDriveTrash() async {
    final data = await _request('GET', '/api/drive/trash');
    if (data is! Map || data['items'] is! List) return const [];
    return (data['items'] as List)
        .whereType<Map>()
        .map((e) => DriveItem.fromJson(Map<String, dynamic>.from(e)))
        .toList();
  }

  Future<DriveItem> restoreDriveItem(String id) async {
    final data = await _request(
      'POST',
      '/api/drive/items/${Uri.encodeComponent(id)}/restore',
    );
    if (data is! Map || data['item'] is! Map) {
      throw const ApiException(500, '恢复响应格式有误');
    }
    return DriveItem.fromJson(Map<String, dynamic>.from(data['item'] as Map));
  }

  Future<void> purgeDriveItem(String id) async {
    await _request(
      'DELETE',
      '/api/drive/items/${Uri.encodeComponent(id)}/purge',
    );
  }

  Future<List<int>> downloadDriveItem(String id) async {
    final uri = _uri('/api/drive/items/${Uri.encodeComponent(id)}/download');
    http.Response response;
    try {
      response = await _client
          .get(uri, headers: _headers())
          .timeout(const Duration(minutes: 2));
    } on TimeoutException {
      throw const ApiException(0, '下载超时，请稍后重试');
    } on http.ClientException catch (e) {
      throw ApiException(0, '下载失败：${e.message}');
    }
    if (response.statusCode < 200 || response.statusCode >= 300) {
      if (response.statusCode == 401) onUnauthorized?.call();
      final decoded = _decodeBody(response);
      throw ApiException(response.statusCode, _messageFrom(response, decoded));
    }
    return response.bodyBytes;
  }

  String driveDownloadUrl(String id) =>
      _uri('/api/drive/items/${Uri.encodeComponent(id)}/download').toString();

  Map<String, String> attachmentHeaders() {
    if (kIsWeb) return const {};
    final token = cookieToken;
    if (token == null || token.isEmpty) return const {};
    return {'Cookie': 'im_sid=$token'};
  }

  void close() {
    _client.close();
  }
}

String? extractSessionToken(String setCookieHeader) {
  if (setCookieHeader.isEmpty) return null;
  final match = RegExp(
    r'(?:^|[;,]\s*)im_sid=([^;,\s]+)',
  ).firstMatch(setCookieHeader);
  return match?.group(1);
}

MediaType _mediaTypeFor(String fileName, String kind) {
  final lower = fileName.toLowerCase();
  final ext = lower.contains('.')
      ? lower.substring(lower.lastIndexOf('.') + 1)
      : '';
  if (kind == 'image') {
    switch (ext) {
      case 'png':
        return MediaType('image', 'png');
      case 'gif':
        return MediaType('image', 'gif');
      case 'webp':
        return MediaType('image', 'webp');
      case 'heic':
        return MediaType('image', 'heic');
      default:
        return MediaType('image', 'jpeg');
    }
  }
  switch (ext) {
    case 'pdf':
      return MediaType('application', 'pdf');
    case 'txt':
    case 'md':
    case 'log':
      return MediaType('text', 'plain', {'charset': 'utf-8'});
    case 'json':
      return MediaType('application', 'json');
    case 'zip':
      return MediaType('application', 'zip');
    case 'doc':
      return MediaType('application', 'msword');
    case 'docx':
      return MediaType(
        'application',
        'vnd.openxmlformats-officedocument.wordprocessingml.document',
      );
    case 'xls':
      return MediaType('application', 'vnd.ms-excel');
    case 'xlsx':
      return MediaType(
        'application',
        'vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      );
    case 'png':
      return MediaType('image', 'png');
    case 'jpg':
    case 'jpeg':
      return MediaType('image', 'jpeg');
    case 'gif':
      return MediaType('image', 'gif');
    case 'mp4':
      return MediaType('video', 'mp4');
    case 'mp3':
      return MediaType('audio', 'mpeg');
    default:
      return MediaType('application', 'octet-stream');
  }
}
