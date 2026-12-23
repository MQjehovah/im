import 'dart:async';

import 'package:flutter/material.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../app.dart';
import '../../core/config.dart';
import '../../core/models.dart';
import '../../core/note_models.dart';
import '../../state/app_state.dart';
import '../../theme/app_theme.dart';
import '../../widgets/app_empty.dart';
import 'note_editor_page.dart';

/// 工作台「笔记」：复用 RAG 现有笔记接口（笔记本 / 笔记列表 / 语义搜索 / 编辑）。
class NotesPage extends StatefulWidget {
  const NotesPage({super.key});

  @override
  State<NotesPage> createState() => _NotesPageState();
}

class _NotesPageState extends State<NotesPage> {
  final TextEditingController _searchController = TextEditingController();

  AppState? _app;
  bool _loadedOnce = false;
  bool _loading = false;
  bool _searching = false;
  String? _error;
  String? _searchError;
  String? _notebookFilter;
  List<RagNotebook> _notebooks = [];
  List<RagNoteSummary> _notes = [];
  List<RagNoteSummary> _recent = [];
  List<RagSearchHit>? _searchHits;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _app = AppScope.of(context);
    if (!_loadedOnce) {
      _loadedOnce = true;
      WidgetsBinding.instance.addPostFrameCallback((_) => _reload());
    }
  }

  @override
  void dispose() {
    _searchController.dispose();
    super.dispose();
  }

  String _messageOf(Object error) => AppState.messageOf(error);

  Future<void> _reload() async {
    final app = _app;
    if (app == null) return;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final results = await Future.wait([
        app.api.listNotebooks(),
        app.api.listNotes(pageSize: 100),
        app.api.listRecentNotes(limit: 8),
      ]);
      if (!mounted) return;
      setState(() {
        _notebooks = results[0] as List<RagNotebook>;
        _notes = results[1] as List<RagNoteSummary>;
        _recent = results[2] as List<RagNoteSummary>;
        _loading = false;
        final selected = _notebookFilter;
        if (selected != null && !_notebooks.any((n) => n.id == selected)) {
          _notebookFilter = null;
        }
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = _messageOf(e);
        _loading = false;
      });
    }
  }

  Future<void> _semanticSearch() async {
    final app = _app;
    final query = _searchController.text.trim();
    if (app == null) return;
    if (query.isEmpty) {
      setState(() {
        _searchHits = null;
        _searchError = null;
      });
      return;
    }
    setState(() {
      _searching = true;
      _searchError = null;
    });
    try {
      final hits = await app.api.searchNotes(query, topK: 20);
      if (!mounted) return;
      setState(() {
        _searchHits = hits;
        _searching = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _searchError = _messageOf(e);
        _searching = false;
      });
    }
  }

  void _clearSearch() {
    _searchController.clear();
    setState(() {
      _searchHits = null;
      _searchError = null;
    });
  }

  Future<void> _openNote(String id) async {
    final app = _app;
    if (app == null) return;
    final changed = await Navigator.of(context).push<bool>(
      MaterialPageRoute<bool>(
        builder: (_) => NoteEditorPage(noteId: id, notebooks: _notebooks),
      ),
    );
    if (changed == true) unawaited(_reload());
  }

  Future<void> _createNote() async {
    final changed = await Navigator.of(context).push<bool>(
      MaterialPageRoute<bool>(
        builder: (_) => NoteEditorPage(
          initialNotebookId: _notebookFilter,
          notebooks: _notebooks,
        ),
      ),
    );
    if (changed == true) unawaited(_reload());
  }

  Future<void> _openRagWeb() async {
    final url = AppConfig.platformUrl('/rag/notes');
    try {
      final ok = await launchUrl(
        Uri.parse(url),
        mode: LaunchMode.externalApplication,
      );
      if (!ok && mounted) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text('无法打开链接：$url')));
      }
    } catch (_) {
      if (mounted) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text('无法打开链接：$url')));
      }
    }
  }

  String _notebookName(String id) {
    for (final notebook in _notebooks) {
      if (notebook.id == id) return notebook.name;
    }
    return '未分类';
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(
        title: const Text('笔记'),
        actions: [
          IconButton(
            tooltip: '在 RAG 中打开',
            onPressed: _openRagWeb,
            icon: const Icon(Icons.open_in_new_rounded, size: 20),
          ),
          IconButton(
            tooltip: '刷新',
            onPressed: _loading ? null : _reload,
            icon: const Icon(Icons.refresh_rounded, size: 21),
          ),
          const SizedBox(width: 4),
        ],
      ),
      floatingActionButton: FloatingActionButton.extended(
        onPressed: _createNote,
        backgroundColor: AppColors.accent,
        foregroundColor: Colors.white,
        elevation: 2,
        icon: const Icon(Icons.add_rounded, size: 20),
        label: const Text(
          '新建笔记',
          style: TextStyle(fontWeight: FontWeight.w600),
        ),
      ),
      body: Column(
        children: [
          Container(
            decoration: const BoxDecoration(
              color: AppColors.surface,
              border: Border(
                bottom: BorderSide(color: AppColors.borderWeak, width: 0.6),
              ),
            ),
            padding: const EdgeInsets.fromLTRB(14, 10, 14, 8),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                TextField(
                  controller: _searchController,
                  textInputAction: TextInputAction.search,
                  onSubmitted: (_) => _semanticSearch(),
                  onChanged: (_) => setState(() {
                    if (_searchController.text.trim().isEmpty) {
                      _searchHits = null;
                      _searchError = null;
                    }
                  }),
                  decoration: InputDecoration(
                    hintText: '筛选笔记标题，回车进行语义搜索',
                    prefixIcon: const Icon(Icons.search_rounded, size: 19),
                    suffixIcon: _searchController.text.isEmpty
                        ? IconButton(
                            tooltip: '语义搜索',
                            onPressed: _searching ? null : _semanticSearch,
                            icon: _searching
                                ? const SizedBox(
                                    width: 16,
                                    height: 16,
                                    child: CircularProgressIndicator(
                                      strokeWidth: 2,
                                    ),
                                  )
                                : const Icon(
                                    Icons.auto_awesome_rounded,
                                    size: 18,
                                  ),
                          )
                        : IconButton(
                            tooltip: '清除',
                            onPressed: _clearSearch,
                            icon: const Icon(Icons.close_rounded, size: 18),
                          ),
                    contentPadding: const EdgeInsets.symmetric(
                      horizontal: 12,
                      vertical: 8,
                    ),
                  ),
                ),
                if (_notebooks.isNotEmpty) ...[
                  const SizedBox(height: 8),
                  SizedBox(
                    height: 30,
                    child: ListView(
                      scrollDirection: Axis.horizontal,
                      children: [
                        _FilterChip(
                          label: '全部',
                          selected: _notebookFilter == null,
                          onTap: () => setState(() => _notebookFilter = null),
                        ),
                        for (final notebook in _notebooks)
                          _FilterChip(
                            label: '${notebook.icon} ${notebook.name}'.trim(),
                            selected: _notebookFilter == notebook.id,
                            onTap: () =>
                                setState(() => _notebookFilter = notebook.id),
                          ),
                      ],
                    ),
                  ),
                ],
              ],
            ),
          ),
          Expanded(child: _buildBody()),
        ],
      ),
    );
  }

  Widget _buildBody() {
    if (_loading && _notes.isEmpty && _error == null) {
      return const Center(child: CircularProgressIndicator(strokeWidth: 2.5));
    }
    if (_error != null && _notes.isEmpty) {
      return ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        children: [
          AppEmpty(
            icon: Icons.cloud_off_rounded,
            title: '笔记加载失败',
            subtitle: _error,
            action: Wrap(
              spacing: 10,
              alignment: WrapAlignment.center,
              children: [
                OutlinedButton(
                  onPressed: _loading ? null : _reload,
                  child: const Text('重试'),
                ),
                FilledButton(
                  onPressed: _openRagWeb,
                  child: const Text('在 RAG 中打开'),
                ),
              ],
            ),
          ),
        ],
      );
    }
    final query = _searchController.text.trim();
    final searching = query.isNotEmpty && _searchHits != null;
    if (searching) {
      return _buildSearchResults(query);
    }
    final keyword = query.toLowerCase();
    final visible =
        _notes.where((note) {
          if (_notebookFilter != null && note.notebookId != _notebookFilter) {
            return false;
          }
          if (keyword.isNotEmpty &&
              !note.title.toLowerCase().contains(keyword)) {
            return false;
          }
          return true;
        }).toList()..sort((a, b) {
          final at = a.updatedAt?.millisecondsSinceEpoch ?? 0;
          final bt = b.updatedAt?.millisecondsSinceEpoch ?? 0;
          return bt.compareTo(at);
        });
    final showRecent =
        _notebookFilter == null && keyword.isEmpty && _recent.isNotEmpty;
    return RefreshIndicator(
      onRefresh: _reload,
      child: ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        padding: const EdgeInsets.fromLTRB(14, 12, 14, 96),
        children: [
          if (_error != null) ...[
            AppErrorBanner(message: _error!, onRetry: _reload),
            const SizedBox(height: 8),
          ],
          if (showRecent) ...[
            const _SectionLabel(title: '最近访问'),
            SizedBox(
              height: 34,
              child: ListView.separated(
                scrollDirection: Axis.horizontal,
                itemCount: _recent.length,
                separatorBuilder: (_, _) => const SizedBox(width: 8),
                itemBuilder: (context, index) {
                  final item = _recent[index];
                  return InkWell(
                    borderRadius: BorderRadius.circular(20),
                    onTap: () => _openNote(item.id),
                    child: Container(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 12,
                        vertical: 7,
                      ),
                      decoration: BoxDecoration(
                        color: AppColors.surface,
                        borderRadius: BorderRadius.circular(20),
                        border: Border.all(color: AppColors.borderWeak),
                      ),
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Text(
                            item.icon.isEmpty ? '📄' : item.icon,
                            style: const TextStyle(fontSize: 13),
                          ),
                          const SizedBox(width: 6),
                          ConstrainedBox(
                            constraints: const BoxConstraints(maxWidth: 150),
                            child: Text(
                              item.title,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: const TextStyle(
                                fontSize: 12.5,
                                color: AppColors.text2,
                              ),
                            ),
                          ),
                        ],
                      ),
                    ),
                  );
                },
              ),
            ),
            const SizedBox(height: 16),
          ],
          _SectionLabel(title: '全部笔记（${visible.length}）'),
          if (visible.isEmpty)
            AppEmpty(
              icon: Icons.edit_note_rounded,
              title: keyword.isNotEmpty || _notebookFilter != null
                  ? '没有匹配的笔记'
                  : '还没有笔记',
              subtitle: '点击右下角「新建笔记」记录内容，保存后自动同步到 RAG 知识库',
              action: keyword.isEmpty
                  ? FilledButton.icon(
                      onPressed: _createNote,
                      icon: const Icon(Icons.add_rounded, size: 18),
                      label: const Text('新建笔记'),
                    )
                  : null,
            )
          else
            for (var i = 0; i < visible.length; i++) ...[
              if (i > 0) const SizedBox(height: 8),
              _NoteTile(
                note: visible[i],
                notebookName: _notebookName(visible[i].notebookId),
                onTap: () => _openNote(visible[i].id),
              ),
            ],
        ],
      ),
    );
  }

  Widget _buildSearchResults(String query) {
    if (_searching && _searchHits == null) {
      return const Center(child: CircularProgressIndicator(strokeWidth: 2.5));
    }
    if (_searchError != null) {
      return ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        children: [
          AppEmpty(
            icon: Icons.cloud_off_rounded,
            title: '语义搜索失败',
            subtitle: _searchError,
            action: OutlinedButton(
              onPressed: _semanticSearch,
              child: const Text('重试'),
            ),
          ),
        ],
      );
    }
    final hits = _searchHits ?? const <RagSearchHit>[];
    return ListView(
      physics: const AlwaysScrollableScrollPhysics(),
      padding: const EdgeInsets.fromLTRB(14, 12, 14, 96),
      children: [
        Row(
          children: [
            _SectionLabel(title: '语义搜索结果 · “$query”'),
            if (_searching)
              const Padding(
                padding: EdgeInsets.only(left: 8, bottom: 8),
                child: SizedBox(
                  width: 13,
                  height: 13,
                  child: CircularProgressIndicator(strokeWidth: 2),
                ),
              ),
          ],
        ),
        if (hits.isEmpty)
          AppEmpty(
            icon: Icons.search_off_rounded,
            title: '没有找到相关内容',
            subtitle: '换个关键词，或打开 RAG 网页端进行完整检索',
            action: OutlinedButton(
              onPressed: _clearSearch,
              child: const Text('返回全部笔记'),
            ),
          )
        else
          for (var i = 0; i < hits.length; i++) ...[
            if (i > 0) const SizedBox(height: 8),
            _SearchHitTile(hit: hits[i], onTap: () => _openNote(hits[i].id)),
          ],
      ],
    );
  }
}

class _SectionLabel extends StatelessWidget {
  final String title;
  const _SectionLabel({required this.title});

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.only(left: 4, bottom: 8),
      child: Text(
        title,
        style: const TextStyle(
          fontSize: 13,
          fontWeight: FontWeight.w600,
          color: AppColors.textSecondary,
        ),
      ),
    );
  }
}

class _FilterChip extends StatelessWidget {
  final String label;
  final bool selected;
  final VoidCallback onTap;

  const _FilterChip({
    required this.label,
    required this.selected,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.only(right: 8),
      child: InkWell(
        borderRadius: BorderRadius.circular(16),
        onTap: onTap,
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 5),
          decoration: BoxDecoration(
            color: selected ? AppColors.accentSoft : AppColors.surfaceSubtle,
            borderRadius: BorderRadius.circular(16),
            border: Border.all(
              color: selected ? AppColors.accentBorder : AppColors.borderWeak,
            ),
          ),
          child: Text(
            label,
            style: TextStyle(
              fontSize: 12,
              fontWeight: selected ? FontWeight.w600 : FontWeight.w500,
              color: selected ? AppColors.accent : AppColors.textSecondary,
            ),
          ),
        ),
      ),
    );
  }
}

class _NoteTile extends StatelessWidget {
  final RagNoteSummary note;
  final String notebookName;
  final VoidCallback onTap;

  const _NoteTile({
    required this.note,
    required this.notebookName,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    return Material(
      color: AppColors.surface,
      borderRadius: BorderRadius.circular(AppRadius.md),
      child: InkWell(
        borderRadius: BorderRadius.circular(AppRadius.md),
        onTap: onTap,
        child: Container(
          padding: const EdgeInsets.fromLTRB(14, 12, 10, 12),
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(AppRadius.md),
            border: Border.all(color: AppColors.borderWeak),
          ),
          child: Row(
            children: [
              Container(
                width: 38,
                height: 38,
                alignment: Alignment.center,
                decoration: BoxDecoration(
                  color: AppColors.accentSoft,
                  borderRadius: BorderRadius.circular(10),
                ),
                child: Text(
                  note.icon.isEmpty ? '📄' : note.icon,
                  style: const TextStyle(fontSize: 18),
                ),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      note.title,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        fontSize: 14.5,
                        fontWeight: FontWeight.w600,
                        color: AppColors.text,
                      ),
                    ),
                    const SizedBox(height: 4),
                    Row(
                      children: [
                        const Icon(
                          Icons.folder_outlined,
                          size: 12,
                          color: AppColors.textQuaternary,
                        ),
                        const SizedBox(width: 4),
                        Flexible(
                          child: Text(
                            notebookName,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(
                              fontSize: 11.5,
                              color: AppColors.textTertiary,
                            ),
                          ),
                        ),
                        const SizedBox(width: 8),
                        Text(
                          formatConversationTime(
                            note.updatedAt ?? note.createdAt,
                          ),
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
              const Icon(
                Icons.chevron_right_rounded,
                size: 19,
                color: AppColors.textQuaternary,
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _SearchHitTile extends StatelessWidget {
  final RagSearchHit hit;
  final VoidCallback onTap;

  const _SearchHitTile({required this.hit, required this.onTap});

  @override
  Widget build(BuildContext context) {
    return Material(
      color: AppColors.surface,
      borderRadius: BorderRadius.circular(AppRadius.md),
      child: InkWell(
        borderRadius: BorderRadius.circular(AppRadius.md),
        onTap: onTap,
        child: Container(
          padding: const EdgeInsets.fromLTRB(14, 12, 12, 12),
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(AppRadius.md),
            border: Border.all(color: AppColors.borderWeak),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  Expanded(
                    child: Text(
                      hit.title,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        fontSize: 14,
                        fontWeight: FontWeight.w600,
                        color: AppColors.text,
                      ),
                    ),
                  ),
                  if (hit.source.isNotEmpty)
                    Container(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 6,
                        vertical: 2,
                      ),
                      decoration: BoxDecoration(
                        color: AppColors.accentSoft,
                        borderRadius: BorderRadius.circular(6),
                      ),
                      child: Text(
                        hit.source,
                        style: const TextStyle(
                          fontSize: 10,
                          fontWeight: FontWeight.w700,
                          color: AppColors.accent,
                        ),
                      ),
                    ),
                ],
              ),
              if (hit.content.trim().isNotEmpty) ...[
                const SizedBox(height: 6),
                Text(
                  hit.content.trim(),
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(
                    fontSize: 12.5,
                    height: 1.5,
                    color: AppColors.textTertiary,
                  ),
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}
