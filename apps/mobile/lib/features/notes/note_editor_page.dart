import 'dart:async';

import 'package:flutter/material.dart';

import '../../app.dart';
import '../../core/rag_client.dart';
import '../../state/app_state.dart';
import '../../theme/app_theme.dart';

/// 新建 / 编辑 RAG 笔记：标题 + Markdown 正文，保存后由 RAG 自动建立索引。
class NoteEditorPage extends StatefulWidget {
  final String? noteId;
  final String? initialNotebookId;
  final List<RagNotebook> notebooks;

  const NoteEditorPage({
    super.key,
    this.noteId,
    this.initialNotebookId,
    this.notebooks = const [],
  });

  @override
  State<NoteEditorPage> createState() => _NoteEditorPageState();
}

class _NoteEditorPageState extends State<NoteEditorPage> {
  final TextEditingController _titleController = TextEditingController();
  final TextEditingController _contentController = TextEditingController();

  AppState? _app;
  bool _loadedOnce = false;
  bool _loading = false;
  bool _saving = false;
  String? _error;
  String? _notebookId;
  RagNote? _note;

  bool get _isEditing => widget.noteId != null && widget.noteId!.isNotEmpty;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _app = AppScope.of(context);
    if (!_loadedOnce) {
      _loadedOnce = true;
      _notebookId = widget.initialNotebookId;
      if (_isEditing) {
        WidgetsBinding.instance.addPostFrameCallback((_) => _load());
      }
    }
  }

  @override
  void dispose() {
    _titleController.dispose();
    _contentController.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    final app = _app;
    if (app == null) return;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final note = await app.rag.getNote(widget.noteId!);
      if (!mounted) return;
      setState(() {
        _note = note;
        _titleController.text = note.title;
        _contentController.text = note.content;
        _notebookId = note.notebookId.isEmpty ? null : note.notebookId;
        _loading = false;
      });
      unawaited(app.rag.touchRecentNote(note.id));
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = _messageOf(e);
        _loading = false;
      });
    }
  }

  String _messageOf(Object error) {
    if (error is RagException) return error.message;
    return error.toString().replaceFirst('Exception: ', '');
  }

  Future<void> _save() async {
    final app = _app;
    if (app == null || _saving) return;
    final title = _titleController.text.trim().isEmpty
        ? '无标题'
        : _titleController.text.trim();
    final content = _contentController.text;
    setState(() => _saving = true);
    try {
      if (_isEditing) {
        final updated = await app.rag.updateNote(
          widget.noteId!,
          title: title,
          content: content,
        );
        _note = updated;
      } else {
        final created = await app.rag.createNote(
          title: title,
          content: content,
          notebookId: _notebookId,
        );
        _note = created;
      }
      if (!mounted) return;
      Navigator.of(context).pop(true);
    } catch (e) {
      if (!mounted) return;
      setState(() => _saving = false);
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text('保存失败：${_messageOf(e)}')));
    }
  }

  Future<void> _delete() async {
    final app = _app;
    if (app == null || !_isEditing || _saving) return;
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('删除笔记'),
        content: const Text('笔记会移入 RAG 回收站，可在 RAG 网页端恢复。确定删除吗？'),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(false),
            child: const Text('取消'),
          ),
          FilledButton(
            style: FilledButton.styleFrom(backgroundColor: AppColors.danger),
            onPressed: () => Navigator.of(ctx).pop(true),
            child: const Text('删除'),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;
    setState(() => _saving = true);
    try {
      await app.rag.deleteNote(widget.noteId!);
      if (!mounted) return;
      Navigator.of(context).pop(true);
    } catch (e) {
      if (!mounted) return;
      setState(() => _saving = false);
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text('删除失败：${_messageOf(e)}')));
    }
  }

  @override
  Widget build(BuildContext context) {
    final notebookName = _notebookName();
    return Scaffold(
      appBar: AppBar(
        title: Text(_isEditing ? '编辑笔记' : '新建笔记'),
        actions: [
          if (_isEditing)
            IconButton(
              tooltip: '删除笔记',
              onPressed: _saving ? null : _delete,
              icon: const Icon(Icons.delete_outline_rounded, size: 21),
            ),
          TextButton(
            onPressed: _loading || _saving ? null : _save,
            child: _saving
                ? const SizedBox(
                    width: 18,
                    height: 18,
                    child: CircularProgressIndicator(strokeWidth: 2.2),
                  )
                : const Text('保存'),
          ),
          const SizedBox(width: 4),
        ],
      ),
      body: _loading
          ? const Center(child: CircularProgressIndicator(strokeWidth: 2.5))
          : _error != null
          ? _buildError()
          : _buildEditor(notebookName),
    );
  }

  String? _notebookName() {
    final id = _notebookId;
    if (id == null || id.isEmpty) return null;
    for (final notebook in widget.notebooks) {
      if (notebook.id == id) return notebook.name;
    }
    return null;
  }

  Widget _buildError() {
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            const Icon(
              Icons.cloud_off_rounded,
              size: 42,
              color: AppColors.textQuaternary,
            ),
            const SizedBox(height: 12),
            Text(
              _error ?? '加载失败',
              textAlign: TextAlign.center,
              style: const TextStyle(
                fontSize: 13.5,
                color: AppColors.textTertiary,
              ),
            ),
            const SizedBox(height: 16),
            OutlinedButton.icon(
              onPressed: _load,
              icon: const Icon(Icons.refresh_rounded, size: 17),
              label: const Text('重试'),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildEditor(String? notebookName) {
    return SafeArea(
      child: SingleChildScrollView(
        padding: const EdgeInsets.fromLTRB(14, 12, 14, 28),
        child: Container(
          padding: const EdgeInsets.fromLTRB(16, 14, 16, 18),
          decoration: BoxDecoration(
            color: AppColors.surface,
            borderRadius: BorderRadius.circular(AppRadius.lg),
            border: Border.all(color: AppColors.borderWeak),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              if (!_isEditing && widget.notebooks.isNotEmpty) ...[
                DropdownButtonFormField<String?>(
                  initialValue: _notebookId,
                  isExpanded: true,
                  decoration: const InputDecoration(
                    labelText: '笔记本',
                    prefixIcon: Icon(Icons.folder_outlined, size: 18),
                    contentPadding: EdgeInsets.symmetric(
                      horizontal: 12,
                      vertical: 8,
                    ),
                  ),
                  items: [
                    const DropdownMenuItem<String?>(
                      value: null,
                      child: Text('未分类'),
                    ),
                    for (final notebook in widget.notebooks)
                      DropdownMenuItem<String?>(
                        value: notebook.id,
                        child: Text(
                          '${notebook.icon} ${notebook.name}'.trim(),
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                  ],
                  onChanged: (value) => setState(() => _notebookId = value),
                ),
                const SizedBox(height: 12),
              ] else if (notebookName != null) ...[
                Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 10,
                    vertical: 5,
                  ),
                  decoration: BoxDecoration(
                    color: AppColors.accentSoft,
                    borderRadius: BorderRadius.circular(20),
                  ),
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      const Icon(
                        Icons.folder_outlined,
                        size: 14,
                        color: AppColors.accent,
                      ),
                      const SizedBox(width: 5),
                      Text(
                        notebookName,
                        style: const TextStyle(
                          fontSize: 12,
                          fontWeight: FontWeight.w600,
                          color: AppColors.accent,
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: 10),
              ],
              TextField(
                controller: _titleController,
                textInputAction: TextInputAction.next,
                style: const TextStyle(
                  fontSize: 21,
                  fontWeight: FontWeight.w800,
                  color: AppColors.text,
                  height: 1.3,
                ),
                decoration: const InputDecoration(
                  hintText: '笔记标题',
                  filled: false,
                  contentPadding: EdgeInsets.zero,
                  border: InputBorder.none,
                  enabledBorder: InputBorder.none,
                  focusedBorder: InputBorder.none,
                  hintStyle: TextStyle(
                    fontSize: 21,
                    fontWeight: FontWeight.w700,
                    color: AppColors.textQuaternary,
                  ),
                ),
              ),
              const Padding(
                padding: EdgeInsets.symmetric(vertical: 12),
                child: Divider(height: 1, color: AppColors.borderWeak),
              ),
              TextField(
                controller: _contentController,
                minLines: 12,
                maxLines: null,
                keyboardType: TextInputType.multiline,
                style: const TextStyle(
                  fontSize: 14.5,
                  height: 1.65,
                  color: AppColors.text2,
                ),
                decoration: const InputDecoration(
                  hintText: '支持 Markdown，记录你的想法、会议纪要或项目资料…',
                  filled: false,
                  contentPadding: EdgeInsets.zero,
                  border: InputBorder.none,
                  enabledBorder: InputBorder.none,
                  focusedBorder: InputBorder.none,
                ),
              ),
              const SizedBox(height: 18),
              Row(
                children: [
                  const Icon(
                    Icons.auto_awesome_outlined,
                    size: 14,
                    color: AppColors.textQuaternary,
                  ),
                  const SizedBox(width: 6),
                  Expanded(
                    child: Text(
                      '保存后同步到 RAG 知识库（${_note?.id.isNotEmpty == true ? '更新现有笔记' : '自动建立索引'}）',
                      style: const TextStyle(
                        fontSize: 11.5,
                        color: AppColors.textQuaternary,
                      ),
                    ),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}
