// AI 每日工作台数据模型（对应 IM 后端 /api/daily/today 与 /api/daily/refresh）。

String _dstr(dynamic v, [String fallback = '']) => v is String ? v : fallback;
int _dint(dynamic v, [int fallback = 0]) => v is num ? v.toInt() : fallback;
bool _dbool(dynamic v, [bool fallback = false]) => v is bool ? v : fallback;
DateTime? _dtime(dynamic v) {
  if (v is! String || v.isEmpty) return null;
  return DateTime.tryParse(v)?.toLocal();
}

String _two(int value) => value.toString().padLeft(2, '0');

String formatDailyClock(DateTime time) => '${_two(time.hour)}:${_two(time.minute)}';

class DailyTodoItem {
  final String id;
  final String text;
  final String conversationId;
  final String conversationName;
  final String role; // assignee | creator
  final DateTime? createdAt;
  final String priority; // high | normal
  final String reason;

  const DailyTodoItem({
    required this.id,
    required this.text,
    required this.conversationId,
    required this.conversationName,
    required this.role,
    this.createdAt,
    required this.priority,
    required this.reason,
  });

  bool get isHigh => priority == 'high';
  bool get isAssignee => role == 'assignee';

  factory DailyTodoItem.fromJson(Map<String, dynamic> json) => DailyTodoItem(
        id: _dstr(json['id']),
        text: _dstr(json['text']),
        conversationId: _dstr(json['conversationId']),
        conversationName: _dstr(json['conversationName'], '群聊'),
        role: _dstr(json['role'], 'assignee'),
        createdAt: _dtime(json['createdAt']),
        priority: _dstr(json['priority'], 'normal'),
        reason: _dstr(json['reason']),
      );
}

class DailyImportantEvent {
  final String id;
  final String type; // mention | announcement | missed_call
  final String title;
  final String detail;
  final String? conversationId;
  final String? messageId;
  final String? callId;
  final DateTime? createdAt;
  final String reason;

  const DailyImportantEvent({
    required this.id,
    required this.type,
    required this.title,
    required this.detail,
    this.conversationId,
    this.messageId,
    this.callId,
    this.createdAt,
    required this.reason,
  });

  factory DailyImportantEvent.fromJson(Map<String, dynamic> json) =>
      DailyImportantEvent(
        id: _dstr(json['id']),
        type: _dstr(json['type'], 'mention'),
        title: _dstr(json['title']),
        detail: _dstr(json['detail']),
        conversationId: json['conversationId'] is String
            ? json['conversationId'] as String
            : null,
        messageId: json['messageId'] is String ? json['messageId'] as String : null,
        callId: json['callId'] is String ? json['callId'] as String : null,
        createdAt: _dtime(json['createdAt']),
        reason: _dstr(json['reason']),
      );

  String get typeLabel => switch (type) {
        'announcement' => '群公告',
        'missed_call' => '未接来电',
        _ => '@ 我的消息',
      };
}

class DailyMeetingItem {
  final String id;
  final String source; // schedule | call
  final String title;
  final DateTime startAt;
  final DateTime? endAt;
  final String location;
  final bool allDay;
  final String status; // upcoming | ongoing | ended
  final String description;
  final int? durationSeconds;
  final String tip;

  const DailyMeetingItem({
    required this.id,
    required this.source,
    required this.title,
    required this.startAt,
    this.endAt,
    required this.location,
    required this.allDay,
    required this.status,
    required this.description,
    this.durationSeconds,
    required this.tip,
  });

  factory DailyMeetingItem.fromJson(Map<String, dynamic> json) {
    final start = _dtime(json['startAt']) ?? DateTime.now();
    return DailyMeetingItem(
      id: _dstr(json['id']),
      source: _dstr(json['source'], 'schedule'),
      title: _dstr(json['title'], '会议'),
      startAt: start,
      endAt: _dtime(json['endAt']),
      location: _dstr(json['location']),
      allDay: _dbool(json['allDay']),
      status: _dstr(json['status'], 'upcoming'),
      description: _dstr(json['description']),
      durationSeconds:
          json['durationSeconds'] is num ? (json['durationSeconds'] as num).toInt() : null,
      tip: _dstr(json['tip']),
    );
  }

  bool get isCall => source == 'call';
  bool get isOngoing => status == 'ongoing';
  bool get isEnded => status == 'ended';

  String get clockLabel {
    if (allDay) return '全天';
    final startLabel = formatDailyClock(startAt);
    final end = endAt;
    if (end == null) return startLabel;
    final endLabel = formatDailyClock(end);
    if (endLabel == startLabel) return startLabel;
    return '$startLabel–$endLabel';
  }

  String get statusLabel => switch (status) {
        'ongoing' => '进行中',
        'ended' => '已结束',
        _ => '即将开始',
      };
}

class DailyFocusItem {
  final String type;
  final String id;
  final String title;
  final String reason;

  const DailyFocusItem({
    required this.type,
    required this.id,
    required this.title,
    required this.reason,
  });

  factory DailyFocusItem.fromJson(Map<String, dynamic> json) => DailyFocusItem(
        type: _dstr(json['type'], 'todo'),
        id: _dstr(json['id']),
        title: _dstr(json['title']),
        reason: _dstr(json['reason']),
      );
}

class DailyStats {
  final int todosPending;
  final int todosDoneToday;
  final int meetingsToday;
  final int importantEvents;
  final int unreadConversations;

  const DailyStats({
    this.todosPending = 0,
    this.todosDoneToday = 0,
    this.meetingsToday = 0,
    this.importantEvents = 0,
    this.unreadConversations = 0,
  });

  factory DailyStats.fromJson(Map<String, dynamic> json) => DailyStats(
        todosPending: _dint(json['todosPending']),
        todosDoneToday: _dint(json['todosDoneToday']),
        meetingsToday: _dint(json['meetingsToday']),
        importantEvents: _dint(json['importantEvents']),
        unreadConversations: _dint(json['unreadConversations']),
      );
}

class DailyBrief {
  final String date;
  final String timezone;
  final DateTime? generatedAt;
  final String aiStatus;
  final String headline;
  final List<DailyFocusItem> focus;
  final List<DailyTodoItem> todos;
  final List<DailyImportantEvent> importantEvents;
  final List<DailyMeetingItem> meetings;
  final String summaryText;
  final List<String> suggestions;
  final DailyStats stats;

  const DailyBrief({
    required this.date,
    required this.timezone,
    this.generatedAt,
    required this.aiStatus,
    required this.headline,
    required this.focus,
    required this.todos,
    required this.importantEvents,
    required this.meetings,
    required this.summaryText,
    required this.suggestions,
    required this.stats,
  });

  bool get isAi => aiStatus == 'ai';

  factory DailyBrief.fromJson(Map<String, dynamic> json) {
    List<T> parseList<T>(dynamic raw, T Function(Map<String, dynamic>) parse) {
      if (raw is! List) return const [];
      final out = <T>[];
      for (final item in raw) {
        if (item is Map) out.add(parse(Map<String, dynamic>.from(item)));
      }
      return out;
    }

    final summaryRaw = json['summary'];
    final summary = summaryRaw is Map ? Map<String, dynamic>.from(summaryRaw) : const <String, dynamic>{};
    final statsRaw = json['stats'];
    final statsMap = statsRaw is Map ? Map<String, dynamic>.from(statsRaw) : const <String, dynamic>{};
    final rawSuggestions = summary['suggestions'];
    final suggestions = rawSuggestions is List
        ? rawSuggestions.whereType<String>().where((e) => e.trim().isNotEmpty).toList()
        : const <String>[];

    return DailyBrief(
      date: _dstr(json['date']),
      timezone: _dstr(json['timezone'], 'Asia/Shanghai'),
      generatedAt: _dtime(json['generatedAt']),
      aiStatus: _dstr(json['aiStatus'], 'fallback'),
      headline: _dstr(json['headline']),
      focus: parseList(json['focus'], DailyFocusItem.fromJson)
          .where((e) => e.id.isNotEmpty)
          .toList(),
      todos: parseList(json['todos'], DailyTodoItem.fromJson)
          .where((e) => e.id.isNotEmpty)
          .toList(),
      importantEvents: parseList(json['importantEvents'], DailyImportantEvent.fromJson)
          .where((e) => e.id.isNotEmpty)
          .toList(),
      meetings: parseList(json['meetings'], DailyMeetingItem.fromJson)
          .where((e) => e.id.isNotEmpty)
          .toList(),
      summaryText: _dstr(summary['text']),
      suggestions: suggestions,
      stats: DailyStats(
        todosPending: _dint(statsMap['todosPending'], 0),
        todosDoneToday: _dint(statsMap['todosDoneToday'], 0),
        meetingsToday: _dint(statsMap['meetingsToday'], 0),
        importantEvents: _dint(statsMap['importantEvents'], 0),
        unreadConversations: _dint(statsMap['unreadConversations'], 0),
      ),
    );
  }

  /// 本地勾选待办后移除该条并同步统计（无需立刻重新调用 AI）。
  DailyBrief withoutTodo(String todoId) {
    return DailyBrief(
      date: date,
      timezone: timezone,
      generatedAt: generatedAt,
      aiStatus: aiStatus,
      headline: headline,
      focus: focus.where((item) => !(item.type == 'todo' && item.id == todoId)).toList(),
      todos: todos.where((item) => item.id != todoId).toList(),
      importantEvents: importantEvents,
      meetings: meetings,
      summaryText: summaryText,
      suggestions: suggestions,
      stats: DailyStats(
        todosPending: stats.todosPending > 0 ? stats.todosPending - 1 : 0,
        todosDoneToday: stats.todosDoneToday + 1,
        meetingsToday: stats.meetingsToday,
        importantEvents: stats.importantEvents,
        unreadConversations: stats.unreadConversations,
      ),
    );
  }
}

class DailyAskResult {
  final String sessionId;
  final String content;

  const DailyAskResult({required this.sessionId, required this.content});
}
