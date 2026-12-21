import 'package:flutter/material.dart';

import '../../app.dart';
import '../../core/config.dart';
import '../../core/ws_client.dart';
import '../../widgets/user_avatar.dart';

class MePage extends StatelessWidget {
  const MePage({super.key});

  String _wsLabel(WsConnectionState state) => switch (state) {
        WsConnectionState.connected => '实时连接正常',
        WsConnectionState.connecting => '正在连接…',
        WsConnectionState.offline => '连接已断开，自动重连中',
        WsConnectionState.idle => '未连接',
      };

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context);
    final me = state.me;
    if (me == null) return const SizedBox.shrink();
    return Scaffold(
      appBar: AppBar(
        title: const Text('我的', style: TextStyle(fontWeight: FontWeight.w700)),
      ),
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          Container(
            padding: const EdgeInsets.all(18),
            decoration: BoxDecoration(
              color: Colors.white,
              borderRadius: BorderRadius.circular(16),
            ),
            child: Row(
              children: [
                UserAvatar(name: me.name, seed: me.id, size: 58),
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
                              style: const TextStyle(fontSize: 19, fontWeight: FontWeight.w700),
                            ),
                          ),
                          if (me.isAdmin)
                            Container(
                              margin: const EdgeInsets.only(left: 8),
                              padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
                              decoration: BoxDecoration(
                                color: const Color(0xFFFEF3C7),
                                borderRadius: BorderRadius.circular(8),
                              ),
                              child: const Text('管理员', style: TextStyle(fontSize: 10, color: Color(0xFFB45309), fontWeight: FontWeight.w600)),
                            ),
                        ],
                      ),
                      const SizedBox(height: 4),
                      Text(
                        '工号 ${me.ssoSub} · ${me.dept.trim().isEmpty ? '未分配部门' : me.dept}',
                        style: const TextStyle(fontSize: 12, color: Color(0xFF6B7280)),
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(height: 14),
          Container(
            decoration: BoxDecoration(color: Colors.white, borderRadius: BorderRadius.circular(16)),
            child: Column(
              children: [
                ListTile(
                  leading: Icon(
                    state.wsState == WsConnectionState.connected
                        ? Icons.wifi_rounded
                        : Icons.wifi_off_rounded,
                    color: state.wsState == WsConnectionState.connected
                        ? const Color(0xFF16A34A)
                        : const Color(0xFFD97706),
                  ),
                  title: const Text('实时消息连接'),
                  subtitle: Text(_wsLabel(state.wsState)),
                ),
                const Divider(height: 1, indent: 56),
                ListTile(
                  leading: const Icon(Icons.dns_outlined, color: Color(0xFF6B7280)),
                  title: const Text('服务器'),
                  subtitle: Text(AppConfig.normalizedApiBase, style: const TextStyle(fontSize: 12)),
                ),
                const Divider(height: 1, indent: 56),
                ListTile(
                  leading: const Icon(Icons.info_outline_rounded, color: Color(0xFF6B7280)),
                  title: const Text('版本'),
                  subtitle: const Text('0.1.0（Android / iOS）', style: TextStyle(fontSize: 12)),
                ),
              ],
            ),
          ),
          const SizedBox(height: 24),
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
              foregroundColor: const Color(0xFFDC2626),
              side: const BorderSide(color: Color(0xFFFCA5A5)),
              minimumSize: const Size.fromHeight(48),
              shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
            ),
            icon: const Icon(Icons.logout_rounded, size: 18),
            label: const Text('退出登录'),
          ),
        ],
      ),
    );
  }
}
