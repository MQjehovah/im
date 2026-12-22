import 'dart:async';

import 'package:flutter/foundation.dart';

import '../core/api_client.dart';
import '../core/auth_service.dart';
import '../core/models.dart';
import '../core/notification_service.dart';
import '../core/session_store.dart';
import '../core/ws_client.dart';
import '../features/call/call_controller.dart';

class _TypingEntry {
  final String name;
  final DateTime expiresAt;

  _TypingEntry(this.name, this.expiresAt);
}

class AppState extends ChangeNotifier {
  final ApiClient api = ApiClient();
  final SessionStore sessionStore = SessionStore();
  final NotificationService notifications = NotificationService();
  late final AuthService authService;
  late final WsClient wsClient;
  /// 音视频通话/会议状态机（RTC 引擎可替换，缺省 LiveKit）
  late final CallController call;

  bool booting = true;
  bool loggingIn = false;
  Me? me;
  String? startupError;

  List<Conversation> conversations = [];
  bool loadingConversations = false;
  String? conversationsError;

  final Map<String, List<Message>> _messages = {};
  final Map<String, bool> _hasMore = {};
  final Set<String> _loadingMessages = {};
  final Map<String, _TypingEntry> _typing = {};
  final Map<String, Timer> _typingTimers = {};
  String? activeConversationId;

  WsConnectionState wsState = WsConnectionState.idle;

  bool _disposed = false;
  bool _connectedOnce = false;
  bool _handlingUnauthorized = false;

  AppState() {
    authService = AuthService(api: api, store: sessionStore);
    wsClient = WsClient(onEvent: _onWsEvent, onState: _onWsState);
    call = CallController(api: api, selfId: () => me?.id, selfName: () => me?.name);
    // 通话状态变化同样驱动全局重建（来电/通话页/聊天页按钮状态）
    call.addListener(_notify);
    api.onUnauthorized = _onUnauthorized;
  }

  static String messageOf(Object error) {
    if (error is ApiException) return error.message;
    return error.toString().replaceFirst('Exception: ', '');
  }

  void _notify() {
    if (!_disposed) notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    for (final timer in _typingTimers.values) {
      timer.cancel();
    }
    _typingTimers.clear();
    call.removeListener(_notify);
    call.dispose();
    wsClient.close();
    api.close();
    authService.bridge.dispose();
    super.dispose();
  }

  // ------------------------------------------------------------------ //
  //  会话生命周期
  // ------------------------------------------------------------------ //

  Future<void> init() async {
    booting = true;
    startupError = null;
    _notify();
    await notifications.init();
    try {
      final callbackUser = await authService.consumeWebCallback();
      final restored = callbackUser ?? await authService.restoreSession();
      if (restored != null) {
        me = restored;
        _startRealtime();
        await loadConversations();
      }
    } catch (e) {
      startupError = messageOf(e);
    } finally {
      booting = false;
      _notify();
    }
  }

  Future<void> login() async {
    if (loggingIn) return;
    loggingIn = true;
    startupError = null;
    _notify();
    try {
      final user = await authService.login();
      me = user;
      _connectedOnce = false;
      _startRealtime();
      await loadConversations();
    } finally {
      loggingIn = false;
      _notify();
    }
  }

  Future<void> logout() async {
    try {
      await api.logout();
    } catch (_) {
      // 服务端失败也要清本地会话
    }
    await _clearSession();
  }

  Future<void> _clearSession() async {
    call.reset();
    await wsClient.close();
    api.cookieToken = null;
    await sessionStore.clear();
    me = null;
    conversations = [];
    conversationsError = null;
    loadingConversations = false;
    _messages.clear();
    _hasMore.clear();
    _loadingMessages.clear();
    _typing.clear();
    for (final timer in _typingTimers.values) {
      timer.cancel();
    }
    _typingTimers.clear();
    activeConversationId = null;
    wsState = WsConnectionState.idle;
    _connectedOnce = false;
    _notify();
  }

  void _startRealtime() {
    final token = api.cookieToken;
    if (token == null || token.isEmpty) return;
    wsClient.connect(token);
  }

  void _onUnauthorized() {
    if (me == null || _handlingUnauthorized) return;
    _handlingUnauthorized = true;
    Future<void>(() async {
      await _clearSession();
      _handlingUnauthorized = false;
    });
  }

  // ------------------------------------------------------------------ //
  //  会话列表
  // ------------------------------------------------------------------ //

  int get totalUnread =>
      conversations.fold<int>(0, (sum, c) => sum + (c.unread > 0 ? c.unread : 0));

  Conversation? conversationById(String id) {
    for (final c in conversations) {
      if (c.id == id) return c;
    }
    return null;
  }

  Future<void> loadConversations() async {
    if (me == null) return;
    loadingConversations = true;
    conversationsError = null;
    _notify();
    try {
      final list = await api.getConversations();
      conversations = _sortedConversations(list);
    } catch (e) {
      conversationsError = messageOf(e);
    } finally {
      loadingConversations = false;
      _notify();
    }
  }

  List<Conversation> _sortedConversations(List<Conversation> list) {
    final copy = [...list];
    copy.sort((a, b) {
      if (a.pinned != b.pinned) return a.pinned ? -1 : 1;
      final ta = a.lastActivity?.millisecondsSinceEpoch ?? 0;
      final tb = b.lastActivity?.millisecondsSinceEpoch ?? 0;
      return tb.compareTo(ta);
    });
    return copy;
  }

  // ------------------------------------------------------------------ //
  //  消息
  // ------------------------------------------------------------------ //

  List<Message> messagesFor(String conversationId) =>
      List.unmodifiable(_messages[conversationId] ?? const []);

  bool hasMoreMessages(String conversationId) => _hasMore[conversationId] ?? false;

  bool isLoadingMessages(String conversationId) =>
      _loadingMessages.contains(conversationId);

  String? typingText(String conversationId) {
    final entry = _typing[conversationId];
    if (entry == null) return null;
    if (entry.expiresAt.isBefore(DateTime.now())) return null;
    return '${entry.name} 正在输入…';
  }

  List<Message> _sortedUnique(List<Message> list) {
    final byId = <String, Message>{};
    for (final m in list) {
      if (m.id.isNotEmpty) byId[m.id] = m;
    }
    final out = byId.values.toList();
    out.sort((a, b) {
      final seqDiff = a.seq.compareTo(b.seq);
      if (seqDiff != 0) return seqDiff;
      return (a.createdAt?.millisecondsSinceEpoch ?? 0)
          .compareTo(b.createdAt?.millisecondsSinceEpoch ?? 0);
    });
    return out;
  }

  Future<void> openConversation(String conversationId) async {
    activeConversationId = conversationId;
    _notify();
    await loadMessages(conversationId, refresh: true);
    await markRead(conversationId);
  }

  void leaveConversation(String conversationId) {
    if (activeConversationId == conversationId) {
      activeConversationId = null;
      _notify();
    }
  }

  Future<void> loadMessages(String conversationId, {bool refresh = false}) async {
    if (_loadingMessages.contains(conversationId)) return;
    _loadingMessages.add(conversationId);
    _notify();
    try {
      final list = await api.getMessages(conversationId, limit: 30);
      final sorted = _sortedUnique(list);
      _messages[conversationId] = sorted;
      final oldest = sorted.isEmpty ? 0 : sorted.first.seq;
      _hasMore[conversationId] = sorted.length >= 30 && oldest > 1;
      if (activeConversationId == conversationId && sorted.isNotEmpty) {
        unawaited(markRead(conversationId));
      }
    } catch (_) {
      // 列表页保留旧缓存，错误由调用方/下拉刷新提示
    } finally {
      _loadingMessages.remove(conversationId);
      _notify();
    }
  }

  Future<void> loadMoreMessages(String conversationId) async {
    if (_loadingMessages.contains(conversationId)) return;
    if (!(_hasMore[conversationId] ?? false)) return;
    final current = _messages[conversationId] ?? const <Message>[];
    if (current.isEmpty) return;
    final oldestSeq = current.first.seq;
    if (oldestSeq <= 1) {
      _hasMore[conversationId] = false;
      _notify();
      return;
    }
    _loadingMessages.add(conversationId);
    _notify();
    try {
      final older = await api.getMessages(conversationId, beforeSeq: oldestSeq, limit: 30);
      final merged = _sortedUnique([...older, ...current]);
      _messages[conversationId] = merged;
      _hasMore[conversationId] = older.length >= 30 && (older.isNotEmpty && older.first.seq > 1);
    } catch (_) {
      // 保留现状，下次再试
    } finally {
      _loadingMessages.remove(conversationId);
      _notify();
    }
  }

  Future<void> markRead(String conversationId) async {
    final conv = conversationById(conversationId);
    if (conv == null) return;
    final cached = _messages[conversationId];
    var targetSeq = conv.lastSeq;
    if (cached != null && cached.isNotEmpty && cached.last.seq > targetSeq) {
      targetSeq = cached.last.seq;
    }
    if (targetSeq <= 0) return;
    if (targetSeq <= conv.lastReadSeq && conv.unread == 0 && !conv.hasMention) return;
    try {
      final lastRead = await api.markRead(conversationId, targetSeq);
      conv.lastReadSeq = lastRead;
      conv.unread = conv.lastSeq > lastRead ? conv.lastSeq - lastRead : 0;
      if (conv.unread == 0) conv.hasMention = false;
      _notify();
    } catch (_) {
      // 已读推进失败不阻塞聊天
    }
  }

  Future<void> sendText(String conversationId, String text) async {
    final message = await api.sendTextMessage(conversationId, text);
    _appendMessage(conversationId, message);
    _notify();
  }

  Future<void> sendAttachment(
    String conversationId, {
    required List<int> bytes,
    required String kind,
    String? fileName,
  }) async {
    final attachmentId = await api.uploadAttachment(
      bytes: bytes,
      kind: kind,
      fileName: fileName,
    );
    final message = await api.sendAttachmentMessage(
      conversationId,
      attachmentId: attachmentId,
      type: kind,
    );
    _appendMessage(conversationId, message);
    _notify();
  }

  void _appendMessage(String conversationId, Message message) {
    final existing = _messages[conversationId];
    if (existing != null) {
      _messages[conversationId] = _sortedUnique([...existing, message]);
    } else if (activeConversationId == conversationId) {
      _messages[conversationId] = [message];
    }
    final conv = conversationById(conversationId);
    if (conv == null) {
      unawaited(loadConversations());
      return;
    }
    if (message.seq > conv.lastSeq) {
      // 更新最后一条摘要
    }
    conv.lastMessage = LastMessageSummary(
      seq: message.seq,
      text: message.preview,
      senderId: message.senderId,
      type: message.type,
      createdAt: message.createdAt,
    );
    final oldLastSeq = conv.lastSeq;
    if (message.seq > conv.lastSeq) {
      conv.lastSeq = message.seq;
    }
    if (me != null && message.senderId == me!.id) {
      if (message.seq > conv.lastReadSeq) conv.lastReadSeq = message.seq;
    } else if (activeConversationId != conversationId && message.seq > oldLastSeq) {
      conv.unread += 1;
    }
    conversations = _sortedConversations(conversations);
  }

  // ------------------------------------------------------------------ //
  //  通讯录 / 我的
  // ------------------------------------------------------------------ //

  Future<List<Contact>> loadContacts({String query = ''}) {
    return api.getUsers(query: query, limit: 500);
  }

  Future<String> openDirect(String userId) async {
    final id = await api.openDirect(userId);
    await loadConversations();
    return id;
  }

  // ------------------------------------------------------------------ //
  //  实时事件
  // ------------------------------------------------------------------ //

  void _onWsState(WsConnectionState next) {
    final previous = wsState;
    wsState = next;
    if (next == WsConnectionState.connected) {
      if (_connectedOnce) {
        unawaited(loadConversations());
        final active = activeConversationId;
        if (active != null) unawaited(loadMessages(active, refresh: true));
      }
      _connectedOnce = true;
      // WS 重连/首连后补拉 60 秒内的未接来电（漏事件兜底）
      unawaited(call.syncIncoming());
    } else if (next == WsConnectionState.offline && previous == WsConnectionState.connected) {
      // UI 上展示重连中
    }
    _notify();
  }

  void _onWsEvent(Map<String, dynamic> event) {
    final type = event['type'];
    // 音视频通话/会议事件（call:invited / call:accepted / ...）交给通话状态机
    if (type is String && type.startsWith('call:')) {
      call.handleRealtimeEvent(event);
      return;
    }
    if (type == 'message') {
      _handleIncomingMessage(event);
      return;
    }
    if (type == 'read') {
      final conversationId = event['conversationId'] is String ? event['conversationId'] as String : '';
      final lastReadSeq = event['lastReadSeq'] is num ? (event['lastReadSeq'] as num).toInt() : null;
      final userId = event['userId'] is String ? event['userId'] as String : '';
      final conv = conversationById(conversationId);
      if (conv != null && lastReadSeq != null && userId != me?.id) {
        conv.peerLastReadSeq = lastReadSeq;
        _notify();
      }
      return;
    }
    if (type == 'message_revoked') {
      final conversationId = event['conversationId'] is String ? event['conversationId'] as String : '';
      final messageId = event['messageId'] is String ? event['messageId'] as String : '';
      final list = _messages[conversationId];
      if (list != null) {
        _messages[conversationId] = [
          for (final m in list)
            if (m.id == messageId)
              Message(
                id: m.id,
                conversationId: m.conversationId,
                seq: m.seq,
                senderId: m.senderId,
                senderName: m.senderName,
                type: m.type,
                text: '',
                card: null,
                attachment: null,
                createdAt: m.createdAt,
                revoked: true,
              )
            else
              m,
        ];
      }
      final conv = conversationById(conversationId);
      if (conv != null) {
        conv.lastMessage = LastMessageSummary(
          seq: conv.lastSeq,
          text: '[已撤回]',
          senderId: conv.lastMessage?.senderId ?? '',
          type: conv.lastMessage?.type ?? 'text',
          createdAt: conv.lastMessage?.createdAt,
        );
      }
      _notify();
      return;
    }
    if (type == 'conversation_updated' || type == 'conversation_removed') {
      unawaited(loadConversations());
      return;
    }
    if (type == 'typing') {
      final conversationId = event['conversationId'] is String ? event['conversationId'] as String : '';
      final userId = event['userId'] is String ? event['userId'] as String : '';
      final name = event['name'] is String ? event['name'] as String : '有人';
      if (conversationId.isEmpty || userId == me?.id) return;
      _typing[conversationId] = _TypingEntry(name, DateTime.now().add(const Duration(seconds: 4)));
      _typingTimers[conversationId]?.cancel();
      _typingTimers[conversationId] = Timer(const Duration(seconds: 4), () {
        _typing.remove(conversationId);
        _notify();
      });
      _notify();
    }
  }

  void _handleIncomingMessage(Map<String, dynamic> event) {
    final rawMessage = event['message'];
    if (rawMessage is! Map) return;
    final message = Message.fromJson(Map<String, dynamic>.from(rawMessage));
    final conversationId = event['conversationId'] is String
        ? event['conversationId'] as String
        : message.conversationId;
    if (conversationId.isEmpty) return;
    final conv = conversationById(conversationId);
    if (conv == null) {
      unawaited(loadConversations());
      return;
    }
    final isDuplicate = message.seq <= conv.lastSeq;
    if (!isDuplicate) {
      conv.lastMessage = LastMessageSummary(
        seq: message.seq,
        text: message.preview,
        senderId: message.senderId,
        type: message.type,
        createdAt: message.createdAt,
      );
      conv.lastSeq = message.seq;
      conv.lastActivity = message.createdAt ?? DateTime.now();
    }
    final isMine = message.senderId == me?.id;
    if (activeConversationId == conversationId) {
      final existing = _messages[conversationId] ?? const <Message>[];
      if (!existing.any((m) => m.id == message.id)) {
        _messages[conversationId] = _sortedUnique([...existing, message]);
      }
      if (!isMine) unawaited(markRead(conversationId));
    } else if (!isDuplicate && !isMine) {
      conv.unread += 1;
      if (!conv.muted && me != null) {
        unawaited(notifications.showMessage(
          title: conv.displayName,
          body: message.preview,
        ));
      }
    }
    conversations = _sortedConversations(conversations);
    _notify();
  }
}
