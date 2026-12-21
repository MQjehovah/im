import 'dart:async';

import 'package:flutter/material.dart';

import '../../app.dart';
import '../../core/models.dart';
import '../../core/ws_client.dart';
import '../../state/app_state.dart';
import '../../widgets/user_avatar.dart';
import 'chat_page.dart';

class ConversationsPage extends StatelessWidget {
  const ConversationsPage({super.key});

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context);
    final list = state.conversations;
    return Scaffold(
      appBar: AppBar(
        title: const Text('消息', style: TextStyle(fontWeight: FontWeight.w700)),
        actions: [
          Padding(
            padding: const EdgeInsets.only(right: 4),
            child: _ConnectionChip(state: state.wsState),
          ),
          IconButton(
            tooltip: '发起会议',
            onPressed: () => _openMeetingDialog(context, state),
            icon: const Icon(Icons.video_call_rounded),
          ),
          IconButton(
            tooltip: '刷新',
            onPressed: state.loadingConversations ? null : () => state.loadConversations(),
            icon: const Icon(Icons.refresh_rounded),
          ),
        ],
      ),
      body: RefreshIndicator(
        onRefresh: state.loadConversations,
        child: Builder(
          builder: (context) {
            if (list.isEmpty && state.loadingConversations) {
              return const Center(child: CircularProgressIndicator());
            }
            if (list.isEmpty) {
              return ListView(
                physics: const AlwaysScrollableScrollPhysics(),
                children: [
                  SizedBox(height: MediaQuery.of(context).size.height * 0.28),
                  Icon(Icons.forum_outlined, size: 64, color: Colors.grey.shade400),
                  const SizedBox(height: 12),
                  const Center(
                    child: Text('暂无会话', style: TextStyle(color: Color(0xFF6B7280), fontSize: 15)),
                  ),
                  if (state.conversationsError != null) ...[
                    const SizedBox(height: 10),
                    Center(
                      child: Padding(
                        padding: const EdgeInsets.symmetric(horizontal: 32),
                        child: Text(
                          state.conversationsError!,
                          textAlign: TextAlign.center,
                          style: const TextStyle(color: Color(0xFFB91C1C), fontSize: 12),
                        ),
                      ),
                    ),
                  ],
                ],
              );
            }
            return ListView.separated(
              physics: const AlwaysScrollableScrollPhysics(),
              itemCount: list.length,
              separatorBuilder: (_, _) => const Divider(height: 1, indent: 74),
              itemBuilder: (context, index) => _ConversationTile(conversation: list[index]),
            );
          },
        ),
      ),
    );
  }
}

/// 发起会议弹窗：填主题 + 可选通知哪个群聊；确认后关闭弹窗再创建（通话页由全局监听压栈）
void _openMeetingDialog(BuildContext context, AppState state) {
  final titleController = TextEditingController();
  String? targetGroupId;
  final groups = state.conversations.where((item) => item.isGroup).toList();
  showDialog<void>(
    context: context,
    builder: (dialogContext) {
      return StatefulBuilder(
        builder: (context, setLocalState) {
          return AlertDialog(
            title: const Text('发起会议'),
            content: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Text(
                  '最多 100 人，进入后默认静音、不开摄像头',
                  style: TextStyle(fontSize: 12, color: Color(0xFF6B7280)),
                ),
                const SizedBox(height: 12),
                TextField(
                  controller: titleController,
                  maxLength: 100,
                  decoration: const InputDecoration(
                    hintText: '会议主题（可选）',
                    counterText: '',
                  ),
                ),
                const SizedBox(height: 8),
                DropdownButtonFormField<String?>(
                  initialValue: targetGroupId,
                  isExpanded: true,
                  decoration: const InputDecoration(labelText: '通知群聊'),
                  items: [
                    const DropdownMenuItem<String?>(
                      value: null,
                      child: Text('不通知群聊（仅生成会议链接）'),
                    ),
                    for (final group in groups)
                      DropdownMenuItem<String?>(
                        value: group.id,
                        child: Text(group.displayName, overflow: TextOverflow.ellipsis),
                      ),
                  ],
                  onChanged: (value) => setLocalState(() => targetGroupId = value),
                ),
              ],
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.of(dialogContext).pop(),
                child: const Text('取消'),
              ),
              FilledButton(
                onPressed: () {
                  final title = titleController.text.trim();
                  final target = targetGroupId;
                  Navigator.of(dialogContext).pop();
                  unawaited(
                    state.call.createMeeting(
                      title: title.isEmpty ? null : title,
                      conversationId: target,
                    ),
                  );
                },
                child: const Text('创建并进入会议'),
              ),
            ],
          );
        },
      );
    },
  );
}

class _ConnectionChip extends StatelessWidget {
  final WsConnectionState state;

  const _ConnectionChip({required this.state});

  @override
  Widget build(BuildContext context) {
    final (label, color) = switch (state) {
      WsConnectionState.connected => ('在线', const Color(0xFF16A34A)),
      WsConnectionState.connecting => ('连接中', const Color(0xFFD97706)),
      WsConnectionState.offline => ('重连中', const Color(0xFFDC2626)),
      WsConnectionState.idle => ('离线', const Color(0xFF9CA3AF)),
    };
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        Container(
          width: 7,
          height: 7,
          decoration: BoxDecoration(color: color, shape: BoxShape.circle),
        ),
        const SizedBox(width: 4),
        Text(label, style: TextStyle(fontSize: 11, color: color)),
      ],
    );
  }
}

class _ConversationTile extends StatelessWidget {
  final Conversation conversation;

  const _ConversationTile({required this.conversation});

  @override
  Widget build(BuildContext context) {
    final showUnread = conversation.unread > 0;
    return ListTile(
      contentPadding: const EdgeInsets.symmetric(horizontal: 14, vertical: 6),
      leading: Stack(
        clipBehavior: Clip.none,
        children: [
          UserAvatar(
            name: conversation.displayName,
            seed: conversation.peer?.id ?? conversation.id,
            size: 46,
          ),
          if (conversation.hasMention)
            Positioned(
              right: -2,
              top: -2,
              child: Container(
                width: 10,
                height: 10,
                decoration: const BoxDecoration(color: Color(0xFFEF4444), shape: BoxShape.circle),
              ),
            ),
        ],
      ),
      title: Row(
        children: [
          if (conversation.pinned)
            const Padding(
              padding: EdgeInsets.only(right: 4),
              child: Icon(Icons.push_pin_rounded, size: 13, color: Color(0xFF6B7280)),
            ),
          Expanded(
            child: Text(
              conversation.displayName,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: const TextStyle(fontWeight: FontWeight.w600, fontSize: 15),
            ),
          ),
          const SizedBox(width: 8),
          Text(
            formatConversationTime(conversation.lastActivity),
            style: const TextStyle(fontSize: 11, color: Color(0xFF9CA3AF)),
          ),
        ],
      ),
      subtitle: Padding(
        padding: const EdgeInsets.only(top: 3),
        child: Row(
          children: [
            if (conversation.muted)
              const Padding(
                padding: EdgeInsets.only(right: 4),
                child: Icon(Icons.notifications_off_outlined, size: 13, color: Color(0xFF9CA3AF)),
              ),
            Expanded(
              child: Text(
                conversation.subtitle,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(fontSize: 13, color: Color(0xFF6B7280)),
              ),
            ),
            const SizedBox(width: 8),
            if (showUnread)
              Container(
                constraints: const BoxConstraints(minWidth: 20),
                padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                decoration: BoxDecoration(
                  color: conversation.muted ? const Color(0xFF9CA3AF) : const Color(0xFFEF4444),
                  borderRadius: BorderRadius.circular(10),
                ),
                alignment: Alignment.center,
                child: Text(
                  conversation.unread > 99 ? '99+' : '${conversation.unread}',
                  style: const TextStyle(color: Colors.white, fontSize: 11, fontWeight: FontWeight.w700),
                ),
              ),
          ],
        ),
      ),
      onTap: () {
        Navigator.of(context).push(
          MaterialPageRoute<void>(
            builder: (_) => ChatPage(conversationId: conversation.id),
          ),
        );
      },
    );
  }
}
