import 'package:flutter/material.dart';

import '../../app.dart';
import '../../core/config.dart';
import '../../core/models.dart';
import '../../state/app_state.dart';
import '../../theme/app_theme.dart';
import '../../widgets/app_empty.dart';

class GroupInfoPage extends StatefulWidget {
  final String conversationId;
  final int initialTab;

  const GroupInfoPage({super.key, required this.conversationId, this.initialTab = 0});

  @override
  State<GroupInfoPage> createState() => _GroupInfoPageState();
}

class _GroupInfoPageState extends State<GroupInfoPage> with SingleTickerProviderStateMixin {
  late final TabController _tabController;

  List<GroupAnnouncement> _announcements = [];
  GroupCurrentAnnouncement? _current;
  bool _loadingAnnouncements = false;
  String? _announcementsError;

  List<GroupTodo> _todos = [];
  bool _loadingTodos = false;
  String? _todosError;
  bool _addingTodo = false;

  List<GroupFileItem> _files = [];
  bool _loadingFiles = false;
  String? _filesError;

  AppState? _app;
  bool _loaded = false;

  @override
  void initState() {
    super.initState();
    _tabController = TabController(length: 3, vsync: this, initialIndex: widget.initialTab.clamp(0, 2));
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _app = AppScope.of(context);
    if (!_loaded) {
      _loaded = true;
      _loadAnnouncements();
      _loadTodos();
      _loadFiles();
    }
  }

  @override
  void dispose() {
    _tabController.dispose();
    super.dispose();
  }

  Future<void> _loadAnnouncements() async {
    final app = _app;
    if (app == null) return;
    setState(() {
      _loadingAnnouncements = true;
      _announcementsError = null;
    });
    try {
      final data = await app.loadAnnouncements(widget.conversationId);
      if (!mounted) return;
      setState(() {
        _announcements = (data['announcements'] as List? ?? const []).cast<GroupAnnouncement>();
        _current = data['current'] is GroupCurrentAnnouncement
            ? data['current'] as GroupCurrentAnnouncement
            : null;
        _loadingAnnouncements = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _announcementsError = AppState.messageOf(e);
        _loadingAnnouncements = false;
      });
    }
  }

  Future<void> _confirmRead(GroupAnnouncement item) async {
    final app = _app;
    if (app == null) return;
    final ok = await app.markAnnouncementRead(widget.conversationId, item.id);
    if (!ok || !mounted) return;
    setState(() {
      _announcements = [
        for (final a in _announcements) if (a.id == item.id) a.markRead() else a,
      ];
      if (_current?.id == item.id) {
        _current = GroupCurrentAnnouncement(
          id: _current!.id,
          content: _current!.content,
          publishedAt: _current!.publishedAt,
          read: true,
        );
      }
    });
  }

  Future<void> _loadTodos() async {
    final app = _app;
    if (app == null) return;
    setState(() {
      _loadingTodos = true;
      _todosError = null;
    });
    try {
      final list = await app.loadGroupTodos(widget.conversationId);
      if (!mounted) return;
      setState(() {
        _todos = list;
        _loadingTodos = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _todosError = AppState.messageOf(e);
        _loadingTodos = false;
      });
    }
  }

  Future<void> _addTodo() async {
    final app = _app;
    if (app == null || _addingTodo) return;
    final controller = TextEditingController();
    final text = await showDialog<String>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('新建群待办'),
        content: TextField(
          controller: controller,
          autofocus: true,
          maxLength: 500,
          maxLines: 3,
          minLines: 1,
          decoration: const InputDecoration(
            hintText: '输入待办内容',
            counterText: '',
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () => Navigator.of(ctx).pop(controller.text.trim()),
            child: const Text('创建'),
          ),
        ],
      ),
    );
    controller.dispose();
    if (text == null || text.isEmpty || !mounted) return;
    setState(() => _addingTodo = true);
    try {
      final todo = await app.api.createGroupTodo(widget.conversationId, text);
      if (!mounted) return;
      setState(() {
        _todos = [todo, ..._todos];
        _addingTodo = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() => _addingTodo = false);
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(AppState.messageOf(e))),
      );
    }
  }

  Future<void> _toggleTodo(GroupTodo todo) async {
    final app = _app;
    if (app == null) return;
    try {
      final updated =
          await app.api.setGroupTodoDone(widget.conversationId, todo.id, !todo.done);
      if (!mounted) return;
      setState(() {
        _todos = [for (final t in _todos) if (t.id == todo.id) updated else t];
        _todos.sort((a, b) {
          if (a.done != b.done) return a.done ? 1 : -1;
          return (b.createdAt?.millisecondsSinceEpoch ?? 0)
              .compareTo(a.createdAt?.millisecondsSinceEpoch ?? 0);
        });
      });
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(AppState.messageOf(e))),
        );
      }
    }
  }

  Future<void> _deleteTodo(GroupTodo todo) async {
    final app = _app;
    if (app == null) return;
    try {
      await app.api.deleteGroupTodo(widget.conversationId, todo.id);
      if (!mounted) return;
      setState(() => _todos = _todos.where((t) => t.id != todo.id).toList());
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(AppState.messageOf(e))),
        );
      }
    }
  }

  Future<void> _loadFiles() async {
    final app = _app;
    if (app == null) return;
    setState(() {
      _loadingFiles = true;
      _filesError = null;
    });
    try {
      final list = await app.loadGroupFiles(widget.conversationId);
      if (!mounted) return;
      setState(() {
        _files = list;
        _loadingFiles = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _filesError = AppState.messageOf(e);
        _loadingFiles = false;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final app = _app;
    final conv = app?.conversationById(widget.conversationId);
    return Scaffold(
      appBar: AppBar(
        title: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            const Text('群信息', style: TextStyle(fontSize: 17, fontWeight: FontWeight.w700)),
            Text(
              conv?.displayName ?? '群聊',
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: const TextStyle(fontSize: 11.5, fontWeight: FontWeight.w400, color: AppColors.textTertiary),
            ),
          ],
        ),
        bottom: TabBar(
          controller: _tabController,
          labelColor: AppColors.accent,
          unselectedLabelColor: AppColors.textTertiary,
          indicatorColor: AppColors.accent,
          indicatorSize: TabBarIndicatorSize.label,
          labelStyle: const TextStyle(fontSize: 14, fontWeight: FontWeight.w600),
          unselectedLabelStyle: const TextStyle(fontSize: 14, fontWeight: FontWeight.w500),
          tabs: [
            Tab(text: '公告${_announcements.where((a) => !a.read && a.status == 'published').isNotEmpty ? " ●" : ""}'),
            const Tab(text: '群待办'),
            const Tab(text: '群文件'),
          ],
        ),
      ),
      body: TabBarView(
        controller: _tabController,
        children: [
          _buildAnnouncements(),
          _buildTodos(),
          _buildFiles(),
        ],
      ),
    );
  }

  Widget _buildAnnouncements() {
    if (_loadingAnnouncements && _announcements.isEmpty) {
      return const Center(child: CircularProgressIndicator(strokeWidth: 2.5));
    }
    if (_announcementsError != null && _announcements.isEmpty) {
      return ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        children: [
          const SizedBox(height: 60),
          AppErrorBanner(message: _announcementsError!, onRetry: _loadAnnouncements),
        ],
      );
    }
    if (_announcements.isEmpty) {
      return RefreshIndicator(
        onRefresh: _loadAnnouncements,
        child: ListView(
          physics: const AlwaysScrollableScrollPhysics(),
          children: const [
            SizedBox(height: 120),
            AppEmpty(
              icon: Icons.campaign_outlined,
              title: '暂无公告',
              subtitle: '群主或管理员发布的公告会显示在这里',
            ),
          ],
        ),
      );
    }
    return RefreshIndicator(
      onRefresh: _loadAnnouncements,
      child: ListView.separated(
        physics: const AlwaysScrollableScrollPhysics(),
        padding: const EdgeInsets.fromLTRB(14, 12, 14, 24),
        itemCount: _announcements.length,
        separatorBuilder: (_, _) => const SizedBox(height: 10),
        itemBuilder: (context, index) {
          final a = _announcements[index];
          final isCurrent = _current?.id == a.id;
          return Container(
            padding: const EdgeInsets.all(14),
            decoration: BoxDecoration(
              color: AppColors.surface,
              borderRadius: BorderRadius.circular(AppRadius.lg),
              border: Border.all(
                color: isCurrent ? AppColors.accentBorder : AppColors.borderWeak,
              ),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    if (a.pinned)
                      Container(
                        margin: const EdgeInsets.only(right: 6),
                        padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                        decoration: BoxDecoration(
                          color: AppColors.warningSoft,
                          borderRadius: BorderRadius.circular(6),
                        ),
                        child: const Text(
                          '置顶',
                          style: TextStyle(fontSize: 10, color: AppColors.warning, fontWeight: FontWeight.w600),
                        ),
                      ),
                    if (a.status != 'published')
                      Container(
                        margin: const EdgeInsets.only(right: 6),
                        padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
                        decoration: BoxDecoration(
                          color: AppColors.surfaceSubtle,
                          borderRadius: BorderRadius.circular(6),
                        ),
                        child: Text(
                          a.statusLabel,
                          style: const TextStyle(fontSize: 10, color: AppColors.textTertiary),
                        ),
                      ),
                    Text(
                      formatMessageTime(a.publishedAt ?? a.publishAt),
                      style: const TextStyle(fontSize: 11.5, color: AppColors.textQuaternary),
                    ),
                    const Spacer(),
                    if (a.status == 'published')
                      a.read
                          ? const Row(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                Icon(Icons.check_circle_rounded, size: 14, color: AppColors.success),
                                SizedBox(width: 3),
                                Text('已读', style: TextStyle(fontSize: 11.5, color: AppColors.success)),
                              ],
                            )
                          : TextButton(
                              onPressed: () => _confirmRead(a),
                              style: TextButton.styleFrom(
                                minimumSize: const Size(0, 30),
                                padding: const EdgeInsets.symmetric(horizontal: 8),
                                tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                              ),
                              child: const Text('已读确认', style: TextStyle(fontSize: 12)),
                            ),
                  ],
                ),
                const SizedBox(height: 8),
                Text(
                  a.content,
                  style: const TextStyle(fontSize: 14, height: 1.55, color: AppColors.text2),
                ),
              ],
            ),
          );
        },
      ),
    );
  }

  Widget _buildTodos() {
    if (_loadingTodos && _todos.isEmpty) {
      return const Center(child: CircularProgressIndicator(strokeWidth: 2.5));
    }
    if (_todosError != null && _todos.isEmpty) {
      return ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        children: [
          const SizedBox(height: 60),
          AppErrorBanner(message: _todosError!, onRetry: _loadTodos),
        ],
      );
    }
    return Scaffold(
      backgroundColor: Colors.transparent,
      floatingActionButton: FloatingActionButton.extended(
        heroTag: 'add-todo',
        backgroundColor: AppColors.accent,
        foregroundColor: Colors.white,
        elevation: 2,
        onPressed: _addingTodo ? null : _addTodo,
        icon: const Icon(Icons.add_task_rounded, size: 19),
        label: Text(_addingTodo ? '创建中…' : '新建待办'),
      ),
      body: _todos.isEmpty
          ? RefreshIndicator(
              onRefresh: _loadTodos,
              child: ListView(
                physics: const AlwaysScrollableScrollPhysics(),
                children: const [
                  SizedBox(height: 120),
                  AppEmpty(
                    icon: Icons.checklist_rounded,
                    title: '暂无群待办',
                    subtitle: '把群里要跟进的事项记下来，避免遗漏',
                  ),
                ],
              ),
            )
          : RefreshIndicator(
              onRefresh: _loadTodos,
              child: ListView.separated(
                physics: const AlwaysScrollableScrollPhysics(),
                padding: const EdgeInsets.fromLTRB(14, 12, 14, 96),
                itemCount: _todos.length,
                separatorBuilder: (_, _) => const SizedBox(height: 8),
                itemBuilder: (context, index) {
                  final todo = _todos[index];
                  return Container(
                    padding: const EdgeInsets.fromLTRB(6, 4, 6, 4),
                    decoration: BoxDecoration(
                      color: AppColors.surface,
                      borderRadius: BorderRadius.circular(AppRadius.md),
                      border: Border.all(color: AppColors.borderWeak),
                    ),
                    child: Row(
                      children: [
                        Checkbox(
                          value: todo.done,
                          shape: const CircleBorder(),
                          onChanged: (_) => _toggleTodo(todo),
                        ),
                        Expanded(
                          child: Text(
                            todo.text,
                            style: TextStyle(
                              fontSize: 14,
                              color: todo.done ? AppColors.textQuaternary : AppColors.text2,
                              decoration: todo.done ? TextDecoration.lineThrough : null,
                            ),
                          ),
                        ),
                        IconButton(
                          tooltip: '删除待办',
                          onPressed: () => _deleteTodo(todo),
                          icon: const Icon(Icons.close_rounded, size: 18, color: AppColors.textQuaternary),
                        ),
                      ],
                    ),
                  );
                },
              ),
            ),
    );
  }

  Widget _buildFiles() {
    if (_loadingFiles && _files.isEmpty) {
      return const Center(child: CircularProgressIndicator(strokeWidth: 2.5));
    }
    if (_filesError != null && _files.isEmpty) {
      return ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        children: [
          const SizedBox(height: 60),
          AppErrorBanner(message: _filesError!, onRetry: _loadFiles),
        ],
      );
    }
    if (_files.isEmpty) {
      return RefreshIndicator(
        onRefresh: _loadFiles,
        child: ListView(
          physics: const AlwaysScrollableScrollPhysics(),
          children: const [
            SizedBox(height: 120),
            AppEmpty(
              icon: Icons.folder_open_rounded,
              title: '暂无群文件',
              subtitle: '群聊中发送的文件会汇总在这里',
            ),
          ],
        ),
      );
    }
    return RefreshIndicator(
      onRefresh: _loadFiles,
      child: ListView.separated(
        physics: const AlwaysScrollableScrollPhysics(),
        padding: const EdgeInsets.symmetric(vertical: 6),
        itemCount: _files.length,
        separatorBuilder: (_, _) => const Divider(height: 1, indent: 66),
        itemBuilder: (context, index) {
          final file = _files[index];
          final isImage = file.kind == 'image';
          return ListTile(
            contentPadding: const EdgeInsets.symmetric(horizontal: 14, vertical: 3),
            leading: isImage
                ? ClipRRect(
                    borderRadius: BorderRadius.circular(10),
                    child: Image.network(
                      AppConfig.apiUrl('/api/attachments/${file.attachmentId}?preview=1'),
                      headers: AppScope.of(context).api.attachmentHeaders(),
                      width: 42,
                      height: 42,
                      fit: BoxFit.cover,
                      errorBuilder: (_, _, _) => Container(
                        width: 42,
                        height: 42,
                        decoration: BoxDecoration(
                          color: AppColors.accentSoft,
                          borderRadius: BorderRadius.circular(10),
                        ),
                        child: const Icon(Icons.image_outlined, color: AppColors.accent, size: 20),
                      ),
                    ),
                  )
                : Container(
                    width: 42,
                    height: 42,
                    decoration: BoxDecoration(
                      color: AppColors.accentSoft,
                      borderRadius: BorderRadius.circular(10),
                    ),
                    child: const Icon(Icons.insert_drive_file_outlined, color: AppColors.accent, size: 21),
                  ),
            title: Text(file.name, maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 14)),
            subtitle: Text(
              '${formatFileSize(file.size)}${file.uploaderName.isEmpty ? '' : ' · ${file.uploaderName}'}',
              style: const TextStyle(fontSize: 11.5, color: AppColors.textTertiary),
            ),
            trailing: Text(
              formatMessageTime(file.createdAt),
              style: const TextStyle(fontSize: 11, color: AppColors.textQuaternary),
            ),
          );
        },
      ),
    );
  }
}
