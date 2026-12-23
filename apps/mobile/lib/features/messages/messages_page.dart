import 'package:flutter/material.dart';

import '../../app.dart';
import '../../core/ws_client.dart';
import '../../state/app_state.dart';
import '../../theme/app_theme.dart';
import '../calls/calls_page.dart';
import '../chat/conversations_page.dart';
import '../workbench/workbench_plugin.dart';
import '../workbench/workbench_shared.dart';

/// 首页「消息」Tab：顶部在「消息」与「通话」之间切换，不再单独占用底部导航。
class MessagesPage extends StatefulWidget {
  final int initialTab;

  const MessagesPage({super.key, this.initialTab = 0});

  @override
  State<MessagesPage> createState() => MessagesPageState();
}

class MessagesPageState extends State<MessagesPage> {
  late int _tab;
  int _callsEpoch = 0;

  @override
  void initState() {
    super.initState();
    _tab = widget.initialTab == 1 ? 1 : 0;
  }

  void showTab(int index) {
    final next = index == 1 ? 1 : 0;
    if (_tab == next) return;
    setState(() => _tab = next);
  }

  Future<void> _refresh(AppState state) async {
    if (_tab == 0) {
      await state.loadConversations();
      return;
    }
    setState(() => _callsEpoch += 1);
  }

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context);
    final unread = state.totalUnread;
    final missed = state.unseenMissedCount;
    return Scaffold(
      body: Column(
        children: [
          Container(
            decoration: const BoxDecoration(
              color: AppColors.surface,
              border: Border(
                bottom: BorderSide(color: AppColors.borderWeak, width: 0.6),
              ),
            ),
            child: SafeArea(
              bottom: false,
              child: Padding(
                padding: const EdgeInsets.fromLTRB(16, 10, 8, 10),
                child: Column(
                  children: [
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
                          onPressed: () => showCreateMeetingDialog(
                            context,
                            WorkbenchContext(app: state),
                          ),
                          icon: const Icon(Icons.video_call_outlined),
                        ),
                        IconButton(
                          tooltip: '刷新',
                          onPressed: _tab == 0 && state.loadingConversations
                              ? null
                              : () => _refresh(state),
                          icon: const Icon(Icons.refresh_rounded),
                        ),
                      ],
                    ),
                    const SizedBox(height: 10),
                    Container(
                      padding: const EdgeInsets.all(3),
                      decoration: BoxDecoration(
                        color: AppColors.surfaceSubtle,
                        borderRadius: BorderRadius.circular(AppRadius.md),
                        border: Border.all(color: AppColors.borderWeak),
                      ),
                      child: Row(
                        children: [
                          Expanded(
                            child: _SegmentedTab(
                              icon: Icons.chat_bubble_outline_rounded,
                              label: '消息',
                              badge: unread,
                              selected: _tab == 0,
                              onTap: () => showTab(0),
                            ),
                          ),
                          Expanded(
                            child: _SegmentedTab(
                              icon: Icons.call_outlined,
                              label: '通话',
                              badge: missed,
                              selected: _tab == 1,
                              onTap: () => showTab(1),
                            ),
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
          Expanded(
            child: IndexedStack(
              index: _tab,
              children: [
                const ConversationsPage(embedded: true),
                CallsPage(
                  key: ValueKey('calls-$_callsEpoch'),
                  embedded: true,
                  active: _tab == 1,
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class _SegmentedTab extends StatelessWidget {
  final IconData icon;
  final String label;
  final int badge;
  final bool selected;
  final VoidCallback onTap;

  const _SegmentedTab({
    required this.icon,
    required this.label,
    required this.badge,
    required this.selected,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    return InkWell(
      borderRadius: BorderRadius.circular(10),
      onTap: onTap,
      child: AnimatedContainer(
        duration: const Duration(milliseconds: 160),
        height: 36,
        decoration: BoxDecoration(
          color: selected ? AppColors.surface : Colors.transparent,
          borderRadius: BorderRadius.circular(10),
          border: Border.all(
            color: selected ? AppColors.accentBorder : Colors.transparent,
          ),
          boxShadow: selected ? AppShadows.soft : null,
        ),
        child: Row(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            Icon(
              icon,
              size: 16,
              color: selected ? AppColors.accent : AppColors.textTertiary,
            ),
            const SizedBox(width: 6),
            Text(
              label,
              style: TextStyle(
                fontSize: 13.5,
                fontWeight: selected ? FontWeight.w700 : FontWeight.w500,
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
                  color: label == '消息' ? AppColors.accent : AppColors.danger,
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
