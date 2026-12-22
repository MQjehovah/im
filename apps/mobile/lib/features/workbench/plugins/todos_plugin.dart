import 'package:flutter/material.dart';

import '../../../state/app_state.dart';
import '../../../theme/app_theme.dart';
import '../workbench_plugin.dart';
import '../workbench_todos_page.dart';
import '../../groups/group_info_page.dart';

/// 我的待办区块：聚合各群待办，展示未完成项并允许直接勾选。
class TodosPlugin extends WorkbenchPlugin {
  @override
  String get id => 'core.todos';
  @override
  String get name => '我的待办';
  @override
  int get order => 40;

  @override
  Widget build(BuildContext context, WorkbenchContext ctx) {
    return _TodosSection(key: ValueKey('todos-${ctx.refreshTick}'), ctx: ctx);
  }
}

class _TodosSection extends StatefulWidget {
  final WorkbenchContext ctx;
  const _TodosSection({super.key, required this.ctx});

  @override
  State<_TodosSection> createState() => _TodosSectionState();
}

class _TodosSectionState extends State<_TodosSection> {
  bool _loading = true;
  String? _busyTodoId;
  List<AggregatedTodo> _todos = [];

  @override
  void initState() {
    super.initState();
    _load();
  }

  void _syncCount() {
    final pending = _todos.where((e) => !e.todo.done).length;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      widget.ctx.app.setPendingTodoCount(pending);
    });
  }

  Future<void> _load() async {
    try {
      final list = await loadAggregatedTodos(widget.ctx.app);
      if (!mounted) return;
      setState(() {
        _todos = list;
        _loading = false;
      });
      _syncCount();
    } catch (_) {
      if (!mounted) return;
      setState(() => _loading = false);
      _syncCount();
    }
  }

  Future<void> _toggle(AggregatedTodo item) async {
    final app = widget.ctx.app;
    if (_busyTodoId != null) return;
    setState(() => _busyTodoId = item.todo.id);
    try {
      final updated = await app.api.setGroupTodoDone(
        item.conversation.id,
        item.todo.id,
        !item.todo.done,
      );
      if (!mounted) return;
      setState(() {
        _todos = [
          for (final entry in _todos)
            if (entry.todo.id == item.todo.id)
              AggregatedTodo(todo: updated, conversation: entry.conversation)
            else
              entry,
        ];
      });
      _syncCount();
    } catch (e) {
      if (mounted) widget.ctx.toast(AppState.messageOf(e));
    } finally {
      if (mounted) setState(() => _busyTodoId = null);
    }
  }

  @override
  Widget build(BuildContext context) {
    final pending = _todos.where((e) => !e.todo.done).toList();
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          children: [
            const Padding(
              padding: EdgeInsets.only(left: 4),
              child: Text(
                '我的待办',
                style: TextStyle(
                  fontSize: 13,
                  fontWeight: FontWeight.w600,
                  color: AppColors.textSecondary,
                ),
              ),
            ),
            const Spacer(),
            if (_todos.isNotEmpty)
              TextButton(
                onPressed: () => Navigator.of(context).push(
                  MaterialPageRoute<void>(
                    builder: (_) => WorkbenchTodosPage(initialItems: _todos),
                  ),
                ),
                style: TextButton.styleFrom(
                  minimumSize: const Size(0, 30),
                  padding: const EdgeInsets.symmetric(horizontal: 8),
                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                ),
                child: const Text('查看全部', style: TextStyle(fontSize: 12.5)),
              ),
          ],
        ),
        const SizedBox(height: 2),
        if (_loading)
          const Padding(
            padding: EdgeInsets.symmetric(vertical: 18),
            child: Center(child: CircularProgressIndicator(strokeWidth: 2.5)),
          )
        else if (pending.isEmpty)
          Container(
            width: double.infinity,
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 14),
            decoration: BoxDecoration(
              color: AppColors.surface,
              borderRadius: BorderRadius.circular(AppRadius.lg),
              border: Border.all(color: AppColors.borderWeak),
            ),
            child: Row(
              children: [
                const Icon(Icons.task_alt_rounded, size: 19, color: AppColors.textQuaternary),
                const SizedBox(width: 9),
                Expanded(
                  child: Text(
                    _todos.isEmpty ? '还没有群待办，去群信息里创建一个吧' : '所有群待办都已完成',
                    style: const TextStyle(fontSize: 12.5, color: AppColors.textTertiary),
                  ),
                ),
              ],
            ),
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
                for (var i = 0; i < pending.length.clamp(0, 4); i++) ...[
                  if (i > 0) const Divider(height: 1, indent: 14),
                  InkWell(
                    onTap: () => Navigator.of(context).push(
                      MaterialPageRoute<void>(
                        builder: (_) => GroupInfoPage(
                          conversationId: pending[i].conversation.id,
                          initialTab: 1,
                        ),
                      ),
                    ),
                    child: Padding(
                      padding: const EdgeInsets.fromLTRB(4, 3, 12, 3),
                      child: Row(
                        children: [
                          Checkbox(
                            value: pending[i].todo.done,
                            shape: const CircleBorder(),
                            onChanged: _busyTodoId == pending[i].todo.id
                                ? null
                                : (_) => _toggle(pending[i]),
                          ),
                          Expanded(
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(
                                  pending[i].todo.text,
                                  maxLines: 2,
                                  overflow: TextOverflow.ellipsis,
                                  style: const TextStyle(fontSize: 13.5, color: AppColors.text2),
                                ),
                                const SizedBox(height: 2),
                                Text(
                                  pending[i].conversation.displayName,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: const TextStyle(fontSize: 11, color: AppColors.textTertiary),
                                ),
                              ],
                            ),
                          ),
                          const Icon(Icons.chevron_right_rounded,
                              size: 17, color: AppColors.textQuaternary),
                        ],
                      ),
                    ),
                  ),
                ],
              ],
            ),
          ),
      ],
    );
  }
}
