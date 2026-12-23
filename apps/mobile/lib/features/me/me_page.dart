import 'package:flutter/material.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../app.dart';
import '../../core/config.dart';
import '../../core/ws_client.dart';
import '../../theme/app_theme.dart';
import '../../widgets/presence_dot.dart';
import '../../widgets/user_avatar.dart';
import '../calls/calls_page.dart';
import '../settings/settings_page.dart';

class MePage extends StatelessWidget {
  const MePage({super.key});

  String _wsLabel(WsConnectionState state) => switch (state) {
        WsConnectionState.connected => '实时连接正常',
        WsConnectionState.connecting => '正在连接…',
        WsConnectionState.offline => '连接已断开，自动重连中',
        WsConnectionState.idle => '未连接',
      };

  Future<void> _openLink(BuildContext context, String path) async {
    final url = AppConfig.platformUrl(path);
    try {
      final ok = await launchUrl(
        Uri.parse(url),
        mode: LaunchMode.externalApplication,
      );
      if (!ok && context.mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('无法打开链接：$url')),
        );
      }
    } catch (_) {
      if (context.mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('无法打开链接：$url')),
        );
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context);
    final me = state.me;
    if (me == null) return const SizedBox.shrink();
    final presence = state.presenceOf(me.id);
    final connected = state.wsState == WsConnectionState.connected;
    return Scaffold(
      appBar: AppBar(
        title: const Text('我的'),
        actions: [
          IconButton(
            tooltip: '设置',
            onPressed: () => Navigator.of(context).push(
              MaterialPageRoute<void>(builder: (_) => const SettingsPage()),
            ),
            icon: const Icon(Icons.settings_outlined, size: 21),
          ),
          const SizedBox(width: 4),
        ],
      ),
      body: ListView(
        padding: const EdgeInsets.fromLTRB(14, 12, 14, 28),
        children: [
          Container(
            padding: const EdgeInsets.all(16),
            decoration: BoxDecoration(
              color: AppColors.surface,
              borderRadius: BorderRadius.circular(AppRadius.lg),
              border: Border.all(color: AppColors.borderWeak),
            ),
            child: Row(
              children: [
                AvatarWithPresence(
                  avatar: UserAvatar(name: me.name, seed: me.id, size: 58),
                  presence: presence,
                  dotSize: 13,
                ),
                const SizedBox(width: 14),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        children: [
                          Flexible(
                            child: Text(
                              me.name.isEmpty ? me.ssoSub : me.name,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: const TextStyle(
                                fontSize: 18,
                                fontWeight: FontWeight.w700,
                                color: AppColors.text,
                              ),
                            ),
                          ),
                          if (me.isAdmin)
                            Container(
                              margin: const EdgeInsets.only(left: 8),
                              padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
                              decoration: BoxDecoration(
                                color: AppColors.warningSoft,
                                borderRadius: BorderRadius.circular(7),
                              ),
                              child: const Text(
                                '管理员',
                                style: TextStyle(
                                  fontSize: 10,
                                  color: AppColors.warning,
                                  fontWeight: FontWeight.w600,
                                ),
                              ),
                            ),
                        ],
                      ),
                      const SizedBox(height: 4),
                      Text(
                        '工号 ${me.ssoSub} · ${me.dept.trim().isEmpty ? '未分配部门' : me.dept}',
                        style: const TextStyle(fontSize: 12, color: AppColors.textTertiary),
                      ),
                      const SizedBox(height: 8),
                      InkWell(
                        borderRadius: BorderRadius.circular(20),
                        onTap: () => Navigator.of(context).push(
                          MaterialPageRoute<void>(builder: (_) => const SettingsPage()),
                        ),
                        child: Container(
                          padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 5),
                          decoration: BoxDecoration(
                            color: AppColors.accentSoft,
                            borderRadius: BorderRadius.circular(20),
                            border: Border.all(color: AppColors.accentBorder),
                          ),
                          child: Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              PresenceDot(presence: presence, size: 8, ring: false),
                              const SizedBox(width: 5),
                              Flexible(
                                child: Text(
                                  presence.summary,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: const TextStyle(
                                    fontSize: 12,
                                    color: AppColors.accent,
                                    fontWeight: FontWeight.w600,
                                  ),
                                ),
                              ),
                              const SizedBox(width: 4),
                              const Icon(Icons.edit_outlined, size: 12, color: AppColors.accent),
                            ],
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
          if (me.isAdmin) ...[
            const SizedBox(height: 14),
            Container(
              decoration: BoxDecoration(
                color: AppColors.surface,
                borderRadius: BorderRadius.circular(AppRadius.lg),
                border: Border.all(color: AppColors.borderWeak),
              ),
              child: Column(
                children: [
                  _MenuRow(
                    icon: Icons.admin_panel_settings_outlined,
                    iconColor: AppColors.accent,
                    title: '管理后台',
                    subtitle: '应用、机器人、目录同步与审计日志',
                    trailing: const Icon(
                      Icons.open_in_new_rounded,
                      size: 16,
                      color: AppColors.textQuaternary,
                    ),
                    onTap: () => _openLink(context, '/im/'),
                  ),
                ],
              ),
            ),
          ],
          const SizedBox(height: 14),
          Container(
            decoration: BoxDecoration(
              color: AppColors.surface,
              borderRadius: BorderRadius.circular(AppRadius.lg),
              border: Border.all(color: AppColors.borderWeak),
            ),
            child: Column(
              children: [
                _MenuRow(
                  icon: Icons.settings_outlined,
                  iconColor: AppColors.accent,
                  title: '通知与个人状态',
                  subtitle: '免打扰时段、提示音、在线状态',
                  onTap: () => Navigator.of(context).push(
                    MaterialPageRoute<void>(builder: (_) => const SettingsPage()),
                  ),
                ),
                const Divider(height: 1, indent: 52),
                _MenuRow(
                  icon: Icons.history_rounded,
                  iconColor: const Color(0xFF0D9488),
                  title: '通话记录',
                  subtitle: state.unseenMissedCount > 0
                      ? '有 ${state.unseenMissedCount} 个未接来电未查看'
                      : '语音、视频与会议记录',
                  trailing: state.unseenMissedCount > 0
                      ? Container(
                          padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                          decoration: BoxDecoration(
                            color: AppColors.danger,
                            borderRadius: BorderRadius.circular(10),
                          ),
                          child: Text(
                            '${state.unseenMissedCount}',
                            style: const TextStyle(
                              fontSize: 11,
                              fontWeight: FontWeight.w700,
                              color: Colors.white,
                            ),
                          ),
                        )
                      : null,
                  onTap: () => Navigator.of(context).push(
                    MaterialPageRoute<void>(builder: (_) => const CallsPage()),
                  ),
                ),
                const Divider(height: 1, indent: 52),
                _MenuRow(
                  icon: connected ? Icons.wifi_rounded : Icons.wifi_off_rounded,
                  iconColor: connected ? AppColors.online : AppColors.warning,
                  title: '实时消息连接',
                  subtitle: _wsLabel(state.wsState),
                  trailing: Container(
                    width: 8,
                    height: 8,
                    decoration: BoxDecoration(
                      color: connected ? AppColors.online : AppColors.warning,
                      shape: BoxShape.circle,
                    ),
                  ),
                ),
                const Divider(height: 1, indent: 52),
                _MenuRow(
                  icon: Icons.dns_outlined,
                  iconColor: AppColors.textTertiary,
                  title: '服务器',
                  subtitle: AppConfig.normalizedApiBase,
                ),
                const Divider(height: 1, indent: 52),
                _MenuRow(
                  icon: Icons.info_outline_rounded,
                  iconColor: AppColors.textTertiary,
                  title: '版本',
                  subtitle: '0.1.0 · Flutter IM',
                ),
              ],
            ),
          ),
          const SizedBox(height: 22),
          OutlinedButton.icon(
            onPressed: () async {
              final confirmed = await showDialog<bool>(
                context: context,
                builder: (ctx) => AlertDialog(
                  title: const Text('退出登录'),
                  content: const Text('确定要退出当前账号吗？'),
                  actions: [
                    TextButton(
                      onPressed: () => Navigator.of(ctx).pop(false),
                      child: const Text('取消'),
                    ),
                    FilledButton(
                      style: FilledButton.styleFrom(backgroundColor: AppColors.danger),
                      onPressed: () => Navigator.of(ctx).pop(true),
                      child: const Text('退出'),
                    ),
                  ],
                ),
              );
              if (confirmed == true) {
                await state.logout();
              }
            },
            style: OutlinedButton.styleFrom(
              foregroundColor: AppColors.danger,
              side: const BorderSide(color: AppColors.dangerBorder),
              minimumSize: const Size.fromHeight(48),
              shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(AppRadius.md)),
            ),
            icon: const Icon(Icons.logout_rounded, size: 18),
            label: const Text('退出登录'),
          ),
        ],
      ),
    );
  }
}

class _MenuRow extends StatelessWidget {
  final IconData icon;
  final Color iconColor;
  final String title;
  final String subtitle;
  final Widget? trailing;
  final VoidCallback? onTap;

  const _MenuRow({
    required this.icon,
    required this.iconColor,
    required this.title,
    required this.subtitle,
    this.trailing,
    this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    return InkWell(
      borderRadius: BorderRadius.circular(AppRadius.lg),
      onTap: onTap,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(14, 11, 14, 11),
        child: Row(
          children: [
            Container(
              width: 34,
              height: 34,
              decoration: BoxDecoration(
                color: iconColor.withValues(alpha: 0.1),
                borderRadius: BorderRadius.circular(10),
              ),
              child: Icon(icon, size: 18, color: iconColor),
            ),
            const SizedBox(width: 12),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    title,
                    style: const TextStyle(
                      fontSize: 14,
                      fontWeight: FontWeight.w500,
                      color: AppColors.text,
                    ),
                  ),
                  const SizedBox(height: 2),
                  Text(
                    subtitle,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(fontSize: 11.5, color: AppColors.textTertiary),
                  ),
                ],
              ),
            ),
            if (trailing != null) ...[trailing!, const SizedBox(width: 6)],
            if (onTap != null)
              const Icon(Icons.chevron_right_rounded, size: 19, color: AppColors.textQuaternary),
          ],
        ),
      ),
    );
  }
}
