import 'dart:async';

import 'package:flutter/material.dart';

import '../../app.dart';
import '../../core/models.dart';
import '../../core/ws_client.dart';
import '../../state/app_state.dart';
import '../../theme/app_theme.dart';
import '../../widgets/app_empty.dart';
import '../../widgets/presence_dot.dart';
import '../../widgets/user_avatar.dart';
import '../search/search_page.dart';
import 'chat_page.dart';

class ConversationsPage extends StatefulWidget {
  /// 嵌入「消息」页时隐藏标题栏，只渲染搜索、筛选与会话列表。
  final bool embedded;

  const ConversationsPage({super.key, this.embedded = false});

  @override
  State<ConversationsPage> createState() => _ConversationsPageState();
}

class _ConversationsPageState extends State<ConversationsPage> {
  String _filter = 'all';

  List<Conversation> _filtered(List<Conversation> source) {
    return switch (_filter) {
      'unread' => source.where((c) => c.unread > 0 || c.marked).toList(),
      'mention' => source.where((c) => c.hasMention).toList(),
      _ => source,
    };
  }

  Future<void> _openSearch() async {
    await Navigator.of(
      context,
    ).push(MaterialPageRoute<void>(builder: (_) => const SearchPage()));
  }

  Future<void> _openMeetingDialog(AppState state) async {
    final titleController = TextEditingController();
    String? targetGroupId;
    final groups = state.conversations.where((item) => item.isGroup).toList();
    await showDialog<void>(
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
                    style: TextStyle(
                      fontSize: 12,
                      color: AppColors.textTertiary,
                    ),
                  ),
                  const SizedBox(height: 14),
                  TextField(
                    controller: titleController,
                    maxLength: 100,
                    decoration: const InputDecoration(
                      hintText: '会议主题（可选）',
                      counterText: '',
                      prefixIcon: Icon(Icons.edit_outlined, size: 18),
                    ),
                  ),
                  const SizedBox(height: 10),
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
                          child: Text(
                            group.displayName,
                            overflow: TextOverflow.ellipsis,
                          ),
                        ),
                    ],
                    onChanged: (value) =>
                        setLocalState(() => targetGroupId = value),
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
                  child: const Text('创建并进入'),
                ),
              ],
            );
          },
        );
      },
    );
    titleController.dispose();
  }

  Future<void> _showConversationActions(
    AppState state,
    Conversation conv,
  ) async {
    await showModalBottomSheet<void>(
      context: context,
      builder: (sheetContext) => SafeArea(
        top: false,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(18, 0, 18, 8),
              child: Row(
                children: [
                  UserAvatar(
                    name: conv.displayName,
                    seed: conv.peer?.id ?? conv.id,
                    size: 36,
                  ),
                  const SizedBox(width: 10),
                  Expanded(
                    child: Text(
                      conv.displayName,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        fontSize: 15,
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                  ),
                ],
              ),
            ),
            const Divider(height: 1),
            _ActionTile(
              icon: conv.pinned
                  ? Icons.push_pin_rounded
                  : Icons.push_pin_outlined,
              title: conv.pinned ? '取消置顶' : '置顶会话',
              onTap: () async {
                Navigator.of(sheetContext).pop();
                await state.updateConversationPrefs(
                  conv.id,
                  pinned: !conv.pinned,
                );
              },
            ),
            _ActionTile(
              icon: conv.muted
                  ? Icons.notifications_active_outlined
                  : Icons.notifications_off_outlined,
              title: conv.muted ? '关闭免打扰' : '消息免打扰',
              onTap: () async {
                Navigator.of(sheetContext).pop();
                await _pickMute(state, conv);
              },
            ),
            _ActionTile(
              icon: conv.marked
                  ? Icons.mark_email_read_outlined
                  : Icons.mark_email_unread_outlined,
              title: conv.marked ? '取消未读标记' : '标记为未读',
              onTap: () async {
                Navigator.of(sheetContext).pop();
                await state.updateConversationPrefs(
                  conv.id,
                  markUnread: !conv.marked,
                );
              },
            ),
            _ActionTile(
              icon: Icons.delete_outline_rounded,
              title: '删除会话',
              color: AppColors.danger,
              onTap: () async {
                Navigator.of(sheetContext).pop();
                final confirmed = await showDialog<bool>(
                  context: context,
                  builder: (ctx) => AlertDialog(
                    title: const Text('删除会话'),
                    content: const Text('仅从你的会话列表移除，不影响对方和群成员；收到新消息时会话会重新出现。'),
                    actions: [
                      TextButton(
                        onPressed: () => Navigator.of(ctx).pop(false),
                        child: const Text('取消'),
                      ),
                      FilledButton(
                        style: FilledButton.styleFrom(
                          backgroundColor: AppColors.danger,
                        ),
                        onPressed: () => Navigator.of(ctx).pop(true),
                        child: const Text('删除'),
                      ),
                    ],
                  ),
                );
                if (confirmed == true) {
                  await state.deleteConversation(conv.id);
                }
              },
            ),
            const SizedBox(height: 6),
          ],
        ),
      ),
    );
  }

  Future<void> _pickMute(AppState state, Conversation conv) async {
    await showModalBottomSheet<void>(
      context: context,
      builder: (sheetContext) => SafeArea(
        top: false,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            const Padding(
              padding: EdgeInsets.fromLTRB(18, 0, 18, 8),
              child: Align(
                alignment: Alignment.centerLeft,
                child: Text(
                  '消息免打扰',
                  style: TextStyle(fontSize: 16, fontWeight: FontWeight.w700),
                ),
              ),
            ),
            const Divider(height: 1),
            for (final item in const [
              ('off', '关闭免打扰'),
              ('1h', '免打扰 1 小时'),
              ('8h', '免打扰 8 小时'),
              ('forever', '永久免打扰'),
            ])
              ListTile(
                leading: Icon(
                  item.$1 == 'off'
                      ? Icons.notifications_active_outlined
                      : Icons.notifications_off_outlined,
                  color: AppColors.textTertiary,
                ),
                title: Text(item.$2),
                trailing:
                    (!conv.muted && item.$1 == 'off') ||
                        (conv.muted && item.$1 != 'off' && item.$1 == 'forever')
                    ? const Icon(
                        Icons.check_rounded,
                        color: AppColors.accent,
                        size: 18,
                      )
                    : null,
                onTap: () async {
                  Navigator.of(sheetContext).pop();
                  await state.updateConversationPrefs(conv.id, muted: item.$1);
                },
              ),
            const SizedBox(height: 8),
          ],
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context);
    final list = _filtered(state.conversations);
    final body = Column(
      children: [
        Container(
          decoration: BoxDecoration(
            color: AppColors.surface,
            border: const Border(
              bottom: BorderSide(color: AppColors.borderWeak, width: 0.6),
            ),
          ),
          child: SafeArea(
            bottom: false,
            child: Padding(
              padding: EdgeInsets.fromLTRB(
                widget.embedded ? 14 : 16,
                widget.embedded ? 8 : 10,
                widget.embedded ? 14 : 8,
                8,
              ),
              child: Column(
                children: [
                  if (!widget.embedded) ...[
                    Row(
                      children: [
                        const Text(
                          '消息',
                          style: TextStyle(
                            fontSize: 24,
                            fontWeight: FontWeight.w800,
                            color: AppColors.text,
                            letterSpacing: 0.2,
                          ),
                        ),
                        const SizedBox(width: 10),
                        _ConnectionChip(state: state.wsState),
                        const Spacer(),
                        IconButton(
                          tooltip: '发起会议',
                          onPressed: () => _openMeetingDialog(state),
                          icon: const Icon(Icons.video_call_outlined),
                        ),
                        IconButton(
                          tooltip: '刷新',
                          onPressed: state.loadingConversations
                              ? null
                              : () => state.loadConversations(),
                          icon: const Icon(Icons.refresh_rounded),
                        ),
                      ],
                    ),
                    const SizedBox(height: 4),
                  ],
                  InkWell(
                    borderRadius: BorderRadius.circular(AppRadius.md),
                    onTap: _openSearch,
                    child: Container(
                      height: 40,
                      padding: const EdgeInsets.symmetric(horizontal: 12),
                      decoration: BoxDecoration(
                        color: AppColors.inputFill,
                        borderRadius: BorderRadius.circular(AppRadius.md),
                      ),
                      child: const Row(
                        children: [
                          Icon(
                            Icons.search_rounded,
                            size: 19,
                            color: AppColors.textTertiary,
                          ),
                          SizedBox(width: 8),
                          Text(
                            '搜索消息或附件',
                            style: TextStyle(
                              fontSize: 13.5,
                              color: AppColors.textQuaternary,
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                  const SizedBox(height: 8),
                  SizedBox(
                    height: 32,
                    child: ListView(
                      scrollDirection: Axis.horizontal,
                      padding: const EdgeInsets.only(right: 8),
                      children: [
                        _FilterPill(
                          label: '全部',
                          selected: _filter == 'all',
                          onTap: () => setState(() => _filter = 'all'),
                        ),
                        _FilterPill(
                          label: '未读',
                          selected: _filter == 'unread',
                          onTap: () => setState(() => _filter = 'unread'),
                        ),
                        _FilterPill(
                          label: '@我',
                          selected: _filter == 'mention',
                          onTap: () => setState(() => _filter = 'mention'),
                        ),
                      ],
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
        if (state.conversationsError != null && state.conversations.isNotEmpty)
          AppErrorBanner(
            message: state.conversationsError!,
            onRetry: () => state.loadConversations(),
          ),
        Expanded(
          child: RefreshIndicator(
            onRefresh: state.loadConversations,
            child: _buildBody(context, state, list),
          ),
        ),
      ],
    );
    if (widget.embedded) return body;
    return Scaffold(body: body);
  }

  Widget _buildBody(
    BuildContext context,
    AppState state,
    List<Conversation> list,
  ) {
    if (list.isEmpty && state.loadingConversations) {
      return const AppSkeletonList(rows: 7);
    }
    if (list.isEmpty) {
      final hasAny = state.conversations.isNotEmpty;
      return ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        children: [
          SizedBox(height: MediaQuery.of(context).size.height * 0.16),
          if (hasAny)
            AppEmpty(
              icon: Icons.filter_alt_off_outlined,
              title: _filter == 'mention' ? '暂无 @ 我的消息' : '没有未读会话',
              subtitle: '切换筛选条件查看其他会话',
              action: TextButton(
                onPressed: () => setState(() => _filter = 'all'),
                child: const Text('查看全部'),
              ),
            )
          else
            AppEmpty(
              icon: state.conversationsError != null
                  ? Icons.cloud_off_rounded
                  : Icons.forum_outlined,
              title: state.conversationsError != null ? '会话列表加载失败' : '还没有会话',
              subtitle: state.conversationsError ?? '去通讯录找同事聊聊，或发起一场会议',
              action: OutlinedButton.icon(
                onPressed: () => state.loadConversations(),
                icon: const Icon(Icons.refresh_rounded, size: 17),
                label: const Text('重新加载'),
              ),
            ),
        ],
      );
    }
    return ListView.separated(
      physics: const AlwaysScrollableScrollPhysics(),
      padding: const EdgeInsets.symmetric(vertical: 6),
      itemCount: list.length,
      separatorBuilder: (_, _) => const Divider(height: 1, indent: 78),
      itemBuilder: (context, index) {
        final conv = list[index];
        return _ConversationTile(
          conversation: conv,
          presence: conv.peer == null ? null : state.presenceOf(conv.peer!.id),
          onLongPress: () => _showConversationActions(state, conv),
        );
      },
    );
  }
}

class _ConnectionChip extends StatelessWidget {
  final WsConnectionState state;

  const _ConnectionChip({required this.state});

  @override
  Widget build(BuildContext context) {
    final (label, color) = switch (state) {
      WsConnectionState.connected => ('在线', AppColors.online),
      WsConnectionState.connecting => ('连接中', AppColors.warning),
      WsConnectionState.offline => ('重连中', AppColors.danger),
      WsConnectionState.idle => ('离线', AppColors.textQuaternary),
    };
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.09),
        borderRadius: BorderRadius.circular(20),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Container(
            width: 6,
            height: 6,
            decoration: BoxDecoration(color: color, shape: BoxShape.circle),
          ),
          const SizedBox(width: 4),
          Text(
            label,
            style: TextStyle(
              fontSize: 10.5,
              color: color,
              fontWeight: FontWeight.w600,
            ),
          ),
        ],
      ),
    );
  }
}

class _FilterPill extends StatelessWidget {
  final String label;
  final bool selected;
  final VoidCallback onTap;

  const _FilterPill({
    required this.label,
    required this.selected,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.only(right: 8),
      child: InkWell(
        borderRadius: BorderRadius.circular(20),
        onTap: onTap,
        child: AnimatedContainer(
          duration: const Duration(milliseconds: 160),
          padding: const EdgeInsets.symmetric(horizontal: 13, vertical: 5),
          decoration: BoxDecoration(
            color: selected ? AppColors.accentSoft : AppColors.surfaceSubtle,
            borderRadius: BorderRadius.circular(20),
            border: Border.all(
              color: selected ? AppColors.accentBorder : AppColors.borderWeak,
            ),
          ),
          child: Text(
            label,
            style: TextStyle(
              fontSize: 12.5,
              fontWeight: selected ? FontWeight.w600 : FontWeight.w500,
              color: selected ? AppColors.accent : AppColors.textSecondary,
            ),
          ),
        ),
      ),
    );
  }
}

class _ActionTile extends StatelessWidget {
  final IconData icon;
  final String title;
  final Color? color;
  final VoidCallback onTap;

  const _ActionTile({
    required this.icon,
    required this.title,
    this.color,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    return ListTile(
      dense: true,
      visualDensity: VisualDensity.compact,
      leading: Icon(icon, size: 21, color: color ?? AppColors.textSecondary),
      title: Text(
        title,
        style: TextStyle(fontSize: 14.5, color: color ?? AppColors.text),
      ),
      onTap: onTap,
    );
  }
}

class _ConversationTile extends StatelessWidget {
  final Conversation conversation;
  final PresenceEntry? presence;
  final VoidCallback onLongPress;

  const _ConversationTile({
    required this.conversation,
    required this.presence,
    required this.onLongPress,
  });

  @override
  Widget build(BuildContext context) {
    final showUnread = conversation.unread > 0 || conversation.marked;
    final avatar = UserAvatar(
      name: conversation.displayName,
      seed: conversation.peer?.id ?? conversation.id,
      size: 48,
      square: conversation.isGroup,
    );
    return Material(
      color: AppColors.surface,
      child: InkWell(
        onTap: () {
          Navigator.of(context).push(
            MaterialPageRoute<void>(
              builder: (_) => ChatPage(conversationId: conversation.id),
            ),
          );
        },
        onLongPress: onLongPress,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(14, 11, 14, 11),
          child: Row(
            children: [
              Stack(
                clipBehavior: Clip.none,
                children: [
                  presence != null
                      ? AvatarWithPresence(avatar: avatar, presence: presence!)
                      : avatar,
                  if (conversation.hasMention)
                    Positioned(
                      right: -2,
                      top: -2,
                      child: Container(
                        padding: const EdgeInsets.symmetric(
                          horizontal: 5,
                          vertical: 1,
                        ),
                        decoration: BoxDecoration(
                          color: AppColors.danger,
                          borderRadius: BorderRadius.circular(10),
                          border: Border.all(color: Colors.white, width: 1.5),
                        ),
                        child: const Text(
                          ' @ ',
                          style: TextStyle(
                            fontSize: 8,
                            fontWeight: FontWeight.w800,
                            color: Colors.white,
                            height: 1.3,
                          ),
                        ),
                      ),
                    ),
                ],
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        if (conversation.pinned)
                          const Padding(
                            padding: EdgeInsets.only(right: 3),
                            child: Icon(
                              Icons.push_pin_rounded,
                              size: 12,
                              color: AppColors.textTertiary,
                            ),
                          ),
                        if (conversation.isGroup)
                          const Padding(
                            padding: EdgeInsets.only(right: 4),
                            child: Icon(
                              Icons.group_rounded,
                              size: 14,
                              color: AppColors.textTertiary,
                            ),
                          ),
                        Expanded(
                          child: Text(
                            conversation.displayName,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(
                              fontWeight: FontWeight.w600,
                              fontSize: 15,
                              color: AppColors.text,
                            ),
                          ),
                        ),
                        const SizedBox(width: 8),
                        Text(
                          formatConversationTime(conversation.lastActivity),
                          style: const TextStyle(
                            fontSize: 11,
                            color: AppColors.textQuaternary,
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 4),
                    Row(
                      children: [
                        if (conversation.muted)
                          const Padding(
                            padding: EdgeInsets.only(right: 4),
                            child: Icon(
                              Icons.notifications_off_outlined,
                              size: 13,
                              color: AppColors.textQuaternary,
                            ),
                          ),
                        Expanded(
                          child: Text(
                            conversation.hasMention
                                ? '[有人@我] ${conversation.subtitle}'
                                : conversation.subtitle,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(
                              fontSize: 13,
                              color: conversation.hasMention
                                  ? AppColors.danger
                                  : AppColors.textTertiary,
                            ),
                          ),
                        ),
                        const SizedBox(width: 8),
                        if (conversation.unread > 0)
                          Container(
                            constraints: const BoxConstraints(minWidth: 20),
                            padding: const EdgeInsets.symmetric(
                              horizontal: 6,
                              vertical: 2,
                            ),
                            decoration: BoxDecoration(
                              color: conversation.muted
                                  ? AppColors.textQuaternary
                                  : AppColors.accent,
                              borderRadius: BorderRadius.circular(11),
                            ),
                            alignment: Alignment.center,
                            child: Text(
                              conversation.unread > 99
                                  ? '99+'
                                  : '${conversation.unread}',
                              style: const TextStyle(
                                color: Colors.white,
                                fontSize: 11,
                                fontWeight: FontWeight.w700,
                                height: 1.25,
                              ),
                            ),
                          )
                        else if (showUnread)
                          Container(
                            width: 9,
                            height: 9,
                            decoration: BoxDecoration(
                              color: conversation.muted
                                  ? AppColors.textQuaternary
                                  : AppColors.accent,
                              shape: BoxShape.circle,
                            ),
                          ),
                      ],
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
