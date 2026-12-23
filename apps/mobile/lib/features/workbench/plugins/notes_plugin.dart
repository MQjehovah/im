import 'package:flutter/material.dart';

import '../../../state/app_state.dart';
import '../../../theme/app_theme.dart';
import '../../notes/note_editor_page.dart';
import '../../notes/notes_page.dart';
import '../workbench_plugin.dart';

/// 工作台「笔记」插件：展示最近访问 / 最新 RAG 笔记，支持新建与进入完整列表。
class NotesPlugin extends WorkbenchPlugin {
  @override
  String get id => 'core.notes';

  @override
  String get name => '笔记';

  @override
  int get order => 25;

  @override
  Widget build(BuildContext context, WorkbenchContext ctx) {
    return _NotesSection(key: ValueKey('notes-${ctx.refreshTick}'), ctx: ctx);
  }
}

class _NotesSection extends StatefulWidget {
  final WorkbenchContext ctx;

  const _NotesSection({super.key, required this.ctx});

  @override
  State<_NotesSection> createState() => _NotesSectionState();
}

class _NotesSectionState extends State<_NotesSection> {
  bool _loading = true;
  String? _error;
  List<({String id, String title, String icon})> _items = [];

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
    final api = widget.ctx.app.api;
    try {
      var recent = await api.listRecentNotes(limit: 3);
      if (recent.isEmpty) {
        recent = await api.listNotes(pageSize: 3);
      }
      if (!mounted) return;
      setState(() {
        _items = [
          for (final item in recent.take(3))
            (id: item.id, title: item.title, icon: item.icon),
        ];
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

  Future<void> _open(String id) async {
    final changed = await Navigator.of(context).push<bool>(
      MaterialPageRoute<bool>(builder: (_) => NoteEditorPage(noteId: id)),
    );
    if (changed == true) await _load();
  }

  Future<void> _create() async {
    final changed = await Navigator.of(context).push<bool>(
      MaterialPageRoute<bool>(builder: (_) => const NoteEditorPage()),
    );
    if (changed == true) await _load();
  }

  Future<void> _openAll() async {
    await Navigator.of(
      context,
    ).push<void>(MaterialPageRoute<void>(builder: (_) => const NotesPage()));
    await _load();
  }

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          children: [
            const Padding(
              padding: EdgeInsets.only(left: 4),
              child: Text(
                '笔记',
                style: TextStyle(
                  fontSize: 13,
                  fontWeight: FontWeight.w600,
                  color: AppColors.textSecondary,
                ),
              ),
            ),
            const Spacer(),
            IconButton(
              tooltip: '新建笔记',
              onPressed: _create,
              visualDensity: VisualDensity.compact,
              icon: const Icon(
                Icons.add_rounded,
                size: 19,
                color: AppColors.textTertiary,
              ),
            ),
            TextButton(
              onPressed: _openAll,
              style: TextButton.styleFrom(
                minimumSize: const Size(0, 30),
                padding: const EdgeInsets.symmetric(horizontal: 8),
                tapTargetSize: MaterialTapTargetSize.shrinkWrap,
              ),
              child: const Text('全部', style: TextStyle(fontSize: 12.5)),
            ),
          ],
        ),
        const SizedBox(height: 2),
        _Card(
          child: _loading
              ? const Padding(
                  padding: EdgeInsets.symmetric(vertical: 18),
                  child: Center(
                    child: CircularProgressIndicator(strokeWidth: 2.5),
                  ),
                )
              : _error != null
              ? _InfoRow(
                  icon: Icons.cloud_off_rounded,
                  text: '笔记加载失败：$_error',
                  action: TextButton(onPressed: _load, child: const Text('重试')),
                )
              : _items.isEmpty
              ? _InfoRow(
                  icon: Icons.edit_note_rounded,
                  text: '还没有笔记，记录第一条想法吧',
                  action: TextButton(
                    onPressed: _create,
                    child: const Text('新建'),
                  ),
                )
              : Column(
                  children: [
                    for (var i = 0; i < _items.length; i++) ...[
                      if (i > 0) const Divider(height: 1, indent: 48),
                      InkWell(
                        onTap: () => _open(_items[i].id),
                        child: Padding(
                          padding: const EdgeInsets.fromLTRB(12, 9, 10, 9),
                          child: Row(
                            children: [
                              Container(
                                width: 30,
                                height: 30,
                                alignment: Alignment.center,
                                decoration: BoxDecoration(
                                  color: AppColors.accentSoft,
                                  borderRadius: BorderRadius.circular(8),
                                ),
                                child: Text(
                                  _items[i].icon.isEmpty
                                      ? '📄'
                                      : _items[i].icon,
                                  style: const TextStyle(fontSize: 14),
                                ),
                              ),
                              const SizedBox(width: 10),
                              Expanded(
                                child: Text(
                                  _items[i].title,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: const TextStyle(
                                    fontSize: 13.5,
                                    fontWeight: FontWeight.w500,
                                    color: AppColors.text,
                                  ),
                                ),
                              ),
                              const Icon(
                                Icons.chevron_right_rounded,
                                size: 17,
                                color: AppColors.textQuaternary,
                              ),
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

class _Card extends StatelessWidget {
  final Widget child;
  const _Card({required this.child});

  @override
  Widget build(BuildContext context) {
    return Container(
      width: double.infinity,
      decoration: BoxDecoration(
        color: AppColors.surface,
        borderRadius: BorderRadius.circular(AppRadius.lg),
        border: Border.all(color: AppColors.borderWeak),
      ),
      clipBehavior: Clip.antiAlias,
      child: child,
    );
  }
}

class _InfoRow extends StatelessWidget {
  final IconData icon;
  final String text;
  final Widget? action;

  const _InfoRow({required this.icon, required this.text, this.action});

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 13, vertical: 12),
      child: Row(
        children: [
          Icon(icon, size: 18, color: AppColors.textQuaternary),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              text,
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: const TextStyle(
                fontSize: 12.5,
                color: AppColors.textTertiary,
              ),
            ),
          ),
          ?action,
        ],
      ),
    );
  }
}
