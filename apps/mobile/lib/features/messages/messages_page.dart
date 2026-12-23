import 'package:flutter/material.dart';

import '../../app.dart';
import '../../core/ws_client.dart';
import '../../theme/app_theme.dart';
import '../calls/calls_page.dart';
import '../chat/conversations_page.dart';
import '../workbench/workbench_plugin.dart';
import '../workbench/workbench_shared.dart';

/// 首页「消息」Tab：会话列表与通话记录合并展示。
///
/// 通话过程会在会话里写入系统消息（已取消/未接听/通话时长）或会议邀请卡片，
/// 因此随会话列表一起展示；右上角电话按钮作为完整通话记录与未接来电的入口。
class MessagesPage extends StatelessWidget {
  const MessagesPage({super.key});

  Future<void> _openCalls(BuildContext context) async {
    await Navigator.of(context).push<void>(
      MaterialPageRoute<void>(builder: (_) => const CallsPage()),
    );
  }

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context);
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
                child: Row(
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
                      tooltip: '通话记录',
                      onPressed: () => _openCalls(context),
                      icon: Badge(
                        isLabelVisible: missed > 0,
                        label: Text(missed > 99 ? '99+' : '$missed'),
                        child: const Icon(Icons.call_outlined),
                      ),
                    ),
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
                      onPressed: state.loadingConversations
                          ? null
                          : () => state.loadConversations(),
                      icon: const Icon(Icons.refresh_rounded),
                    ),
                  ],
                ),
              ),
            ),
          ),
          const Expanded(child: ConversationsPage(embedded: true)),
        ],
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
            style: TextStyle(fontSize: 10.5, color: color, fontWeight: FontWeight.w600),
          ),
        ],
      ),
    );
  }
}
