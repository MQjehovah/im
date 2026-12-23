import 'dart:async';

import 'package:flutter/foundation.dart';

import '../core/api_client.dart';
import '../core/app_messenger.dart';
import '../core/auth_service.dart';
import '../core/local_login_web.dart';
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

  final Map<String, PresenceEntry> presence = {};
  NotificationSettings notificationSettings = const NotificationSettings();
  double? uploadProgress;
  int pendingTodoCount = 0;
  List<CallHistoryItem> callHistory = [];
  String? callHistoryNextCursor;
  int unseenMissedCount = 0;
  bool loadingCallHistory = false;
  String? callHistoryError;

  Timer? _presenceTimer;
  bool _disposed = false;
  bool _connectedOnce = false;
  bool _handlingUnauthorized = false;

  AppState() {
    authService = AuthService(api: api, store: sessionStore);
    wsClient = WsClient(onEvent: _onWsEvent, onState: _onWsState);
    call = CallController(
      api: api,
      selfId: () => me?.id,
      selfName: () => me?.name,
    );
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
    _presenceTimer?.cancel();
    _presenceTimer = null;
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
        await Future.wait([
          loadConversations(),
          loadNotificationSettings(),
          loadCallHistory(refresh: true, markSeen: false),
        ]);
        unawaited(loadPresenceFor([restored.id]));
      }
    } catch (e) {
      startupError = messageOf(e);
    } finally {
      booting = false;
      _notify();
    }
  }

  /// 登录成功后的统一收尾：落用户、连实时、拉首屏数据。
  Future<void> _enterLoggedIn(Me user) async {
    me = user;
    _connectedOnce = false;
    _startRealtime();
    await Future.wait([
      loadConversations(),
      loadNotificationSettings(),
      loadCallHistory(refresh: true, markSeen: false),
    ]);
    unawaited(loadPresenceFor([user.id]));
  }

  /// 原生端：拉起系统浏览器完成 SSO 授权码 + PKCE 登录。
  Future<void> login() async {
    if (loggingIn) return;
    loggingIn = true;
    startupError = null;
    _notify();
    try {
      final user = await authService.login();
      await _enterLoggedIn(user);
    } finally {
      loggingIn = false;
      _notify();
    }
  }

  /// Web 本地登录页：账号密码由 IM 后端向 SSO 嵌入式接口校验，不离开当前页面。
  ///
  /// 登录成功后通过隐藏 iframe 回写 SSO 会话 Cookie，保证 Agent/RAG 等系统仍可单点登录。
  Future<void> loginLocalWithPassword(String username, String password) async {
    if (loggingIn) return;
    loggingIn = true;
    startupError = null;
    _notify();
    try {
      final bridgeUrl = await api.localPasswordLogin(username, password);
      if (kIsWeb && bridgeUrl != null && bridgeUrl.isNotEmpty) {
        await syncSsoBridge(bridgeUrl);
      }
      final user = await api.me();
      await _enterLoggedIn(user);
    } finally {
      loggingIn = false;
      _notify();
    }
  }

  /// Web 本地登录页：钉钉扫码在 iframe 内完成，回传授权码后在后端换 IM 会话。
  Future<void> loginLocalDingTalk(String code, String state) async {
    if (loggingIn) return;
    loggingIn = true;
    startupError = null;
    _notify();
    try {
      await api.completeLocalDingTalk(code, state);
      final user = await api.me();
      await _enterLoggedIn(user);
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
    _presenceTimer?.cancel();
    _presenceTimer = null;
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
    presence.clear();
    pendingTodoCount = 0;
    notificationSettings = const NotificationSettings();
    callHistory = [];
    callHistoryNextCursor = null;
    unseenMissedCount = 0;
    loadingCallHistory = false;
    callHistoryError = null;
    _notify();
  }

  void _startRealtime() {
    final token = api.cookieToken;
    if (token == null || token.isEmpty) return;
    wsClient.connect(token);
    _presenceTimer?.cancel();
    _presenceTimer = Timer.periodic(const Duration(seconds: 30), (_) {
      unawaited(_refreshConversationPresence());
    });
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

  int get totalUnread => conversations.fold<int>(
    0,
    (sum, c) => sum + (c.unread > 0 ? c.unread : 0),
  );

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
      unawaited(_refreshConversationPresence());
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
      if (a.hasMention != b.hasMention) return a.hasMention ? -1 : 1;
      final au = a.unread > 0 || a.marked ? 1 : 0;
      final bu = b.unread > 0 || b.marked ? 1 : 0;
      if (au != bu) return bu.compareTo(au);
      final ta = a.lastActivity?.millisecondsSinceEpoch ?? 0;
      final tb = b.lastActivity?.millisecondsSinceEpoch ?? 0;
      if (ta != tb) return tb.compareTo(ta);
      return a.id.compareTo(b.id);
    });
    return copy;
  }

  // ------------------------------------------------------------------ //
  //  在线状态 / 通知设置
  // ------------------------------------------------------------------ //

  PresenceEntry presenceOf(String userId) =>
      presence[userId] ?? PresenceEntry.offline;

  Future<void> loadPresenceFor(Iterable<String> userIds) async {
    final ids = userIds.where((id) => id.isNotEmpty).toSet().take(200).toList();
    if (ids.isEmpty) return;
    try {
      final map = await api.getPresence(ids);
      if (map.isEmpty) return;
      presence.addAll(map);
      _notify();
    } catch (_) {
      // 状态查询失败不影响主流程，下次轮询补拉
    }
  }

  Future<void> _refreshConversationPresence() async {
    final ids = conversations
        .where((c) => c.peer != null && c.peer!.id.isNotEmpty)
        .map((c) => c.peer!.id);
    await loadPresenceFor(ids);
  }

  Future<void> loadNotificationSettings() async {
    try {
      notificationSettings = await api.getNotificationSettings();
      _notify();
    } catch (_) {
      // 保留默认设置
    }
  }

  Future<bool> updateNotificationSettings(Map<String, dynamic> patch) async {
    final previous = notificationSettings;
    try {
      notificationSettings = await api.updateNotificationSettings(patch);
      _notify();
      return true;
    } catch (e) {
      notificationSettings = previous;
      _notify();
      showAppToast(messageOf(e));
      return false;
    }
  }

  Future<bool> updateMyPresence({
    required String status,
    String? customStatus,
    String? customEmoji,
    int? ttlSeconds,
    bool clearTtl = false,
  }) async {
    try {
      await api.updateMyPresence(
        status: status,
        customStatus: customStatus,
        customEmoji: customEmoji,
        ttlSeconds: ttlSeconds,
        clearTtl: clearTtl,
      );
      final selfId = me?.id;
      if (selfId != null) await loadPresenceFor([selfId]);
      return true;
    } catch (e) {
      showAppToast(messageOf(e));
      return false;
    }
  }

  // ------------------------------------------------------------------ //
  //  消息编辑 / 撤回 / 表情回应
  // ------------------------------------------------------------------ //

  Message? _findMessage(String messageId) {
    for (final list in _messages.values) {
      for (final m in list) {
        if (m.id == messageId) return m;
      }
    }
    return null;
  }

  void _replaceMessage(String conversationId, Message next) {
    final list = _messages[conversationId];
    if (list == null) return;
    _messages[conversationId] = [
      for (final m in list)
        if (m.id == next.id) next else m,
    ];
    final conv = conversationById(conversationId);
    if (conv != null && conv.lastMessage?.seq == next.seq) {
      conv.lastMessage = LastMessageSummary(
        seq: next.seq,
        text: next.preview,
        senderId: next.senderId,
        type: next.type,
        createdAt: next.createdAt,
      );
    }
    _notify();
  }

  Future<bool> editMessage(
    String conversationId,
    String messageId,
    String text,
  ) async {
    try {
      final updated = await api.editMessage(messageId, text);
      _replaceMessage(conversationId, updated);
      return true;
    } catch (e) {
      showAppToast(messageOf(e));
      return false;
    }
  }

  Future<bool> recallMessage(String conversationId, String messageId) async {
    try {
      await api.recallMessage(conversationId, messageId);
      final existing = _findMessage(messageId);
      if (existing != null) {
        _replaceMessage(
          conversationId,
          existing.copyWith(
            revoked: true,
            text: '',
            clearAttachment: true,
            reactions: const [],
          ),
        );
      }
      final conv = conversationById(conversationId);
      if (conv != null && conv.lastMessage?.seq == existing?.seq) {
        conv.lastMessage = LastMessageSummary(
          seq: conv.lastMessage!.seq,
          text: '[已撤回]',
          senderId: conv.lastMessage!.senderId,
          type: conv.lastMessage!.type,
          createdAt: conv.lastMessage!.createdAt,
        );
        _notify();
      }
      return true;
    } catch (e) {
      showAppToast(messageOf(e));
      return false;
    }
  }

  Future<void> toggleReaction(
    String conversationId,
    String messageId,
    String emoji,
  ) async {
    final message = _findMessage(messageId);
    if (message == null) return;
    final selfId = me?.id ?? '';
    final mine = message.reactions.any(
      (r) => r.emoji == emoji && r.userIds.contains(selfId),
    );
    try {
      final reactions = await api.toggleReaction(messageId, emoji, add: !mine);
      _replaceMessage(conversationId, message.copyWith(reactions: reactions));
    } catch (e) {
      showAppToast(messageOf(e));
    }
  }

  // ------------------------------------------------------------------ //
  //  会话管理（隐藏 / 偏好）
  // ------------------------------------------------------------------ //

  Future<bool> deleteConversation(String conversationId) async {
    try {
      await api.deleteConversation(conversationId);
      conversations = conversations
          .where((c) => c.id != conversationId)
          .toList();
      _messages.remove(conversationId);
      _hasMore.remove(conversationId);
      if (activeConversationId == conversationId) activeConversationId = null;
      _notify();
      return true;
    } catch (e) {
      showAppToast(messageOf(e));
      return false;
    }
  }

  Future<bool> updateConversationPrefs(
    String conversationId, {
    bool? pinned,
    String? muted,
    bool? markUnread,
  }) async {
    try {
      final result = await api.updateConversationPrefs(
        conversationId,
        pinned: pinned,
        muted: muted,
        markUnread: markUnread,
      );
      final conv = conversationById(conversationId);
      if (conv != null) {
        if (result['pinned'] is bool) conv.pinned = result['pinned'] as bool;
        if (result['muted'] is bool) conv.muted = result['muted'] as bool;
        if (result['marked'] is bool) conv.marked = result['marked'] as bool;
        conversations = _sortedConversations(conversations);
        _notify();
      }
      return true;
    } catch (e) {
      showAppToast(messageOf(e));
      return false;
    }
  }

  // ------------------------------------------------------------------ //
  //  群公告 / 群待办 / 群文件 / 通话记录
  // ------------------------------------------------------------------ //

  Future<Map<String, dynamic>> loadAnnouncements(String conversationId) {
    return api.getAnnouncements(conversationId);
  }

  Future<bool> markAnnouncementRead(
    String conversationId,
    String announcementId,
  ) async {
    try {
      await api.markAnnouncementRead(conversationId, announcementId);
      return true;
    } catch (e) {
      showAppToast(messageOf(e));
      return false;
    }
  }

  Future<List<GroupTodo>> loadGroupTodos(String conversationId) =>
      api.getGroupTodos(conversationId);

  Future<List<GroupFileItem>> loadGroupFiles(String conversationId) =>
      api.getGroupFiles(conversationId);

  Future<CallHistoryItem?> loadCallHistory({
    bool refresh = true,
    bool markSeen = true,
    String filter = 'all',
  }) async {
    if (loadingCallHistory) return null;
    loadingCallHistory = true;
    callHistoryError = null;
    if (refresh) {
      callHistory = [];
      callHistoryNextCursor = null;
    }
    _notify();
    try {
      final data = await api.getCallHistory(
        filter: filter,
        before: refresh ? null : callHistoryNextCursor,
      );
      final items = (data['items'] as List? ?? const [])
          .cast<CallHistoryItem>();
      callHistory = refresh ? items : [...callHistory, ...items];
      callHistoryNextCursor = data['nextCursor'] is String
          ? data['nextCursor'] as String
          : null;
      unseenMissedCount = data['unseenMissedCount'] is int
          ? data['unseenMissedCount'] as int
          : 0;
      if (markSeen && unseenMissedCount > 0) {
        try {
          unseenMissedCount = await api.markMissedCallsSeen();
        } catch (_) {}
      }
      return items.isNotEmpty ? items.first : null;
    } catch (e) {
      callHistoryError = messageOf(e);
      return null;
    } finally {
      loadingCallHistory = false;
      _notify();
    }
  }

  Future<void> markMissedCallsSeen() async {
    if (unseenMissedCount <= 0) return;
    try {
      unseenMissedCount = await api.markMissedCallsSeen();
      _notify();
    } catch (_) {}
  }

  void setPendingTodoCount(int count) {
    final next = count < 0 ? 0 : count;
    if (pendingTodoCount == next) return;
    pendingTodoCount = next;
    _notify();
  }

  // ------------------------------------------------------------------ //
  //  消息
  // ------------------------------------------------------------------ //

  List<Message> messagesFor(String conversationId) =>
      List.unmodifiable(_messages[conversationId] ?? const []);

  bool hasMoreMessages(String conversationId) =>
      _hasMore[conversationId] ?? false;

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
      return (a.createdAt?.millisecondsSinceEpoch ?? 0).compareTo(
        b.createdAt?.millisecondsSinceEpoch ?? 0,
      );
    });
    return out;
  }

  Future<void> openConversation(String conversationId, {int? focusSeq}) async {
    activeConversationId = conversationId;
    _notify();
    if (focusSeq != null && focusSeq > 0) {
      final hit = await loadMessagesAround(conversationId, focusSeq);
      final conv = conversationById(conversationId);
      if (conv != null && focusSeq >= conv.lastSeq) {
        await markRead(conversationId);
      }
      if (hit == null && _messages[conversationId] == null) {
        await loadMessages(conversationId, refresh: true);
      }
      return;
    }
    await loadMessages(conversationId, refresh: true);
    await markRead(conversationId);
  }

  /// 加载包含指定 seq 的一页历史（以目标 seq 为窗口末尾），用于搜索结果跳转定位。
  Future<Message?> loadMessagesAround(String conversationId, int seq) async {
    final cached = _messages[conversationId];
    if (cached != null && cached.any((m) => m.seq == seq)) {
      return cached.firstWhere((m) => m.seq == seq);
    }
    _loadingMessages.add(conversationId);
    _notify();
    try {
      final list = await api.getMessages(
        conversationId,
        beforeSeq: seq + 1,
        limit: 30,
      );
      final sorted = _sortedUnique(list);
      _messages[conversationId] = sorted;
      _hasMore[conversationId] = sorted.isNotEmpty && sorted.first.seq > 1;
      _notify();
      for (final m in sorted) {
        if (m.seq == seq) return m;
      }
      return null;
    } catch (_) {
      return null;
    } finally {
      _loadingMessages.remove(conversationId);
      _notify();
    }
  }

  void leaveConversation(String conversationId) {
    if (activeConversationId == conversationId) {
      activeConversationId = null;
      _notify();
    }
  }

  Future<void> loadMessages(
    String conversationId, {
    bool refresh = false,
  }) async {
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
      final older = await api.getMessages(
        conversationId,
        beforeSeq: oldestSeq,
        limit: 30,
      );
      final merged = _sortedUnique([...older, ...current]);
      _messages[conversationId] = merged;
      _hasMore[conversationId] =
          older.length >= 30 && (older.isNotEmpty && older.first.seq > 1);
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
    if (targetSeq <= conv.lastReadSeq && conv.unread == 0 && !conv.hasMention) {
      return;
    }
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

  static const int chunkUploadThresholdBytes = 50 * 1024 * 1024;

  Future<void> sendAttachment(
    String conversationId, {
    required List<int> bytes,
    required String kind,
    String? fileName,
  }) async {
    String attachmentId;
    uploadProgress = kind == 'file' && bytes.length > chunkUploadThresholdBytes
        ? 0
        : null;
    _notify();
    try {
      if (kind == 'file' && bytes.length > chunkUploadThresholdBytes) {
        attachmentId = await api.uploadFileChunked(
          bytes: bytes,
          fileName: fileName ?? 'file',
          onProgress: (percent) {
            uploadProgress = percent / 100;
            _notify();
          },
        );
      } else {
        attachmentId = await api.uploadAttachment(
          bytes: bytes,
          kind: kind,
          fileName: fileName,
        );
      }
    } finally {
      uploadProgress = null;
      _notify();
    }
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
    } else if (activeConversationId != conversationId &&
        message.seq > oldLastSeq) {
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
    } else if (next == WsConnectionState.offline &&
        previous == WsConnectionState.connected) {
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
    if (type == 'message_updated') {
      final raw = event['message'];
      if (raw is Map) {
        final updated = Message.fromJson(Map<String, dynamic>.from(raw));
        if (updated.id.isNotEmpty) {
          _replaceMessage(updated.conversationId, updated);
        }
      }
      return;
    }
    if (type == 'message_reactions') {
      final conversationId = event['conversationId'] is String
          ? event['conversationId'] as String
          : '';
      final messageId = event['messageId'] is String
          ? event['messageId'] as String
          : '';
      final existing = _findMessage(messageId);
      if (existing != null) {
        final reactions = event['reactions'] is List
            ? (event['reactions'] as List)
                  .whereType<Map>()
                  .map(
                    (e) =>
                        MessageReaction.fromJson(Map<String, dynamic>.from(e)),
                  )
                  .where((r) => r.emoji.isNotEmpty && r.userIds.isNotEmpty)
                  .toList()
            : const <MessageReaction>[];
        _replaceMessage(
          conversationId.isEmpty ? existing.conversationId : conversationId,
          existing.copyWith(reactions: reactions),
        );
      }
      return;
    }
    if (type == 'presence_updated') {
      final userId = event['userId'] is String ? event['userId'] as String : '';
      final raw = event['presence'];
      if (userId.isNotEmpty && raw is Map) {
        presence[userId] = PresenceEntry.fromJson(
          Map<String, dynamic>.from(raw),
        );
        _notify();
      }
      return;
    }
    if (type == 'read') {
      final conversationId = event['conversationId'] is String
          ? event['conversationId'] as String
          : '';
      final lastReadSeq = event['lastReadSeq'] is num
          ? (event['lastReadSeq'] as num).toInt()
          : null;
      final userId = event['userId'] is String ? event['userId'] as String : '';
      final conv = conversationById(conversationId);
      if (conv != null && lastReadSeq != null && userId != me?.id) {
        conv.peerLastReadSeq = lastReadSeq;
        _notify();
      }
      return;
    }
    if (type == 'message_revoked') {
      final conversationId = event['conversationId'] is String
          ? event['conversationId'] as String
          : '';
      final messageId = event['messageId'] is String
          ? event['messageId'] as String
          : '';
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
      final conversationId = event['conversationId'] is String
          ? event['conversationId'] as String
          : '';
      final userId = event['userId'] is String ? event['userId'] as String : '';
      final name = event['name'] is String ? event['name'] as String : '有人';
      if (conversationId.isEmpty || userId == me?.id) return;
      _typing[conversationId] = _TypingEntry(
        name,
        DateTime.now().add(const Duration(seconds: 4)),
      );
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
        unawaited(
          notifications.showMessage(
            title: conv.displayName,
            body: message.preview,
          ),
        );
      }
    }
    conversations = _sortedConversations(conversations);
    _notify();
  }
}
