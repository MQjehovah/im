import 'package:flutter/material.dart';

import '../../../core/models.dart';
import '../../../theme/app_theme.dart';
import '../../../widgets/presence_dot.dart';
import '../../../widgets/user_avatar.dart';
import '../workbench_plugin.dart';
import '../workbench_todos_page.dart';

class WorkbenchOverviewPlugin extends WorkbenchPlugin {
  @override
  String get id => 'core.overview';
  @override
  String get name => '工作台概览';
  @override
  int get order => 10;

  String _greeting() {
    final hour = DateTime.now().hour;
    if (hour < 6) return '夜深了';
    if (hour < 12) return '早上好';
    if (hour < 14) return '中午好';
    if (hour < 18) return '下午好';
    return '晚上好';
  }

  @override
  Widget build(BuildContext context, WorkbenchContext ctx) {
    final app = ctx.app;
    final me = app.me;
    final name = (me?.name ?? '').trim().isEmpty ? '同事' : me!.name.trim();
    final dept = (me?.dept ?? '').trim();
    final presence = me == null ? PresenceEntry.offline : app.presenceOf(me.id);
    final pendingTodos = app.pendingTodoCount;
    return Container(
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: AppColors.surface,
        borderRadius: BorderRadius.circular(AppRadius.lg),
        border: Border.all(color: AppColors.borderWeak),
        boxShadow: AppShadows.soft,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              AvatarWithPresence(
                avatar: UserAvatar(name: name, seed: me?.id ?? name, size: 46),
                presence: presence,
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      '${_greeting()}，$name',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        fontSize: 17,
                        fontWeight: FontWeight.w700,
                        color: AppColors.text,
                      ),
                    ),
                    const SizedBox(height: 3),
                    Text(
                      '${dept.isEmpty ? "零号员工" : dept} · 今天也要高效协作',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        fontSize: 12,
                        color: AppColors.textTertiary,
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
          const SizedBox(height: 14),
          Row(
            children: [
              Expanded(
                child: _StatCard(
                  label: '未读消息',
                  value: app.totalUnread,
                  color: AppColors.accent,
                  onTap: () => ctx.openTab(0),
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: _StatCard(
                  label: '未接来电',
                  value: app.unseenMissedCount,
                  color: app.unseenMissedCount > 0
                      ? AppColors.danger
                      : AppColors.textTertiary,
                  onTap: () => ctx.openCalls(),
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: _StatCard(
                  label: '待办事项',
                  value: pendingTodos,
                  color: const Color(0xFF7C3AED),
                  onTap: () => Navigator.of(context).push(
                    MaterialPageRoute<void>(
                      builder: (_) => const WorkbenchTodosPage(),
                    ),
                  ),
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

class _StatCard extends StatelessWidget {
  final String label;
  final int value;
  final Color color;
  final VoidCallback? onTap;

  const _StatCard({
    required this.label,
    required this.value,
    required this.color,
    this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    return InkWell(
      borderRadius: BorderRadius.circular(AppRadius.md),
      onTap: onTap,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 9),
        decoration: BoxDecoration(
          color: AppColors.surfaceSubtle,
          borderRadius: BorderRadius.circular(AppRadius.md),
        ),
        child: Row(
          children: [
            Text(
              '$value',
              style: TextStyle(
                fontSize: 20,
                fontWeight: FontWeight.w800,
                color: color,
                height: 1.1,
              ),
            ),
            const SizedBox(width: 5),
            Expanded(
              child: Text(
                label,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(
                  fontSize: 11,
                  color: AppColors.textTertiary,
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
