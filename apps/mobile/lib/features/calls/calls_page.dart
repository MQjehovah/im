import 'package:flutter/material.dart';

import '../../app.dart';
import '../../core/models.dart';
import '../../state/app_state.dart';
import '../../theme/app_theme.dart';
import '../../widgets/app_empty.dart';
import '../../widgets/user_avatar.dart';
import '../chat/chat_page.dart';

const List<(String, String)> kQuickReplyPresets = [
  ('稍后回你', '刚在忙，没接到电话，稍后联系你。'),
  ('马上回电', '看到了，马上给你回电。'),
  ('现在不方便', '现在不方便接电话，晚点联系你。'),
];

class CallsPage extends StatefulWidget {
  /// 作为首页 Tab 时仅在被选中时加载并清零未接角标；作为独立页面打开时默认 true。
  final bool active;

  /// 嵌入「消息」页时隐藏自己的 AppBar，只渲染筛选条与列表。
  final bool embedded;

  const CallsPage({super.key, this.active = true, this.embedded = false});

  @override
  State<CallsPage> createState() => _CallsPageState();
}

class _CallsPageState extends State<CallsPage> {
  AppState? _app;
  bool _loadedOnce = false;
  String _filter = 'all';
  String? _callingId;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _app = AppScope.of(context);
    if (!_loadedOnce && widget.active) {
      _loadedOnce = true;
      WidgetsBinding.instance.addPostFrameCallback((_) => _reload());
    }
  }

  @override
  void didUpdateWidget(covariant CallsPage oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.active && !oldWidget.active) {
      _loadedOnce = true;
      WidgetsBinding.instance.addPostFrameCallback((_) => _reload());
    }
  }

  Future<void> _reload() async {
    final app = _app;
    if (app == null) return;
    await app.loadCallHistory(refresh: true, markSeen: true, filter: _filter);
  }

  Future<void> _chooseFilter(String filter) async {
    if (_filter == filter) return;
    setState(() => _filter = filter);
    await _reload();
  }

  Future<void> _callback(CallHistoryItem item) async {
    final app = _app;
    if (app == null ||
        item.isMeeting ||
        item.conversationId == null ||
        _callingId != null) {
      return;
    }
    setState(() => _callingId = item.id);
    try {
      await app.call.startDirectCall(item.conversationId!, item.mode);
    } finally {
      if (mounted) setState(() => _callingId = null);
    }
  }

  Future<void> _quickReply(CallHistoryItem item) async {
    if (item.isMeeting || item.conversationId == null || !mounted) return;
    final text = await showModalBottomSheet<String>(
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
                  '快捷回复',
                  style: TextStyle(fontSize: 16, fontWeight: FontWeight.w700),
                ),
              ),
            ),
            const Divider(height: 1),
            for (final preset in kQuickReplyPresets)
              ListTile(
                title: Text(
                  preset.$1,
                  style: const TextStyle(fontWeight: FontWeight.w600),
                ),
                subtitle: Text(preset.$2),
                trailing: const Icon(Icons.chevron_right_rounded, size: 18),
                onTap: () => Navigator.of(sheetContext).pop(preset.$2),
              ),
            const SizedBox(height: 8),
          ],
        ),
      ),
    );
    if (text == null || !mounted) return;
    await Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) =>
            ChatPage(conversationId: item.conversationId!, initialDraft: text),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final app = AppScope.of(context);
    final items = app.callHistory;
    final content = Column(
      children: [
        Container(
          decoration: BoxDecoration(
            color: AppColors.surface,
            border: widget.embedded
                ? const Border(
                    bottom: BorderSide(color: AppColors.borderWeak, width: 0.6),
                  )
                : null,
          ),
          padding: EdgeInsets.fromLTRB(14, widget.embedded ? 8 : 2, 14, 10),
          child: Row(
            children: [
              _CallsTab(
                label: '全部',
                selected: _filter == 'all',
                onTap: () => _chooseFilter('all'),
              ),
              const SizedBox(width: 8),
              _CallsTab(
                label: '未接',
                selected: _filter == 'missed',
                badge: app.unseenMissedCount,
                onTap: () => _chooseFilter('missed'),
              ),
              if (widget.embedded) ...[
                const Spacer(),
                Text(
                  app.unseenMissedCount > 0
                      ? '${app.unseenMissedCount} 条未接来电'
                      : '通话与会议记录',
                  style: const TextStyle(
                    fontSize: 11.5,
                    color: AppColors.textQuaternary,
                  ),
                ),
              ],
            ],
          ),
        ),
        if (app.callHistoryError != null && items.isNotEmpty)
          AppErrorBanner(message: app.callHistoryError!, onRetry: _reload),
        Expanded(
          child: RefreshIndicator(
            onRefresh: _reload,
            child: _buildBody(app, items),
          ),
        ),
      ],
    );
    if (widget.embedded) return content;
    return Scaffold(
      appBar: AppBar(
        title: const Text('通话记录'),
        actions: [
          IconButton(
            tooltip: '刷新',
            onPressed: app.loadingCallHistory ? null : _reload,
            icon: const Icon(Icons.refresh_rounded, size: 21),
          ),
          const SizedBox(width: 4),
        ],
      ),
      body: content,
    );
  }

  Widget _buildBody(AppState app, List<CallHistoryItem> items) {
    if (app.loadingCallHistory && items.isEmpty) {
      return const AppSkeletonList(rows: 6);
    }
    if (items.isEmpty) {
      return ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        children: [
          SizedBox(height: MediaQuery.of(context).size.height * 0.13),
          if (app.callHistoryError != null)
            AppEmpty(
              icon: Icons.cloud_off_rounded,
              title: '通话记录加载失败',
              subtitle: app.callHistoryError,
              action: OutlinedButton(
                onPressed: _reload,
                child: const Text('重试'),
              ),
            )
          else
            AppEmpty(
              icon: _filter == 'missed'
                  ? Icons.phone_missed_rounded
                  : Icons.call_outlined,
              title: _filter == 'missed' ? '没有未接来电' : '还没有通话记录',
              subtitle: _filter == 'missed'
                  ? '错过或未接听的来电会显示在这里'
                  : '在单聊中发起语音或视频通话后，记录会出现在这里',
            ),
        ],
      );
    }
    return ListView.separated(
      physics: const AlwaysScrollableScrollPhysics(),
      padding: const EdgeInsets.symmetric(vertical: 4),
      itemCount: items.length,
      separatorBuilder: (_, _) => const Divider(height: 1, indent: 72),
      itemBuilder: (context, index) {
        final item = items[index];
        final isDirect = !item.isMeeting;
        final avatar = item.isMeeting
            ? Container(
                width: 44,
                height: 44,
                decoration: BoxDecoration(
                  color: AppColors.accentSoft,
                  borderRadius: BorderRadius.circular(12),
                ),
                child: const Icon(
                  Icons.groups_2_outlined,
                  color: AppColors.accent,
                  size: 22,
                ),
              )
            : UserAvatar(
                name: item.peerName,
                seed: item.peer?.id ?? item.id,
                size: 44,
              );
        return InkWell(
          onTap: isDirect && item.conversationId != null
              ? () => Navigator.of(context).push(
                  MaterialPageRoute<void>(
                    builder: (_) =>
                        ChatPage(conversationId: item.conversationId!),
                  ),
                )
              : null,
          child: Padding(
            padding: const EdgeInsets.fromLTRB(14, 10, 10, 10),
            child: Row(
              children: [
                Stack(
                  clipBehavior: Clip.none,
                  children: [
                    avatar,
                    if (item.unseenMissed)
                      Positioned(
                        right: -1,
                        top: -1,
                        child: Container(
                          width: 10,
                          height: 10,
                          decoration: BoxDecoration(
                            color: AppColors.danger,
                            shape: BoxShape.circle,
                            border: Border.all(color: Colors.white, width: 1.5),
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
                          Expanded(
                            child: Text(
                              item.peerName,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(
                                fontSize: 15,
                                fontWeight: FontWeight.w600,
                                color: item.missed
                                    ? AppColors.danger
                                    : AppColors.text,
                              ),
                            ),
                          ),
                          Text(
                            formatConversationTime(item.createdAt),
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
                          Icon(
                            item.mode == 'video'
                                ? Icons.videocam_outlined
                                : (item.direction == 'outgoing'
                                      ? Icons.call_made_rounded
                                      : Icons.call_received_rounded),
                            size: 14,
                            color: item.missed
                                ? AppColors.danger
                                : AppColors.textTertiary,
                          ),
                          const SizedBox(width: 5),
                          Expanded(
                            child: Text(
                              item.statusLabel,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(
                                fontSize: 12.5,
                                color: item.missed
                                    ? AppColors.danger
                                    : AppColors.textTertiary,
                              ),
                            ),
                          ),
                        ],
                      ),
                    ],
                  ),
                ),
                if (isDirect && item.conversationId != null) ...[
                  IconButton(
                    tooltip: '回拨',
                    onPressed: _callingId == item.id
                        ? null
                        : () => _callback(item),
                    icon: _callingId == item.id
                        ? const SizedBox(
                            width: 18,
                            height: 18,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : Icon(
                            item.mode == 'video'
                                ? Icons.videocam_outlined
                                : Icons.call_outlined,
                            size: 21,
                            color: AppColors.accent,
                          ),
                  ),
                  IconButton(
                    tooltip: '快捷回复',
                    onPressed: () => _quickReply(item),
                    icon: const Icon(
                      Icons.chat_bubble_outline_rounded,
                      size: 19,
                      color: AppColors.textTertiary,
                    ),
                  ),
                ],
              ],
            ),
          ),
        );
      },
    );
  }
}

class _CallsTab extends StatelessWidget {
  final String label;
  final bool selected;
  final int badge;
  final VoidCallback onTap;

  const _CallsTab({
    required this.label,
    required this.selected,
    this.badge = 0,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    return InkWell(
      borderRadius: BorderRadius.circular(20),
      onTap: onTap,
      child: AnimatedContainer(
        duration: const Duration(milliseconds: 160),
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 6),
        decoration: BoxDecoration(
          color: selected ? AppColors.accentSoft : AppColors.surfaceSubtle,
          borderRadius: BorderRadius.circular(20),
          border: Border.all(
            color: selected ? AppColors.accentBorder : AppColors.borderWeak,
          ),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(
              label,
              style: TextStyle(
                fontSize: 13,
                fontWeight: selected ? FontWeight.w600 : FontWeight.w500,
                color: selected ? AppColors.accent : AppColors.textSecondary,
              ),
            ),
            if (badge > 0) ...[
              const SizedBox(width: 5),
              Container(
                height: 18,
                constraints: const BoxConstraints(minWidth: 18),
                padding: const EdgeInsets.symmetric(horizontal: 5),
                decoration: BoxDecoration(
                  color: AppColors.danger,
                  borderRadius: BorderRadius.circular(9),
                ),
                alignment: Alignment.center,
                child: Text(
                  badge > 99 ? '99+' : '$badge',
                  style: const TextStyle(
                    fontSize: 10,
                    height: 1.1,
                    color: Colors.white,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }
}
