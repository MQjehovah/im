import 'dart:async';
import 'dart:convert';

import 'package:http/http.dart' as http;

import 'config.dart';
import 'http_client.dart';
import 'rag_auth.dart';

class RagException implements Exception {
  final int statusCode;
  final String message;

  const RagException(this.statusCode, this.message);

  @override
  String toString() => message;
}

String _s(dynamic v, [String fallback = '']) => v is String ? v : fallback;
DateTime? _t(dynamic v) {
  if (v is! String || v.isEmpty) return null;
  return DateTime.tryParse(v)?.toLocal();
}

class RagNotebook {
  final String id;
  final String name;
  final String icon;
  final String description;
  final String visibility;

  const RagNotebook({
    required this.id,
    required this.name,
    this.icon = '',
    this.description = '',
    this.visibility = '',
  });

  factory RagNotebook.fromJson(Map<String, dynamic> json) => RagNotebook(
    id: _s(json['id']),
    name: _s(json['name'], '未命名笔记本'),
    icon: _s(json['icon']),
    description: _s(json['description']),
    visibility: _s(json['visibility']),
  );
}

class RagNoteSummary {
  final String id;
  final String title;
  final String notebookId;
  final String icon;
  final DateTime? updatedAt;
  final DateTime? createdAt;

  const RagNoteSummary({
    required this.id,
    required this.title,
    this.notebookId = '',
    this.icon = '',
    this.updatedAt,
    this.createdAt,
  });

  factory RagNoteSummary.fromJson(Map<String, dynamic> json) => RagNoteSummary(
    id: _s(json['id']),
    title: _s(json['title'], '无标题'),
    notebookId: _s(json['notebook_id']),
    icon: _s(json['icon']),
    updatedAt: _t(json['updated_at']),
    createdAt: _t(json['created_at']),
  );
}

class RagNote {
  final String id;
  final String title;
  final String content;
  final String notebookId;
  final String icon;
  final DateTime? updatedAt;
  final DateTime? createdAt;

  const RagNote({
    required this.id,
    required this.title,
    required this.content,
    this.notebookId = '',
    this.icon = '',
    this.updatedAt,
    this.createdAt,
  });

  factory RagNote.fromJson(Map<String, dynamic> json) => RagNote(
    id: _s(json['id']),
    title: _s(json['title'], '无标题'),
    content: _s(json['content']),
    notebookId: _s(json['notebook_id']),
    icon: _s(json['icon']),
    updatedAt: _t(json['updated_at']),
    createdAt: _t(json['created_at']),
  );
}

class RagSearchHit {
  final String id;
  final String title;
  final String content;
  final double score;
  final String source;

  const RagSearchHit({
    required this.id,
    required this.title,
    required this.content,
    required this.score,
    required this.source,
  });

  factory RagSearchHit.fromJson(Map<String, dynamic> json) => RagSearchHit(
    id: _s(json['id']),
    title: _s(json['title'], '无标题'),
    content: _s(json['content']),
    score: json['score'] is num ? (json['score'] as num).toDouble() : 0,
    source: _s(json['source']),
  );
}

/// RAG 现有笔记能力的只读/写入客户端（不修改 RAG 后端）。
class RagClient {
  final RagAuth _auth;
  final http.Client _client;

  RagClient({required RagAuth auth, http.Client? client})
    : _auth = auth,
      _client = client ?? createHttpClient();

  Future<dynamic> _request(
    String method,
    String path, {
    Map<String, String?>? query,
    Object? body,
    bool retryOnUnauthorized = true,
  }) async {
    final token = await _auth.ensureAccessToken();
    if (token == null || token.isEmpty) {
      throw const RagException(401, '登录状态已失效，请重新登录');
    }
    var uri = Uri.parse(AppConfig.ragUrl(path));
    if (query != null) {
      final cleaned = <String, String>{};
      query.forEach((key, value) {
        if (value != null && value.isNotEmpty) cleaned[key] = value;
      });
      if (cleaned.isNotEmpty) {
        uri = uri.replace(
          queryParameters: {...uri.queryParameters, ...cleaned},
        );
      }
    }
    final request = http.Request(method, uri);
    request.headers['Accept'] = 'application/json';
    request.headers['Authorization'] = 'Bearer $token';
    if (body != null) {
      request.headers['Content-Type'] = 'application/json; charset=utf-8';
      request.body = jsonEncode(body);
    }
    http.Response response;
    try {
      final streamed = await _client
          .send(request)
          .timeout(const Duration(seconds: 40));
      response = await http.Response.fromStream(streamed);
    } on TimeoutException {
      throw const RagException(0, '笔记服务请求超时，请稍后重试');
    } on http.ClientException catch (e) {
      throw RagException(0, '无法连接笔记服务：${e.message}');
    } catch (_) {
      throw const RagException(0, '无法连接笔记服务');
    }

    dynamic decoded;
    final text = utf8.decode(response.bodyBytes);
    if (text.trim().isNotEmpty) {
      try {
        decoded = jsonDecode(text);
      } catch (_) {
        decoded = null;
      }
    }
    if (response.statusCode == 401 && retryOnUnauthorized) {
      await _auth.invalidateAccessToken();
      try {
        return await _request(
          method,
          path,
          query: query,
          body: body,
          retryOnUnauthorized: false,
        );
      } on RagAuthException catch (e) {
        throw RagException(401, e.message);
      }
    }
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw RagException(
        response.statusCode,
        _errorMessage(response.statusCode, decoded),
      );
    }
    return decoded;
  }

  String _errorMessage(int statusCode, dynamic decoded) {
    if (decoded is Map && decoded['detail'] != null) {
      final detail = decoded['detail'];
      if (detail is String && detail.isNotEmpty) return detail;
      if (detail is List && detail.isNotEmpty) {
        final first = detail.first;
        if (first is Map && first['msg'] is String) {
          return first['msg'] as String;
        }
      }
      return detail.toString();
    }
    if (statusCode == 401) return '登录已过期，请重新登录';
    if (statusCode == 403) return '无权访问该笔记';
    return '笔记服务请求失败（$statusCode）';
  }

  Future<List<RagNotebook>> listNotebooks() async {
    final data = await _request('GET', '/api/notebooks');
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
      '/api/pages',
      query: {
        'page': '$page',
        'page_size': '$pageSize',
        if (notebookId != null && notebookId.isNotEmpty)
          'notebook_id': notebookId,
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
      '/api/me/recent-pages',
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
      await _request('POST', '/api/me/recent-pages', body: {'page_id': id});
    } catch (_) {
      // 记录最近访问失败不影响编辑
    }
  }

  Future<RagNote> getNote(String id) async {
    final data = await _request('GET', '/api/pages/${Uri.encodeComponent(id)}');
    if (data is! Map) throw const RagException(500, '笔记响应格式有误');
    return RagNote.fromJson(Map<String, dynamic>.from(data));
  }

  Future<RagNote> createNote({
    required String title,
    String content = '',
    String? notebookId,
  }) async {
    final data = await _request(
      'POST',
      '/api/pages',
      body: {
        'title': title,
        'content': content,
        if (notebookId != null && notebookId.isNotEmpty)
          'notebook_id': notebookId,
      },
    );
    if (data is! Map) throw const RagException(500, '笔记保存响应格式有误');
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
      '/api/pages/${Uri.encodeComponent(id)}',
      body: body,
    );
    if (data is! Map) throw const RagException(500, '笔记保存响应格式有误');
    return RagNote.fromJson(Map<String, dynamic>.from(data));
  }

  Future<void> deleteNote(String id) async {
    await _request('DELETE', '/api/pages/${Uri.encodeComponent(id)}');
  }

  Future<List<RagSearchHit>> searchNotes(String query, {int topK = 20}) async {
    final data = await _request(
      'POST',
      '/api/search',
      body: {
        'query': query,
        'top_k': topK,
        'mode': 'fast',
        'include_code': false,
      },
    );
    if (data is! Map || data['results'] is! List) return const [];
    return (data['results'] as List)
        .whereType<Map>()
        .map((e) => RagSearchHit.fromJson(Map<String, dynamic>.from(e)))
        .toList();
  }

  void close() {
    _client.close();
  }
}
