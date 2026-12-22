import 'package:flutter/material.dart';

import '../../app.dart';
import '../../core/models.dart';
import '../../state/app_state.dart';
import '../../theme/app_theme.dart';
import '../../widgets/app_empty.dart';
import '../groups/group_info_page.dart';

class AggregatedTodo {
  final GroupTodo todo;
  final Conversation conversation;

  const AggregatedTodo({required this.todo, required this.conversation});
}

/// 聚合当前用户所有群聊的待办（按未完成优先、创建时间倒序）。
Future<List<AggregatedTodo>> loadAggregatedTodos(AppState app) async {
  final groups = app.conversations.where((c) => c.isGroup).take(30).toList();
  final results = await Future.wait(
    groups.map((conv) async {
      try {
        final list = await app.api.getGroupTodos(conv.id);
        return [
          for (final todo in list) AggregatedTodo(todo: todo, conversation: conv),
        ];
      } catch (_) {
        return <AggregatedTodo>[];
      }
    }),
  );
  final all = results.expand((e) => e).toList();
  all.sort((a, b) {
    if (a.todo.done != b.todo.done) return a.todo.done ? 1 : -1;
    return (b.todo.createdAt?.millisecondsSinceEpoch ?? 0)
        .compareTo(a.todo.createdAt?.millisecondsSinceEpoch ?? 0);
  });
  return all;
}

class WorkbenchTodosPage extends StatefulWidget {
  final List<AggregatedTodo>? initialItems;

  const WorkbenchTodosPage({super.key, this.initialItems});

  @override
  State<WorkbenchTodosPage> createState() => _WorkbenchTodosPageState();
}

class _WorkbenchTodosPageState extends State<WorkbenchTodosPage> {
  AppState? _app;
  bool _loadedOnce = false;
  bool _loading = false;
  String? _error;
  String? _busyTodoId;
  List<AggregatedTodo> _items = [];
  String _filter = 'pending';

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _app = AppScope.of(context);
    if (!_loadedOnce) {
      _loadedOnce = true;
      if (widget.initialItems != null) {
        _items = widget.initialItems!;
        _loading = false;
      } else {
        WidgetsBinding.instance.addPostFrameCallback((_) => _reload());
      }
    }
  }

  Future<void> _reload() async {
    final app = _app;
    if (app == null) return;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final list = await loadAggregatedTodos(app);
      if (!mounted) return;
      setState(() {
        _items = list;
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

  Future<void> _toggle(AggregatedTodo item) async {
    final app = _app;
    if (app == null || _busyTodoId != null) return;
    setState(() => _busyTodoId = item.todo.id);
    try {
      final updated = await app.api.setGroupTodoDone(
        item.conversation.id,
        item.todo.id,
        !item.todo.done,
      );
      if (!mounted) return;
      setState(() {
        _items = [
          for (final entry in _items)
            if (entry.todo.id == item.todo.id)
              AggregatedTodo(todo: updated, conversation: entry.conversation)
            else
              entry,
        ];
        _items.sort((a, b) {
          if (a.todo.done != b.todo.done) return a.todo.done ? 1 : -1;
          return (b.todo.createdAt?.millisecondsSinceEpoch ?? 0)
              .compareTo(a.todo.createdAt?.millisecondsSinceEpoch ?? 0);
        });
      });
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(AppState.messageOf(e))),
        );
      }
    } finally {
      if (mounted) setState(() => _busyTodoId = null);
    }
  }

  @override
  Widget build(BuildContext context) {
    final visible = _filter == 'pending'
        ? _items.where((e) => !e.todo.done).toList()
        : _items;
    return Scaffold(
      appBar: AppBar(
        title: const Text('我的待办'),
        actions: [
          IconButton(
            tooltip: '刷新',
            onPressed: _loading ? null : _reload,
            icon: const Icon(Icons.refresh_rounded, size: 21),
          ),
          const SizedBox(width: 4),
        ],
      ),
      body: Column(
        children: [
          Container(
            color: AppColors.surface,
            padding: const EdgeInsets.fromLTRB(14, 2, 14, 10),
            child: Row(
              children: [
                _FilterPill(
                  label: '未完成',
                  selected: _filter == 'pending',
                  onTap: () => setState(() => _filter = 'pending'),
                ),
                const SizedBox(width: 8),
                _FilterPill(
                  label: '全部',
                  selected: _filter == 'all',
                  onTap: () => setState(() => _filter = 'all'),
                ),
                const Spacer(),
                Text(
                  '来自群聊的待办事项',
                  style: const TextStyle(fontSize: 11.5, color: AppColors.textQuaternary),
                ),
              ],
            ),
          ),
          if (_error != null && _items.isNotEmpty)
            AppErrorBanner(message: _error!, onRetry: _reload),
          Expanded(
            child: RefreshIndicator(
              onRefresh: _reload,
              child: _buildBody(visible),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildBody(List<AggregatedTodo> visible) {
    if (_loading && _items.isEmpty) {
      return const Center(child: CircularProgressIndicator(strokeWidth: 2.5));
    }
    if (visible.isEmpty) {
      return ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        children: [
          SizedBox(height: MediaQuery.of(context).size.height * 0.12),
          AppEmpty(
            icon: Icons.checklist_rounded,
            title: _filter == 'pending' ? '没有未完成的待办' : '还没有群待办',
            subtitle: '在群信息里可以把要跟进的事项记成待办',
            action: _error != null
                ? OutlinedButton(onPressed: _reload, child: const Text('重试'))
                : null,
          ),
        ],
      );
    }
    return ListView.separated(
      physics: const AlwaysScrollableScrollPhysics(),
      padding: const EdgeInsets.fromLTRB(14, 12, 14, 28),
      itemCount: visible.length,
      separatorBuilder: (_, _) => const SizedBox(height: 8),
      itemBuilder: (context, index) {
        final entry = visible[index];
        final busy = _busyTodoId == entry.todo.id;
        return Container(
          decoration: BoxDecoration(
            color: AppColors.surface,
            borderRadius: BorderRadius.circular(AppRadius.md),
            border: Border.all(color: AppColors.borderWeak),
          ),
          child: InkWell(
            borderRadius: BorderRadius.circular(AppRadius.md),
            onTap: () => Navigator.of(context).push(
              MaterialPageRoute<void>(
                builder: (_) => GroupInfoPage(
                  conversationId: entry.conversation.id,
                  initialTab: 1,
                ),
              ),
            ),
            child: Padding(
              padding: const EdgeInsets.fromLTRB(6, 5, 12, 5),
              child: Row(
                children: [
                  Checkbox(
                    value: entry.todo.done,
                    shape: const CircleBorder(),
                    onChanged: busy ? null : (_) => _toggle(entry),
                  ),
                  const SizedBox(width: 2),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          entry.todo.text,
                          style: TextStyle(
                            fontSize: 14,
                            height: 1.4,
                            color: entry.todo.done
                                ? AppColors.textQuaternary
                                : AppColors.text2,
                            decoration: entry.todo.done ? TextDecoration.lineThrough : null,
                          ),
                        ),
                        const SizedBox(height: 4),
                        Row(
                          children: [
                            const Icon(Icons.groups_2_outlined,
                                size: 13, color: AppColors.textQuaternary),
                            const SizedBox(width: 4),
                            Expanded(
                              child: Text(
                                entry.conversation.displayName,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: const TextStyle(
                                  fontSize: 11.5,
                                  color: AppColors.textTertiary,
                                ),
                              ),
                            ),
                            if (entry.todo.createdAt != null)
                              Text(
                                formatMessageTime(entry.todo.createdAt),
                                style: const TextStyle(
                                  fontSize: 11,
                                  color: AppColors.textQuaternary,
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
      },
    );
  }
}

class _FilterPill extends StatelessWidget {
  final String label;
  final bool selected;
  final VoidCallback onTap;

  const _FilterPill({required this.label, required this.selected, required this.onTap});

  @override
  Widget build(BuildContext context) {
    return InkWell(
      borderRadius: BorderRadius.circular(20),
      onTap: onTap,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 6),
        decoration: BoxDecoration(
          color: selected ? AppColors.accentSoft : AppColors.surfaceSubtle,
          borderRadius: BorderRadius.circular(20),
          border: Border.all(color: selected ? AppColors.accentBorder : AppColors.borderWeak),
        ),
        child: Text(
          label,
          style: TextStyle(
            fontSize: 13,
            fontWeight: selected ? FontWeight.w600 : FontWeight.w500,
            color: selected ? AppColors.accent : AppColors.textSecondary,
          ),
        ),
      ),
    );
  }
}
