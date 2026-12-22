// ignore_for_file: use_null_aware_elements
import 'package:flutter/material.dart';

import '../../../core/models.dart';
import '../../../state/app_state.dart';
import '../../../theme/app_theme.dart';
import '../../../widgets/user_avatar.dart';
import '../workbench_plugin.dart';
import '../workbench_shared.dart';

/// 智能助手区块：动态读取通讯录中的机器人账号（type=bot）。
class AssistantsPlugin extends WorkbenchPlugin {
  @override
  String get id => 'core.assistants';
  @override
  String get name => '智能助手';
  @override
  int get order => 30;

  @override
  Widget build(BuildContext context, WorkbenchContext ctx) {
    return _AssistantsSection(
      key: ValueKey('assistants-${ctx.refreshTick}'),
      ctx: ctx,
    );
  }
}

class _AssistantsSection extends StatefulWidget {
  final WorkbenchContext ctx;
  const _AssistantsSection({super.key, required this.ctx});

  @override
  State<_AssistantsSection> createState() => _AssistantsSectionState();
}

class _AssistantsSectionState extends State<_AssistantsSection> {
  bool _loading = true;
  String? _error;
  List<Contact> _bots = [];

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    if (mounted) {
      setState(() {
        _loading = true;
        _error = null;
      });
    }
    try {
      final contacts = await widget.ctx.app.loadContacts();
      if (!mounted) return;
      setState(() {
        _bots = contacts.where((c) => c.type == 'bot').toList();
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = AppState.messageOf(e);
        _loading = false;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        const Padding(
          padding: EdgeInsets.only(left: 4, bottom: 8),
          child: Text(
            '智能助手',
            style: TextStyle(
              fontSize: 13,
              fontWeight: FontWeight.w600,
              color: AppColors.textSecondary,
            ),
          ),
        ),
        if (_loading && _bots.isEmpty)
          const Padding(
            padding: EdgeInsets.symmetric(vertical: 20),
            child: Center(child: CircularProgressIndicator(strokeWidth: 2.5)),
          )
        else if (_error != null && _bots.isEmpty)
          _InfoCard(
            icon: Icons.cloud_off_rounded,
            text: '智能助手加载失败：$_error',
            action: TextButton(onPressed: _load, child: const Text('重试')),
          )
        else if (_bots.isEmpty)
          const _InfoCard(
            icon: Icons.smart_toy_outlined,
            text: '暂无可用 AI 机器人，管理员可在管理后台创建并绑定到 IM',
          )
        else
          Container(
            decoration: BoxDecoration(
              color: AppColors.surface,
              borderRadius: BorderRadius.circular(AppRadius.lg),
              border: Border.all(color: AppColors.borderWeak),
            ),
            child: Column(
              children: [
                for (var i = 0; i < _bots.length; i++) ...[
                  if (i > 0) const Divider(height: 1, indent: 62),
                  _BotTile(
                    bot: _bots[i],
                    onTap: () => openBotChat(context, widget.ctx, _bots[i]),
                  ),
                ],
              ],
            ),
          ),
      ],
    );
  }
}

class _BotTile extends StatelessWidget {
  final Contact bot;
  final VoidCallback onTap;

  const _BotTile({required this.bot, required this.onTap});

  @override
  Widget build(BuildContext context) {
    return ListTile(
      contentPadding: const EdgeInsets.symmetric(horizontal: 14, vertical: 2),
      leading: Stack(
        clipBehavior: Clip.none,
        children: [
          UserAvatar(name: bot.name, seed: bot.id, size: 38, square: true),
          Positioned(
            right: -2,
            bottom: -2,
            child: Container(
              padding: const EdgeInsets.all(2),
              decoration: const BoxDecoration(color: Colors.white, shape: BoxShape.circle),
              child: const Icon(Icons.auto_awesome_rounded, size: 11, color: AppColors.accent),
            ),
          ),
        ],
      ),
      title: Row(
        children: [
          Flexible(
            child: Text(
              bot.name,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w600),
            ),
          ),
          const SizedBox(width: 6),
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 1),
            decoration: BoxDecoration(
              color: AppColors.accentSoft,
              borderRadius: BorderRadius.circular(5),
            ),
            child: const Text(
              'AI',
              style: TextStyle(fontSize: 9, fontWeight: FontWeight.w700, color: AppColors.accent),
            ),
          ),
        ],
      ),
      subtitle: const Text('智能助手 · 点击开始对话', style: TextStyle(fontSize: 11.5)),
      trailing: const Icon(Icons.chevron_right_rounded, size: 18, color: AppColors.textQuaternary),
      onTap: onTap,
    );
  }
}

class _InfoCard extends StatelessWidget {
  final IconData icon;
  final String text;
  final Widget? action;

  const _InfoCard({required this.icon, required this.text, this.action});

  @override
  Widget build(BuildContext context) {
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 14),
      decoration: BoxDecoration(
        color: AppColors.surface,
        borderRadius: BorderRadius.circular(AppRadius.lg),
        border: Border.all(color: AppColors.borderWeak),
      ),
      child: Row(
        children: [
          Icon(icon, size: 19, color: AppColors.textQuaternary),
          const SizedBox(width: 9),
          Expanded(
            child: Text(text, style: const TextStyle(fontSize: 12.5, color: AppColors.textTertiary)),
          ),
          if (action != null) action!,
        ],
      ),
    );
  }
}
