import 'package:flutter/material.dart';

import '../../../core/models.dart';
import '../../../theme/app_theme.dart';
import '../workbench_plugin.dart';

/// 零号员工工作台插件：通过 IM 后端 `agent` 插件获取 Agent 状态与最近会话。
class ZeroEmployeePlugin extends WorkbenchPlugin {
  @override
  String get id => 'core.agent';

  @override
  String get name => '零号员工';

  @override
  int get order => 12;

  @override
  Widget build(BuildContext context, WorkbenchContext ctx) {
    return _ZeroEmployeeSection(
      key: ValueKey('agent-${ctx.refreshTick}'),
      ctx: ctx,
    );
  }
}

class _ZeroEmployeeSection extends StatefulWidget {
  final WorkbenchContext ctx;

  const _ZeroEmployeeSection({super.key, required this.ctx});

  @override
  State<_ZeroEmployeeSection> createState() => _ZeroEmployeeSectionState();
}

class _ZeroEmployeeSectionState extends State<_ZeroEmployeeSection> {
  bool _loading = true;
  bool _unavailable = false;
  ZeroEmployeeStatus? _status;
  List<ZeroEmployeeSession> _sessions = const [];

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final api = widget.ctx.app.api;
    try {
      final status = await api.getZeroEmployeeStatus();
      List<ZeroEmployeeSession> sessions;
      try {
        sessions = await api.getZeroEmployeeSessions(limit: 2);
      } catch (_) {
        sessions = const [];
      }
      if (!mounted) return;
      setState(() {
        _status = status;
        _sessions = sessions;
        _unavailable = false;
        _loading = false;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _unavailable = true;
        _loading = false;
      });
    }
  }

  String _subtitle() {
    final status = _status;
    if (status != null) {
      final stateLabel = status.status == 'running' ? '运行中' : '在线';
      final model = status.model.trim();
      final toolPart = status.toolCount > 0 ? ' · ${status.toolCount} 个工具' : '';
      return model.isEmpty
          ? '$stateLabel$toolPart'
          : '$stateLabel · $model$toolPart';
    }
    if (_unavailable) {
      return '7×24 在线 AI 同事 · 重新登录企业账号后可使用插件能力';
    }
    return '7×24 在线 AI 同事 · 对话、写作、查数、总结';
  }

  @override
  Widget build(BuildContext context) {
    final ctx = widget.ctx;
    return Container(
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        gradient: const LinearGradient(
          begin: Alignment.topLeft,
          end: Alignment.bottomRight,
          colors: [Color(0xFF1D4ED8), Color(0xFF2563EB), Color(0xFF3B82F6)],
        ),
        borderRadius: BorderRadius.circular(AppRadius.lg),
        boxShadow: [
          BoxShadow(
            color: AppColors.accent.withValues(alpha: 0.22),
            blurRadius: 16,
            offset: const Offset(0, 6),
          ),
        ],
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Container(
                width: 46,
                height: 46,
                decoration: BoxDecoration(
                  color: Colors.white.withValues(alpha: 0.18),
                  borderRadius: BorderRadius.circular(13),
                  border: Border.all(
                    color: Colors.white.withValues(alpha: 0.22),
                  ),
                ),
                child: const Icon(
                  Icons.auto_awesome_rounded,
                  color: Colors.white,
                  size: 24,
                ),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    const Text(
                      '零号员工',
                      style: TextStyle(
                        fontSize: 17,
                        fontWeight: FontWeight.w800,
                        color: Colors.white,
                        letterSpacing: 0.2,
                      ),
                    ),
                    const SizedBox(height: 3),
                    Row(
                      children: [
                        if (_loading)
                          const Padding(
                            padding: EdgeInsets.only(right: 6),
                            child: SizedBox(
                              width: 11,
                              height: 11,
                              child: CircularProgressIndicator(
                                strokeWidth: 1.8,
                                color: Colors.white,
                              ),
                            ),
                          )
                        else
                          Container(
                            width: 6,
                            height: 6,
                            margin: const EdgeInsets.only(right: 6),
                            decoration: BoxDecoration(
                              color: _status != null
                                  ? const Color(0xFF86EFAC)
                                  : const Color(0xFFFCA5A5),
                              shape: BoxShape.circle,
                            ),
                          ),
                        Expanded(
                          child: Text(
                            _subtitle(),
                            maxLines: 2,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(
                              fontSize: 12,
                              height: 1.35,
                              color: Color(0xD9FFFFFF),
                            ),
                          ),
                        ),
                      ],
                    ),
                  ],
                ),
              ),
              const SizedBox(width: 8),
              FilledButton(
                onPressed: () => ctx.openPlatform('/agent/'),
                style: FilledButton.styleFrom(
                  backgroundColor: Colors.white,
                  foregroundColor: AppColors.accent,
                  minimumSize: const Size(0, 34),
                  padding: const EdgeInsets.symmetric(horizontal: 14),
                  textStyle: const TextStyle(
                    fontSize: 23 / 2,
                    fontWeight: FontWeight.w700,
                  ),
                  shape: RoundedRectangleBorder(
                    borderRadius: BorderRadius.circular(10),
                  ),
                ),
                child: const Text('进入'),
              ),
            ],
          ),
          const SizedBox(height: 14),
          Row(
            children: [
              Expanded(
                child: _QuickLink(
                  icon: Icons.chat_bubble_outline_rounded,
                  label: '智能对话',
                  onTap: () => ctx.openPlatform('/agent/'),
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: _QuickLink(
                  icon: Icons.menu_book_outlined,
                  label: '知识库',
                  onTap: () => ctx.openPlatform('/rag/'),
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: _QuickLink(
                  icon: Icons.storefront_outlined,
                  label: '能力市场',
                  onTap: () => ctx.openPlatform('/market/'),
                ),
              ),
            ],
          ),
          if (_sessions.isNotEmpty) ...[
            const SizedBox(height: 14),
            Container(
              padding: const EdgeInsets.fromLTRB(12, 8, 12, 6),
              decoration: BoxDecoration(
                color: Colors.white.withValues(alpha: 0.12),
                borderRadius: BorderRadius.circular(12),
                border: Border.all(color: Colors.white.withValues(alpha: 0.14)),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  const Text(
                    '最近对话',
                    style: TextStyle(
                      fontSize: 10.5,
                      fontWeight: FontWeight.w600,
                      color: Color(0xCCFFFFFF),
                    ),
                  ),
                  for (var i = 0; i < _sessions.length && i < 2; i++)
                    InkWell(
                      onTap: () => ctx.openPlatform('/agent/'),
                      child: Padding(
                        padding: const EdgeInsets.symmetric(vertical: 5),
                        child: Row(
                          children: [
                            const Icon(
                              Icons.chat_bubble_outline_rounded,
                              size: 13,
                              color: Colors.white70,
                            ),
                            const SizedBox(width: 6),
                            Expanded(
                              child: Text(
                                _sessions[i].title,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: const TextStyle(
                                  fontSize: 12,
                                  color: Colors.white,
                                ),
                              ),
                            ),
                            const SizedBox(width: 8),
                            Text(
                              formatConversationTime(
                                _sessions[i].lastAccessed,
                              ),
                              style: const TextStyle(
                                fontSize: 10.5,
                                color: Colors.white70,
                              ),
                            ),
                          ],
                        ),
                      ),
                    ),
                ],
              ),
            ),
          ],
        ],
      ),
    );
  }
}

class _QuickLink extends StatelessWidget {
  final IconData icon;
  final String label;
  final VoidCallback onTap;

  const _QuickLink({
    required this.icon,
    required this.label,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    return InkWell(
      borderRadius: BorderRadius.circular(10),
      onTap: onTap,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 8),
        decoration: BoxDecoration(
          color: Colors.white.withValues(alpha: 0.14),
          borderRadius: BorderRadius.circular(10),
          border: Border.all(color: Colors.white.withValues(alpha: 0.16)),
        ),
        child: Row(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            Icon(icon, size: 14, color: Colors.white),
            const SizedBox(width: 5),
            Flexible(
              child: Text(
                label,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(
                  fontSize: 11.5,
                  fontWeight: FontWeight.w600,
                  color: Colors.white,
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
