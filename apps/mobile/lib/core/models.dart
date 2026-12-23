import 'package:intl/intl.dart';

String _str(dynamic v, [String fallback = '']) => v is String ? v : fallback;
int _int(dynamic v, [int fallback = 0]) =>
    v is int ? v : (v is num ? v.toInt() : fallback);
bool _bool(dynamic v, [bool fallback = false]) => v is bool ? v : fallback;

DateTime? parseTime(dynamic v) {
  if (v is! String || v.isEmpty) return null;
  return DateTime.tryParse(v)?.toLocal();
}

class Me {
  final String id;
  final String ssoSub;
  final String name;
  final String dept;
  final String status;
  final bool isAdmin;

  const Me({
    required this.id,
    required this.ssoSub,
    required this.name,
    required this.dept,
    required this.status,
    required this.isAdmin,
  });

  factory Me.fromJson(Map<String, dynamic> json) => Me(
    id: _str(json['id']),
    ssoSub: _str(json['ssoSub']),
    name: _str(json['name']),
    dept: _str(json['dept']),
    status: _str(json['status']),
    isAdmin: _bool(json['isAdmin']),
  );
}

class Contact {
  final String id;
  final String ssoSub;
  final String name;
  final String dept;
  final String type;
  final bool isAdmin;

  const Contact({
    required this.id,
    required this.ssoSub,
    required this.name,
    required this.dept,
    required this.type,
    required this.isAdmin,
  });

  factory Contact.fromJson(Map<String, dynamic> json) => Contact(
    id: _str(json['id']),
    ssoSub: _str(json['ssoSub']),
    name: _str(json['name']),
    dept: _str(json['dept']),
    type: _str(json['type'], 'human'),
    isAdmin: _bool(json['isAdmin']),
  );
}

class Attachment {
  final String id;
  final String kind;
  final String name;
  final int size;
  final String mime;
  final int? width;
  final int? height;
  final int? duration;

  const Attachment({
    required this.id,
    required this.kind,
    required this.name,
    required this.size,
    required this.mime,
    this.width,
    this.height,
    this.duration,
  });

  factory Attachment.fromJson(Map<String, dynamic> json) => Attachment(
    id: _str(json['id']),
    kind: _str(json['kind'], 'file'),
    name: _str(json['name']),
    size: _int(json['size']),
    mime: _str(json['mime']),
    width: json['width'] is num ? (json['width'] as num).toInt() : null,
    height: json['height'] is num ? (json['height'] as num).toInt() : null,
    duration: json['duration'] is num
        ? (json['duration'] as num).toInt()
        : null,
  );
}

class MessageReaction {
  final String emoji;
  final List<String> userIds;

  const MessageReaction({required this.emoji, required this.userIds});

  factory MessageReaction.fromJson(Map<String, dynamic> json) =>
      MessageReaction(
        emoji: _str(json['emoji']),
        userIds: json['userIds'] is List
            ? (json['userIds'] as List).whereType<String>().toList()
            : const [],
      );
}

class Message {
  final String id;
  final String conversationId;
  final int seq;
  final String senderId;
  final String senderName;
  final String type;
  final String text;
  final Map<String, dynamic>? card;
  final Attachment? attachment;
  final DateTime? createdAt;
  final bool revoked;
  final DateTime? editedAt;
  final List<MessageReaction> reactions;

  const Message({
    required this.id,
    required this.conversationId,
    required this.seq,
    required this.senderId,
    required this.senderName,
    required this.type,
    required this.text,
    this.card,
    this.attachment,
    this.createdAt,
    this.revoked = false,
    this.editedAt,
    this.reactions = const [],
  });

  bool get isSystem => type == 'system';

  bool get edited => editedAt != null && !revoked;

  Message copyWith({
    String? text,
    bool? revoked,
    DateTime? editedAt,
    List<MessageReaction>? reactions,
    Attachment? attachment,
    bool clearAttachment = false,
  }) {
    return Message(
      id: id,
      conversationId: conversationId,
      seq: seq,
      senderId: senderId,
      senderName: senderName,
      type: type,
      text: text ?? this.text,
      card: card,
      attachment: clearAttachment ? null : (attachment ?? this.attachment),
      createdAt: createdAt,
      revoked: revoked ?? this.revoked,
      editedAt: editedAt ?? this.editedAt,
      reactions: reactions ?? this.reactions,
    );
  }

  String get preview {
    if (revoked) return '[已撤回]';
    if (isSystem) return text;
    switch (type) {
      case 'image':
        return '[图片]';
      case 'voice':
        return '[语音]';
      case 'file':
        return '[文件]';
      case 'card':
        return card?['title'] is String ? '[卡片] ${card!['title']}' : '[卡片]';
    }
    final trimmed = text.trim();
    return trimmed.isEmpty ? '[空消息]' : trimmed;
  }

  factory Message.fromJson(Map<String, dynamic> json) {
    final content = json['content'] is Map
        ? Map<String, dynamic>.from(json['content'] as Map)
        : <String, dynamic>{};
    final sender = json['sender'] is Map
        ? Map<String, dynamic>.from(json['sender'] as Map)
        : <String, dynamic>{};
    final attachmentRaw = json['attachment'];
    return Message(
      id: _str(json['id']),
      conversationId: _str(json['conversationId']),
      seq: _int(json['seq']),
      senderId: _str(json['senderId']),
      senderName: _str(sender['name']),
      type: _str(json['type'], 'text'),
      text: _str(content['text']),
      card: content['card'] is Map
          ? Map<String, dynamic>.from(content['card'] as Map)
          : null,
      attachment: attachmentRaw is Map
          ? Attachment.fromJson(Map<String, dynamic>.from(attachmentRaw))
          : null,
      createdAt: parseTime(json['createdAt']),
      revoked: json['revokedAt'] != null,
      editedAt: parseTime(json['editedAt']),
      reactions: json['reactions'] is List
          ? (json['reactions'] as List)
                .whereType<Map>()
                .map(
                  (e) => MessageReaction.fromJson(Map<String, dynamic>.from(e)),
                )
                .where((r) => r.emoji.isNotEmpty && r.userIds.isNotEmpty)
                .toList()
          : const [],
    );
  }
}

class ConversationPeer {
  final String id;
  final String name;
  final String dept;

  const ConversationPeer({
    required this.id,
    required this.name,
    required this.dept,
  });

  factory ConversationPeer.fromJson(Map<String, dynamic> json) =>
      ConversationPeer(
        id: _str(json['id']),
        name: _str(json['name']),
        dept: _str(json['dept']),
      );
}

class LastMessageSummary {
  final int seq;
  final String text;
  final String senderId;
  final String type;
  final DateTime? createdAt;

  const LastMessageSummary({
    required this.seq,
    required this.text,
    required this.senderId,
    required this.type,
    required this.createdAt,
  });

  factory LastMessageSummary.fromJson(Map<String, dynamic> json) =>
      LastMessageSummary(
        seq: _int(json['seq']),
        text: _str(json['text']),
        senderId: _str(json['senderId']),
        type: _str(json['type'], 'text'),
        createdAt: parseTime(json['createdAt']),
      );
}

class Conversation {
  final String id;
  final String type;
  final String name;
  int lastSeq;
  int lastReadSeq;
  int unread;
  bool hasMention;
  bool pinned;
  bool muted;
  bool marked;
  DateTime? lastActivity;
  final ConversationPeer? peer;
  LastMessageSummary? lastMessage;
  String? announcement;
  int? peerLastReadSeq;

  Conversation({
    required this.id,
    required this.type,
    required this.name,
    required this.lastSeq,
    required this.lastReadSeq,
    required this.unread,
    required this.hasMention,
    required this.pinned,
    required this.muted,
    this.marked = false,
    required this.lastActivity,
    this.peer,
    this.lastMessage,
    this.announcement,
    this.peerLastReadSeq,
  });

  bool get isGroup => type == 'group';

  String get displayName {
    if (isGroup) {
      final trimmed = name.trim();
      return trimmed.isEmpty ? '群聊' : trimmed;
    }
    final peerName = peer?.name.trim() ?? '';
    if (peerName.isNotEmpty) return peerName;
    final n = name.trim();
    return n.isEmpty ? '私聊' : n;
  }

  String get subtitle => lastMessage?.text ?? '暂无消息';

  factory Conversation.fromJson(Map<String, dynamic> json) {
    final peerRaw = json['peer'];
    final lastRaw = json['lastMessage'];
    return Conversation(
      id: _str(json['id']),
      type: _str(json['type'], 'direct'),
      name: _str(json['name']),
      lastSeq: _int(json['lastSeq']),
      lastReadSeq: _int(json['lastReadSeq']),
      unread: _int(json['unread']),
      hasMention: _bool(json['hasMention']),
      pinned: _bool(json['pinned']),
      muted: _bool(json['muted']),
      marked: _bool(json['marked']) || json['markedAt'] != null,
      lastActivity: parseTime(json['lastActivity']),
      peer: peerRaw is Map
          ? ConversationPeer.fromJson(Map<String, dynamic>.from(peerRaw))
          : null,
      lastMessage: lastRaw is Map
          ? LastMessageSummary.fromJson(Map<String, dynamic>.from(lastRaw))
          : null,
      announcement: json['announcement'] is String
          ? json['announcement'] as String
          : null,
      peerLastReadSeq: json['peerLastReadSeq'] is num
          ? (json['peerLastReadSeq'] as num).toInt()
          : null,
    );
  }
}

class DepartmentSummary {
  final String dept;
  final int count;

  const DepartmentSummary({required this.dept, required this.count});

  factory DepartmentSummary.fromJson(Map<String, dynamic> json) =>
      DepartmentSummary(
        dept: _str(json['dept'], '未分配部门'),
        count: _int(json['count']),
      );
}

String formatMessageTime(DateTime? time) {
  if (time == null) return '';
  final now = DateTime.now();
  final sameDay =
      now.year == time.year && now.month == time.month && now.day == time.day;
  if (sameDay) return DateFormat('HH:mm').format(time);
  if (now.year == time.year) return DateFormat('MM-dd HH:mm').format(time);
  return DateFormat('yyyy-MM-dd HH:mm').format(time);
}

String formatConversationTime(DateTime? time) {
  if (time == null) return '';
  final now = DateTime.now();
  final diff = now.difference(time);
  if (diff.inMinutes < 1) return '刚刚';
  if (diff.inHours < 1) return '${diff.inMinutes} 分钟前';
  final sameDay =
      now.year == time.year && now.month == time.month && now.day == time.day;
  if (sameDay) return DateFormat('HH:mm').format(time);
  if (now.year == time.year) return DateFormat('MM-dd').format(time);
  return DateFormat('yyyy-MM-dd').format(time);
}

String formatFileSize(int bytes) {
  if (bytes < 1024) return '$bytes B';
  if (bytes < 1024 * 1024) return '${(bytes / 1024).toStringAsFixed(1)} KB';
  if (bytes < 1024 * 1024 * 1024) {
    return '${(bytes / 1024 / 1024).toStringAsFixed(1)} MB';
  }
  return '${(bytes / 1024 / 1024 / 1024).toStringAsFixed(2)} GB';
}

/// 通话/会议记录，与服务端 `PublicCall` 对应
class CallInfo {
  final String id;
  final String kind; // direct | meeting
  final String mode; // voice | video
  final String
  status; // ringing | active | ended | cancelled | rejected | missed
  final String? conversationId;
  final String creatorId;
  final String creatorName;
  final String? calleeId;
  final String? calleeName;
  final String title;
  final String roomName;
  final int maxParticipants;
  final DateTime? createdAt;
  final DateTime? acceptedAt;
  final DateTime? endedAt;

  const CallInfo({
    required this.id,
    required this.kind,
    required this.mode,
    required this.status,
    required this.conversationId,
    required this.creatorId,
    required this.creatorName,
    required this.calleeId,
    required this.calleeName,
    required this.title,
    required this.roomName,
    required this.maxParticipants,
    required this.createdAt,
    required this.acceptedAt,
    required this.endedAt,
  });

  bool get isMeeting => kind == 'meeting';
  bool get isDirect => kind == 'direct';
  bool get isVideo => mode == 'video';

  factory CallInfo.fromJson(Map<String, dynamic> json) {
    final id = _str(json['id']);
    if (id.isEmpty) throw const FormatException('通话记录缺少 id');
    final kindRaw = _str(json['kind'], 'direct');
    final modeRaw = _str(json['mode'], 'video');
    return CallInfo(
      id: id,
      kind: kindRaw == 'meeting' ? 'meeting' : 'direct',
      mode: modeRaw == 'voice' ? 'voice' : 'video',
      status: _str(json['status'], 'ringing'),
      conversationId: json['conversationId'] is String
          ? json['conversationId'] as String
          : null,
      creatorId: _str(json['creatorId']),
      creatorName: _str(json['creatorName']),
      calleeId: json['calleeId'] is String ? json['calleeId'] as String : null,
      calleeName: json['calleeName'] is String
          ? json['calleeName'] as String
          : null,
      title: _str(json['title']),
      roomName: _str(json['roomName']),
      maxParticipants: _int(json['maxParticipants'], 100),
      createdAt: parseTime(json['createdAt']),
      acceptedAt: parseTime(json['acceptedAt']),
      endedAt: parseTime(json['endedAt']),
    );
  }
}

/// 服务端签发的进房凭证（提供方无关：provider + url + token）
class RtcInfo {
  final String provider;
  final String url;
  final String token;

  const RtcInfo({
    required this.provider,
    required this.url,
    required this.token,
  });

  factory RtcInfo.fromJson(Map<String, dynamic> json) {
    final url = _str(json['url']);
    final token = _str(json['token']);
    if (url.isEmpty || token.isEmpty) {
      throw const FormatException('进房凭证不完整');
    }
    return RtcInfo(
      provider: _str(json['provider'], 'livekit'),
      url: url,
      token: token,
    );
  }
}

class CallJoinResult {
  final CallInfo call;
  final RtcInfo rtc;

  const CallJoinResult({required this.call, required this.rtc});
}

class MeetingCreateResult {
  final CallInfo call;
  final String joinUrl;

  const MeetingCreateResult({required this.call, required this.joinUrl});
}

class PresenceEntry {
  final bool online;
  final String status; // online | busy | away | dnd | offline
  final String? customStatus;
  final String? customEmoji;

  const PresenceEntry({
    required this.online,
    required this.status,
    this.customStatus,
    this.customEmoji,
  });

  static const offline = PresenceEntry(online: false, status: 'offline');

  bool get isOnline => online && status != 'offline';

  String get label => switch (status) {
    'online' => '在线',
    'busy' => '忙碌',
    'away' => '离开',
    'dnd' => '勿扰',
    _ => '离线',
  };

  String get summary {
    final text = (customStatus ?? '').trim();
    final emoji = (customEmoji ?? '').trim();
    if (text.isNotEmpty) return emoji.isEmpty ? text : '$emoji $text';
    if (emoji.isNotEmpty) return emoji;
    return label;
  }

  factory PresenceEntry.fromJson(Map<String, dynamic> json) => PresenceEntry(
    online: _bool(json['online']),
    status: _str(json['status'], 'offline'),
    customStatus: json['customStatus'] is String
        ? json['customStatus'] as String
        : null,
    customEmoji: json['customEmoji'] is String
        ? json['customEmoji'] as String
        : null,
  );
}

class NotificationSettings {
  final bool desktopEnabled;
  final bool soundEnabled;
  final bool mentionOnly;
  final bool previewEnabled;
  final bool dndEnabled;
  final String dndStart;
  final String dndEnd;
  final bool dndAllowMentions;

  const NotificationSettings({
    this.desktopEnabled = true,
    this.soundEnabled = true,
    this.mentionOnly = false,
    this.previewEnabled = true,
    this.dndEnabled = false,
    this.dndStart = '22:00',
    this.dndEnd = '08:00',
    this.dndAllowMentions = true,
  });

  factory NotificationSettings.fromJson(Map<String, dynamic> json) =>
      NotificationSettings(
        desktopEnabled: _bool(json['desktopEnabled'], true),
        soundEnabled: _bool(json['soundEnabled'], true),
        mentionOnly: _bool(json['mentionOnly']),
        previewEnabled: _bool(json['previewEnabled'], true),
        dndEnabled: _bool(json['dndEnabled']),
        dndStart: _str(json['dndStart'], '22:00'),
        dndEnd: _str(json['dndEnd'], '08:00'),
        dndAllowMentions: _bool(json['dndAllowMentions'], true),
      );
}

class SearchHit {
  final String messageId;
  final String conversationId;
  final String conversationName;
  final String conversationType;
  final String senderId;
  final String senderName;
  final int seq;
  final String text;
  final DateTime? createdAt;
  final String? attachmentName;

  const SearchHit({
    required this.messageId,
    required this.conversationId,
    required this.conversationName,
    required this.conversationType,
    required this.senderId,
    required this.senderName,
    required this.seq,
    required this.text,
    required this.createdAt,
    this.attachmentName,
  });

  factory SearchHit.fromJson(Map<String, dynamic> json) => SearchHit(
    messageId: _str(json['messageId']),
    conversationId: _str(json['conversationId']),
    conversationName: _str(json['conversationName']),
    conversationType: _str(json['conversationType'], 'direct'),
    senderId: _str(json['senderId']),
    senderName: _str(json['senderName']),
    seq: _int(json['seq']),
    text: _str(json['text']),
    createdAt: parseTime(json['createdAt']),
    attachmentName: json['attachmentName'] is String
        ? json['attachmentName'] as String
        : null,
  );

  String get displayConversation =>
      conversationName.trim().isNotEmpty ? conversationName.trim() : '会话';
}

class GroupAnnouncement {
  final String id;
  final String content;
  final String status;
  final bool pinned;
  final DateTime? publishAt;
  final DateTime? publishedAt;
  final bool read;
  final String authorId;

  const GroupAnnouncement({
    required this.id,
    required this.content,
    required this.status,
    required this.pinned,
    this.publishAt,
    this.publishedAt,
    required this.read,
    required this.authorId,
  });

  factory GroupAnnouncement.fromJson(Map<String, dynamic> json) =>
      GroupAnnouncement(
        id: _str(json['id']),
        content: _str(json['content']),
        status: _str(json['status'], 'published'),
        pinned: _bool(json['pinned']),
        publishAt: parseTime(json['publishAt']),
        publishedAt: parseTime(json['publishedAt']),
        read: _bool(json['read']),
        authorId: _str(json['authorId']),
      );

  String get statusLabel => switch (status) {
    'scheduled' => '定时发布中',
    'canceled' => '已取消',
    _ => '已发布',
  };

  GroupAnnouncement markRead() => GroupAnnouncement(
    id: id,
    content: content,
    status: status,
    pinned: pinned,
    publishAt: publishAt,
    publishedAt: publishedAt,
    read: true,
    authorId: authorId,
  );
}

class GroupCurrentAnnouncement {
  final String id;
  final String content;
  final DateTime? publishedAt;
  final bool read;

  const GroupCurrentAnnouncement({
    required this.id,
    required this.content,
    this.publishedAt,
    required this.read,
  });

  factory GroupCurrentAnnouncement.fromJson(Map<String, dynamic> json) =>
      GroupCurrentAnnouncement(
        id: _str(json['id']),
        content: _str(json['content']),
        publishedAt: parseTime(json['publishedAt']),
        read: _bool(json['read']),
      );
}

class GroupTodo {
  final String id;
  final String creatorId;
  final String text;
  final String? assigneeId;
  final bool done;
  final String? doneBy;
  final DateTime? createdAt;

  const GroupTodo({
    required this.id,
    required this.creatorId,
    required this.text,
    this.assigneeId,
    required this.done,
    this.doneBy,
    this.createdAt,
  });

  factory GroupTodo.fromJson(Map<String, dynamic> json) => GroupTodo(
    id: _str(json['id']),
    creatorId: _str(json['creatorId']),
    text: _str(json['text']),
    assigneeId: json['assigneeId'] is String
        ? json['assigneeId'] as String
        : null,
    done: _bool(json['done']),
    doneBy: json['doneBy'] is String ? json['doneBy'] as String : null,
    createdAt: parseTime(json['createdAt']),
  );
}

class GroupFileItem {
  final String attachmentId;
  final String name;
  final int size;
  final String mime;
  final String kind;
  final String uploaderName;
  final DateTime? createdAt;

  const GroupFileItem({
    required this.attachmentId,
    required this.name,
    required this.size,
    required this.mime,
    required this.kind,
    required this.uploaderName,
    this.createdAt,
  });

  factory GroupFileItem.fromJson(Map<String, dynamic> json) => GroupFileItem(
    attachmentId: _str(json['attachmentId']),
    name: _str(json['name']),
    size: _int(json['size']),
    mime: _str(json['mime']),
    kind: _str(json['kind'], 'file'),
    uploaderName: _str(json['uploaderName']),
    createdAt: parseTime(json['createdAt']),
  );
}

class CallHistoryItem {
  final String id;
  final String kind;
  final String mode;
  final String status;
  final String title;
  final String? conversationId;
  final String? direction; // outgoing | incoming
  final ConversationPeer? peer;
  final String creatorId;
  final String creatorName;
  final String? calleeId;
  final String? calleeName;
  final DateTime? createdAt;
  final int durationSeconds;
  final bool missed;
  final bool unseenMissed;

  const CallHistoryItem({
    required this.id,
    required this.kind,
    required this.mode,
    required this.status,
    required this.title,
    this.conversationId,
    this.direction,
    this.peer,
    required this.creatorId,
    required this.creatorName,
    this.calleeId,
    this.calleeName,
    this.createdAt,
    required this.durationSeconds,
    required this.missed,
    required this.unseenMissed,
  });

  factory CallHistoryItem.fromJson(
    Map<String, dynamic> json,
  ) => CallHistoryItem(
    id: _str(json['id']),
    kind: _str(json['kind'], 'direct'),
    mode: _str(json['mode'], 'voice'),
    status: _str(json['status'], 'ended'),
    title: _str(json['title']),
    conversationId: json['conversationId'] is String
        ? json['conversationId'] as String
        : null,
    direction: json['direction'] is String ? json['direction'] as String : null,
    peer: json['peer'] is Map
        ? ConversationPeer.fromJson(
            Map<String, dynamic>.from(json['peer'] as Map),
          )
        : null,
    creatorId: _str(json['creatorId']),
    creatorName: _str(json['creatorName']),
    calleeId: json['calleeId'] is String ? json['calleeId'] as String : null,
    calleeName: json['calleeName'] is String
        ? json['calleeName'] as String
        : null,
    createdAt: parseTime(json['createdAt']),
    durationSeconds: _int(json['durationSeconds']),
    missed: _bool(json['missed']),
    unseenMissed: _bool(json['unseenMissed']),
  );

  bool get isMeeting => kind == 'meeting';

  String get peerName {
    if (isMeeting) return title.trim().isEmpty ? '会议' : title.trim();
    final name = (peer?.name ?? '').trim();
    if (name.isNotEmpty) return name;
    if (creatorId.isNotEmpty && direction == 'outgoing') {
      return (calleeName ?? '').trim().isEmpty ? '对方' : calleeName!.trim();
    }
    return creatorName.trim().isEmpty ? '对方' : creatorName.trim();
  }

  String get statusLabel {
    if (isMeeting) return '会议 · ${formatDuration(durationSeconds)}';
    final dirText = direction == 'outgoing' ? '呼出' : '呼入';
    if (missed) return '$dirText · 未接';
    if (status == 'rejected') return '$dirText · 已拒接';
    if (status == 'cancelled') return '$dirText · 已取消';
    if (status == 'ended' && durationSeconds > 0) {
      return '$dirText · ${formatDuration(durationSeconds)}';
    }
    return dirText;
  }
}

class ZeroEmployeeStatus {
  final String name;
  final String description;
  final String status;
  final String model;
  final int toolCount;
  final int subagentCount;

  const ZeroEmployeeStatus({
    required this.name,
    required this.description,
    required this.status,
    required this.model,
    required this.toolCount,
    required this.subagentCount,
  });

  factory ZeroEmployeeStatus.fromJson(Map<String, dynamic> json) =>
      ZeroEmployeeStatus(
        name: _str(json['name'], '零号员工'),
        description: _str(json['description']),
        status: _str(json['status'], 'idle'),
        model: _str(json['model']),
        toolCount: json['tools'] is List ? (json['tools'] as List).length : 0,
        subagentCount: json['subagents'] is List
            ? (json['subagents'] as List).length
            : 0,
      );
}

class ZeroEmployeeSession {
  final String id;
  final String title;
  final String channel;
  final int messages;
  final DateTime? lastAccessed;

  const ZeroEmployeeSession({
    required this.id,
    required this.title,
    required this.channel,
    required this.messages,
    this.lastAccessed,
  });

  factory ZeroEmployeeSession.fromJson(Map<String, dynamic> json) {
    final id = _str(json['id']);
    final rawTitle = _str(json['title']).trim();
    return ZeroEmployeeSession(
      id: id,
      title: rawTitle.isEmpty ? '新对话' : rawTitle,
      channel: _str(json['channel'], 'web'),
      messages: _int(json['messages']),
      lastAccessed: parseTime(json['last_accessed']),
    );
  }
}

class CalendarEvent {
  final String id;
  final String title;
  final String description;
  final String location;
  final DateTime startAt;
  final DateTime endAt;
  final bool allDay;
  final int? remindMinutes;
  final DateTime? createdAt;
  final DateTime? updatedAt;

  const CalendarEvent({
    required this.id,
    required this.title,
    required this.description,
    required this.location,
    required this.startAt,
    required this.endAt,
    required this.allDay,
    this.remindMinutes,
    this.createdAt,
    this.updatedAt,
  });

  factory CalendarEvent.fromJson(Map<String, dynamic> json) {
    final start = parseTime(json['startAt']) ?? DateTime.now();
    final end = parseTime(json['endAt']) ?? start.add(const Duration(hours: 1));
    return CalendarEvent(
      id: _str(json['id']),
      title: _str(json['title']),
      description: _str(json['description']),
      location: _str(json['location']),
      startAt: start,
      endAt: end,
      allDay: _bool(json['allDay']),
      remindMinutes: json['remindMinutes'] is num
          ? (json['remindMinutes'] as num).toInt()
          : null,
      createdAt: parseTime(json['createdAt']),
      updatedAt: parseTime(json['updatedAt']),
    );
  }

  bool isSameDay(DateTime day) =>
      startAt.year == day.year &&
      startAt.month == day.month &&
      startAt.day == day.day;

  bool get isOngoing =>
      !endAt.isBefore(DateTime.now()) && !startAt.isAfter(DateTime.now());
}

class DriveItem {
  final String id;
  final String? parentId;
  final String kind; // folder | file
  final String name;
  final int size;
  final String mime;
  final bool hasContent;
  final DateTime? deletedAt;
  final DateTime? createdAt;
  final DateTime? updatedAt;

  const DriveItem({
    required this.id,
    this.parentId,
    required this.kind,
    required this.name,
    required this.size,
    required this.mime,
    required this.hasContent,
    this.deletedAt,
    this.createdAt,
    this.updatedAt,
  });

  factory DriveItem.fromJson(Map<String, dynamic> json) => DriveItem(
    id: _str(json['id']),
    parentId: json['parentId'] is String ? json['parentId'] as String : null,
    kind: _str(json['kind'], 'file'),
    name: _str(json['name']),
    size: _int(json['size']),
    mime: _str(json['mime']),
    hasContent: _bool(json['hasContent']),
    deletedAt: parseTime(json['deletedAt']),
    createdAt: parseTime(json['createdAt']),
    updatedAt: parseTime(json['updatedAt']),
  );

  bool get isFolder => kind == 'folder';
}

class DriveBreadcrumb {
  final String id;
  final String name;

  const DriveBreadcrumb({required this.id, required this.name});
}

class DriveListing {
  final DriveItem? parent;
  final List<DriveBreadcrumb> breadcrumbs;
  final List<DriveItem> items;
  final int usedBytes;
  final int totalItems;
  final int trashCount;

  const DriveListing({
    this.parent,
    required this.breadcrumbs,
    required this.items,
    required this.usedBytes,
    required this.totalItems,
    required this.trashCount,
  });

  factory DriveListing.fromJson(Map<String, dynamic> json) {
    final crumbs = <DriveBreadcrumb>[];
    if (json['breadcrumbs'] is List) {
      for (final entry in json['breadcrumbs'] as List) {
        if (entry is Map) {
          crumbs.add(
            DriveBreadcrumb(id: _str(entry['id']), name: _str(entry['name'])),
          );
        }
      }
    }
    final items = <DriveItem>[];
    if (json['items'] is List) {
      for (final entry in json['items'] as List) {
        if (entry is Map) {
          items.add(DriveItem.fromJson(Map<String, dynamic>.from(entry)));
        }
      }
    }
    return DriveListing(
      parent: json['parent'] is Map
          ? DriveItem.fromJson(Map<String, dynamic>.from(json['parent'] as Map))
          : null,
      breadcrumbs: crumbs,
      items: items,
      usedBytes: _int(json['usedBytes']),
      totalItems: _int(json['totalItems']),
      trashCount: _int(json['trashCount']),
    );
  }
}

String formatDuration(int seconds) {
  if (seconds <= 0) return '00:00';
  final h = seconds ~/ 3600;
  final m = (seconds % 3600) ~/ 60;
  final s = seconds % 60;
  String two(int n) => n.toString().padLeft(2, '0');
  return h > 0 ? '$h:${two(m)}:${two(s)}' : '${two(m)}:${two(s)}';
}
