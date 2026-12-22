import 'dart:async';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:image_picker/image_picker.dart';

import '../../app.dart';
import '../../core/models.dart';
import '../../state/app_state.dart';
import '../../theme/app_theme.dart';
import '../../widgets/emoji_picker_sheet.dart';
import '../../widgets/message_bubble.dart';
import '../../widgets/presence_dot.dart';
import '../../widgets/user_avatar.dart';
import '../groups/group_info_page.dart';
import '../search/search_page.dart';

class ChatPage extends StatefulWidget {
  final String conversationId;
  final int? focusSeq;
  final String? initialDraft;

  const ChatPage({
    super.key,
    required this.conversationId,
    this.focusSeq,
    this.initialDraft,
  });

  @override
  State<ChatPage> createState() => _ChatPageState();
}

class _ChatPageState extends State<ChatPage> {
  static const int _maxTextLength = 4000;
  static const int _maxImageBytes = 20 * 1024 * 1024;
  static const int _maxFileBytes = 1024 * 1024 * 1024;
  static const double _editWindowMs = 5 * 60 * 1000;

  final TextEditingController _controller = TextEditingController();
  final FocusNode _focusNode = FocusNode();
  final ScrollController _scrollController = ScrollController();
  final ImagePicker _imagePicker = ImagePicker();

  AppState? _app;
  bool _opened = false;
  bool _sending = false;
  bool _uploading = false;
  DateTime _lastTypingSent = DateTime.fromMillisecondsSinceEpoch(0);

  Message? _editing;
  String _editSavedDraft = '';
  String _lastSavedDraft = '';
  Timer? _draftTimer;

  GroupCurrentAnnouncement? _currentAnnouncement;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final app = AppScope.of(context);
    _app = app;
    if (!_opened) {
      _opened = true;
      WidgetsBinding.instance.addPostFrameCallback((_) async {
        if (!mounted) return;
        await app.openConversation(widget.conversationId, focusSeq: widget.focusSeq);
        await _loadDraft();
        final conv = app.conversationById(widget.conversationId);
        if (conv?.peer != null) {
          unawaited(app.loadPresenceFor([conv!.peer!.id]));
        }
        if (conv?.isGroup == true) {
          unawaited(_loadAnnouncementCurrent());
        }
      });
    }
  }

  @override
  void dispose() {
    _draftTimer?.cancel();
    final app = _app;
    if (_editing == null && app != null) {
      final text = _controller.text;
      if (text != _lastSavedDraft) {
        unawaited(app.api.saveDraft(widget.conversationId, text).catchError((_) {}));
      }
    }
    final id = widget.conversationId;
    Future.microtask(() => app?.leaveConversation(id));
    _controller.dispose();
    _focusNode.dispose();
    _scrollController.dispose();
    super.dispose();
  }

  Future<void> _loadDraft() async {
    final app = _app;
    if (app == null) return;
    try {
      final serverDraft = await app.api.getDraft(widget.conversationId);
      if (!mounted || _editing != null) return;
      _lastSavedDraft = serverDraft;
      if (_controller.text.isNotEmpty) return;
      final initial = widget.initialDraft?.trim() ?? '';
      if (serverDraft.trim().isNotEmpty) {
        _controller.text = serverDraft;
      } else if (initial.isNotEmpty) {
        _controller.text = initial;
        _scheduleDraftSave();
      }
      if (_controller.text.isNotEmpty) {
        _controller.selection = TextSelection.collapsed(offset: _controller.text.length);
      }
      setState(() {});
    } catch (_) {
      // 草稿读取失败不阻塞聊天
    }
  }

  Future<void> _loadAnnouncementCurrent() async {
    final app = _app;
    if (app == null) return;
    try {
      final data = await app.api.getAnnouncements(widget.conversationId, limit: 1);
      if (!mounted) return;
      setState(() {
        _currentAnnouncement = data['current'] is GroupCurrentAnnouncement
            ? data['current'] as GroupCurrentAnnouncement
            : null;
      });
    } catch (_) {}
  }

  void _showError(String message) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(message)));
  }

  void _onTyping(String _) {
    final app = _app;
    if (app == null) return;
    final now = DateTime.now();
    if (now.difference(_lastTypingSent).inSeconds < 2) return;
    _lastTypingSent = now;
    app.wsClient.sendTyping(widget.conversationId);
  }

  void _onInputChanged(String value) {
    _onTyping(value);
    if (_editing != null) return;
    _scheduleDraftSave();
  }

  void _scheduleDraftSave() {
    _draftTimer?.cancel();
    _draftTimer = Timer(const Duration(milliseconds: 700), _saveDraftNow);
  }

  Future<void> _saveDraftNow() async {
    if (_editing != null) return;
    final app = _app;
    if (app == null) return;
    final text = _controller.text;
    if (text == _lastSavedDraft) return;
    _lastSavedDraft = text;
    try {
      await app.api.saveDraft(widget.conversationId, text);
    } catch (_) {}
  }

  bool _withinWindow(Message message) {
    final created = message.createdAt;
    if (created == null) return false;
    return DateTime.now().difference(created).inMilliseconds <= _editWindowMs;
  }

  bool _canEdit(Message m, String? selfId) =>
      selfId != null &&
      m.senderId == selfId &&
      m.type == 'text' &&
      !m.revoked &&
      !m.isSystem &&
      _withinWindow(m);

  bool _canRecall(Message m, String? selfId) =>
      selfId != null &&
      m.senderId == selfId &&
      !m.revoked &&
      !m.isSystem &&
      _withinWindow(m);

  void _startEdit(Message message) {
    _draftTimer?.cancel();
    setState(() {
      _editSavedDraft = _controller.text;
      _editing = message;
      _controller.text = message.text;
      _controller.selection = TextSelection.collapsed(offset: message.text.length);
    });
    _focusNode.requestFocus();
  }

  void _cancelEdit() {
    _draftTimer?.cancel();
    final msg = _editing;
    setState(() {
      _editing = null;
      _controller.text = _editSavedDraft;
      _controller.selection = TextSelection.collapsed(offset: _editSavedDraft.length);
    });
    if (msg != null && _editSavedDraft != _lastSavedDraft) {
      _lastSavedDraft = _editSavedDraft;
      final app = _app;
      if (app != null) {
        unawaited(app.api.saveDraft(widget.conversationId, _editSavedDraft).catchError((_) {}));
      }
    }
    _focusNode.requestFocus();
  }

  Future<void> _submit() async {
    if (_sending || _uploading) return;
    final app = _app;
    if (app == null) return;
    final text = _controller.text.trim();
    if (_editing != null) {
      if (text.isEmpty) {
        _showError('消息内容不能为空');
        return;
      }
      if (text.length > _maxTextLength) {
        _showError('消息内容不能超过 $_maxTextLength 字');
        return;
      }
      final target = _editing!;
      setState(() => _sending = true);
      try {
        final ok = await app.editMessage(widget.conversationId, target.id, _controller.text);
        if (!ok) return;
        if (!mounted) return;
        setState(() {
          _editing = null;
          _controller.text = _editSavedDraft;
          _controller.selection = TextSelection.collapsed(offset: _editSavedDraft.length);
        });
        _draftTimer?.cancel();
        _lastSavedDraft = _editSavedDraft;
        unawaited(app.api.saveDraft(widget.conversationId, _editSavedDraft).catchError((_) {}));
      } finally {
        if (mounted) setState(() => _sending = false);
      }
      return;
    }
    if (text.isEmpty) return;
    if (text.length > _maxTextLength) {
      _showError('消息内容不能超过 $_maxTextLength 字');
      return;
    }
    setState(() => _sending = true);
    try {
      await app.sendText(widget.conversationId, text);
      _draftTimer?.cancel();
      _controller.clear();
      _lastSavedDraft = '';
      try {
        await app.api.saveDraft(widget.conversationId, '');
      } catch (_) {}
      _focusNode.requestFocus();
    } catch (e) {
      _showError(AppState.messageOf(e));
    } finally {
      if (mounted) setState(() => _sending = false);
    }
  }

  Future<void> _pickEmoji() async {
    final selection = _controller.selection;
    final emoji = await showEmojiPickerSheet(context, title: '插入表情');
    if (emoji == null || !mounted) return;
    final text = _controller.text;
    final start = selection.start >= 0 && selection.end >= 0 && selection.end <= text.length
        ? selection.start
        : text.length;
    final end = selection.start >= 0 && selection.end >= 0 && selection.end <= text.length
        ? selection.end
        : text.length;
    final next = text.replaceRange(start, end, emoji);
    _controller.value = TextEditingValue(
      text: next,
      selection: TextSelection.collapsed(offset: start + emoji.length),
    );
    _onInputChanged(next);
    _focusNode.requestFocus();
  }

  Future<void> _showAttachSheet() async {
    final choice = await showModalBottomSheet<String>(
      context: context,
      builder: (ctx) => SafeArea(
        top: false,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(16, 0, 16, 20),
          child: Row(
            mainAxisAlignment: MainAxisAlignment.spaceEvenly,
            children: [
              _AttachOption(
                icon: Icons.image_outlined,
                label: '图片',
                color: AppColors.accent,
                onTap: () => Navigator.of(ctx).pop('image'),
              ),
              _AttachOption(
                icon: Icons.attach_file_rounded,
                label: '文件',
                color: const Color(0xFF0D9488),
                onTap: () => Navigator.of(ctx).pop('file'),
              ),
            ],
          ),
        ),
      ),
    );
    if (!mounted) return;
    if (choice == 'image') await _pickImage();
    if (choice == 'file') await _pickFile();
  }

  Future<void> _pickImage() async {
    final app = _app;
    if (app == null || _uploading) return;
    try {
      final picked = await _imagePicker.pickImage(
        source: ImageSource.gallery,
        maxWidth: 2048,
        imageQuality: 85,
      );
      if (picked == null || !mounted) return;
      final bytes = await picked.readAsBytes();
      if (bytes.lengthInBytes > _maxImageBytes) {
        _showError('图片超过 20MB，无法上传');
        return;
      }
      setState(() => _uploading = true);
      await app.sendAttachment(
        widget.conversationId,
        bytes: bytes,
        kind: 'image',
        fileName: picked.name,
      );
    } catch (e) {
      _showError(e is Exception ? AppState.messageOf(e) : '选择图片失败');
    } finally {
      if (mounted) setState(() => _uploading = false);
    }
  }

  Future<void> _pickFile() async {
    final app = _app;
    if (app == null || _uploading) return;
    try {
      final result = await FilePicker.platform.pickFiles(withData: true);
      if (result == null || result.files.isEmpty || !mounted) return;
      final picked = result.files.single;
      final bytes = picked.bytes;
      if (bytes == null) {
        _showError('无法读取所选文件');
        return;
      }
      if (bytes.lengthInBytes > _maxFileBytes) {
        _showError('文件超过 1GB，无法上传');
        return;
      }
      setState(() => _uploading = true);
      await app.sendAttachment(
        widget.conversationId,
        bytes: bytes,
        kind: 'file',
        fileName: picked.name,
      );
    } catch (e) {
      _showError(e is Exception ? AppState.messageOf(e) : '选择文件失败');
    } finally {
      if (mounted) setState(() => _uploading = false);
    }
  }

  Future<void> _openInChatSearch() async {
    final hit = await Navigator.of(context).push<SearchHit>(
      MaterialPageRoute<SearchHit>(
        builder: (_) => SearchPage(
          conversationId: widget.conversationId,
          title: '搜索当前会话',
          pickResult: true,
        ),
      ),
    );
    if (hit == null || !mounted) return;
    final app = _app;
    if (app == null) return;
    await app.loadMessagesAround(widget.conversationId, hit.seq);
  }

  Future<void> _showMessageActions(Message message) async {
    final app = _app;
    if (app == null) return;
    final selfId = app.me?.id;
    final canEdit = _canEdit(message, selfId);
    final canRecall = _canRecall(message, selfId);
    final canCopy = message.text.trim().isNotEmpty;

    await showModalBottomSheet<void>(
      context: context,
      builder: (sheetContext) => SafeArea(
        top: false,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(14, 0, 14, 10),
              child: Row(
                mainAxisAlignment: MainAxisAlignment.spaceEvenly,
                children: [
                  for (final emoji in kQuickReactionEmojis)
                    InkWell(
                      borderRadius: BorderRadius.circular(24),
                      onTap: () {
                        Navigator.of(sheetContext).pop();
                        app.toggleReaction(widget.conversationId, message.id, emoji);
                      },
                      child: Container(
                        width: 44,
                        height: 44,
                        alignment: Alignment.center,
                        decoration: BoxDecoration(
                          color: AppColors.surfaceSubtle,
                          shape: BoxShape.circle,
                          border: Border.all(color: AppColors.borderWeak),
                        ),
                        child: Text(emoji, style: const TextStyle(fontSize: 22)),
                      ),
                    ),
                ],
              ),
            ),
            const Divider(height: 1),
            ListTile(
              dense: true,
              leading: const Icon(Icons.add_reaction_outlined, size: 21, color: AppColors.textSecondary),
              title: const Text('更多表情回应'),
              onTap: () async {
                Navigator.of(sheetContext).pop();
                final emoji = await showEmojiPickerSheet(context, title: '选择回应表情');
                if (emoji != null) {
                  app.toggleReaction(widget.conversationId, message.id, emoji);
                }
              },
            ),
            if (canCopy)
              ListTile(
                dense: true,
                leading: const Icon(Icons.copy_rounded, size: 20, color: AppColors.textSecondary),
                title: const Text('复制文本'),
                onTap: () async {
                  Navigator.of(sheetContext).pop();
                  try {
                    await Clipboard.setData(ClipboardData(text: message.text));
                    if (mounted) _showError('已复制');
                  } catch (_) {
                    if (mounted) _showError('复制失败');
                  }
                },
              ),
            if (canEdit)
              ListTile(
                dense: true,
                leading: const Icon(Icons.edit_outlined, size: 20, color: AppColors.textSecondary),
                title: const Text('编辑消息'),
                onTap: () {
                  Navigator.of(sheetContext).pop();
                  _startEdit(message);
                },
              ),
            if (canRecall)
              ListTile(
                dense: true,
                leading: const Icon(Icons.undo_rounded, size: 20, color: AppColors.danger),
                title: const Text('撤回消息', style: TextStyle(color: AppColors.danger)),
                onTap: () async {
                  Navigator.of(sheetContext).pop();
                  final confirmed = await showDialog<bool>(
                    context: context,
                    builder: (ctx) => AlertDialog(
                      title: const Text('撤回消息'),
                      content: const Text('撤回后对方将看不到这条消息的内容。'),
                      actions: [
                        TextButton(
                          onPressed: () => Navigator.of(ctx).pop(false),
                          child: const Text('取消'),
                        ),
                        FilledButton(
                          onPressed: () => Navigator.of(ctx).pop(true),
                          child: const Text('撤回'),
                        ),
                      ],
                    ),
                  );
                  if (confirmed == true) {
                    await app.recallMessage(widget.conversationId, message.id);
                  }
                },
              ),
            const SizedBox(height: 6),
          ],
        ),
      ),
    );
  }

  String _dateLabel(DateTime? time) {
    if (time == null) return '';
    final now = DateTime.now();
    final day = DateTime(time.year, time.month, time.day);
    final today = DateTime(now.year, now.month, now.day);
    final diff = today.difference(day).inDays;
    if (diff == 0) return '今天';
    if (diff == 1) return '昨天';
    if (time.year == now.year) {
      return '${time.month.toString().padLeft(2, '0')}月${time.day.toString().padLeft(2, '0')}日';
    }
    return '${time.year}年${time.month.toString().padLeft(2, '0')}月${time.day.toString().padLeft(2, '0')}日';
  }

  List<Widget> _buildRows(BuildContext context, AppState state, List<Message> messages) {
    final rows = <Widget>[];
    DateTime? lastDay;
    final myId = state.me?.id ?? '';
    for (final message in messages) {
      final created = message.createdAt;
      if (created != null) {
        final day = DateTime(created.year, created.month, created.day);
        if (lastDay == null || day != lastDay) {
          rows.add(
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 10),
              child: Center(
                child: Text(
                  _dateLabel(created),
                  style: const TextStyle(fontSize: 11, color: AppColors.textQuaternary),
                ),
              ),
            ),
          );
          lastDay = day;
        }
      }
      rows.add(
        MessageBubble(
          message: message,
          isMine: message.senderId == myId,
          showSender: state.conversationById(widget.conversationId)?.isGroup ?? false,
          attachmentHeaders: state.api.attachmentHeaders(),
          selfId: myId,
          onLongPress: message.isSystem ? null : () => _showMessageActions(message),
          onReactionTap: (emoji) => state.toggleReaction(widget.conversationId, message.id, emoji),
        ),
      );
    }
    return rows;
  }

  Future<void> _confirmAnnouncementRead() async {
    final app = _app;
    final current = _currentAnnouncement;
    if (app == null || current == null) return;
    final ok = await app.markAnnouncementRead(widget.conversationId, current.id);
    if (ok && mounted) {
      setState(() {
        _currentAnnouncement = GroupCurrentAnnouncement(
          id: current.id,
          content: current.content,
          publishedAt: current.publishedAt,
          read: true,
        );
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context);
    final conversation = state.conversationById(widget.conversationId);
    final messages = state.messagesFor(widget.conversationId);
    final loading = state.isLoadingMessages(widget.conversationId);
    final hasMore = state.hasMoreMessages(widget.conversationId);
    final typing = state.typingText(widget.conversationId);
    final title = conversation?.displayName ?? '会话';
    final isGroup = conversation?.isGroup ?? false;
    final peer = conversation?.peer;
    final peerPresence = peer == null ? null : state.presenceOf(peer.id);
    final myId = state.me?.id;
    final rows = _buildRows(context, state, messages);

    String? subtitle;
    if (typing != null) {
      subtitle = typing;
    } else if (!isGroup && peerPresence != null) {
      subtitle = peerPresence.summary;
    } else if (isGroup) {
      subtitle = conversation?.announcement?.trim().isNotEmpty == true ? '群聊 · 有新公告' : '群聊';
    }

    return Scaffold(
      appBar: AppBar(
        titleSpacing: 0,
        title: Row(
          children: [
            if (conversation != null)
              Stack(
                clipBehavior: Clip.none,
                children: [
                  UserAvatar(
                    name: title,
                    seed: peer?.id ?? conversation.id,
                    size: 34,
                    square: isGroup,
                  ),
                  if (peerPresence != null)
                    Positioned(
                      right: -1,
                      bottom: -1,
                      child: PresenceDot(presence: peerPresence, size: 10),
                    ),
                ],
              ),
            const SizedBox(width: 9),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: [
                  Text(
                    title,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(
                      fontSize: 16,
                      fontWeight: FontWeight.w700,
                      color: AppColors.text,
                    ),
                  ),
                  if (subtitle != null)
                    Text(
                      subtitle,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 11,
                        fontWeight: FontWeight.w400,
                        color: typing != null ? AppColors.accent : AppColors.textTertiary,
                      ),
                    ),
                ],
              ),
            ),
          ],
        ),
        actions: [
          IconButton(
            tooltip: '搜索当前会话',
            onPressed: _openInChatSearch,
            icon: const Icon(Icons.search_rounded, size: 21),
          ),
          if (conversation != null && !isGroup) ...[
            IconButton(
              tooltip: '语音通话',
              onPressed: () => state.call.startDirectCall(widget.conversationId, 'voice'),
              icon: const Icon(Icons.call_outlined, size: 20),
            ),
            IconButton(
              tooltip: '视频通话',
              onPressed: () => state.call.startDirectCall(widget.conversationId, 'video'),
              icon: const Icon(Icons.videocam_outlined, size: 21),
            ),
          ],
          if (conversation != null && isGroup) ...[
            IconButton(
              tooltip: '群信息与公告',
              onPressed: () => Navigator.of(context).push(
                MaterialPageRoute<void>(
                  builder: (_) => GroupInfoPage(conversationId: widget.conversationId),
                ),
              ),
              icon: const Icon(Icons.groups_2_outlined, size: 21),
            ),
            IconButton(
              tooltip: '发起会议',
              onPressed: () => state.call.createMeeting(
                title: '${conversation.displayName}的会议',
                conversationId: widget.conversationId,
              ),
              icon: const Icon(Icons.video_call_outlined, size: 21),
            ),
          ],
        ],
      ),
      body: Column(
        children: [
          if (conversation?.announcement?.trim().isNotEmpty == true || _currentAnnouncement != null)
            _AnnouncementBar(
              content: _currentAnnouncement?.content ?? conversation?.announcement ?? '',
              read: _currentAnnouncement?.read ?? true,
              onRead: _currentAnnouncement != null && !_currentAnnouncement!.read
                  ? _confirmAnnouncementRead
                  : null,
              onOpen: isGroup
                  ? () => Navigator.of(context).push(
                        MaterialPageRoute<void>(
                          builder: (_) => GroupInfoPage(
                            conversationId: widget.conversationId,
                            initialTab: 0,
                          ),
                        ),
                      )
                  : null,
            ),
          Expanded(
            child: messages.isEmpty
                ? (loading
                    ? const Center(child: CircularProgressIndicator(strokeWidth: 2.5))
                    : _ChatEmpty(
                        onOpenInfo: isGroup
                            ? () => Navigator.of(context).push(
                                  MaterialPageRoute<void>(
                                    builder: (_) =>
                                        GroupInfoPage(conversationId: widget.conversationId),
                                  ),
                                )
                            : null,
                      ))
                : ListView.builder(
                    controller: _scrollController,
                    reverse: true,
                    padding: const EdgeInsets.symmetric(vertical: 10),
                    itemCount: rows.length + ((hasMore || loading) ? 1 : 0),
                    itemBuilder: (context, index) {
                      if (index >= rows.length) {
                        if (loading) {
                          return const Padding(
                            padding: EdgeInsets.all(12),
                            child: Center(
                              child: SizedBox(
                                width: 20,
                                height: 20,
                                child: CircularProgressIndicator(strokeWidth: 2),
                              ),
                            ),
                          );
                        }
                        return Padding(
                          padding: const EdgeInsets.symmetric(vertical: 6),
                          child: Center(
                            child: TextButton(
                              onPressed: () => state.loadMoreMessages(widget.conversationId),
                              child: const Text('加载更早消息'),
                            ),
                          ),
                        );
                      }
                      return rows[rows.length - 1 - index];
                    },
                  ),
          ),
          if (_uploading)
            Container(
              width: double.infinity,
              color: AppColors.accentSoft,
              padding: const EdgeInsets.symmetric(vertical: 6, horizontal: 14),
              child: Row(
                children: [
                  const SizedBox(width: 14, height: 14, child: CircularProgressIndicator(strokeWidth: 2)),
                  const SizedBox(width: 8),
                  Text(
                    state.uploadProgress == null
                        ? '正在上传附件…'
                        : '正在上传附件… ${(state.uploadProgress! * 100).round()}%',
                    style: const TextStyle(fontSize: 12, color: AppColors.accent),
                  ),
                  if (state.uploadProgress != null) ...[
                    const SizedBox(width: 10),
                    Expanded(
                      child: ClipRRect(
                        borderRadius: BorderRadius.circular(4),
                        child: LinearProgressIndicator(
                          value: state.uploadProgress,
                          minHeight: 5,
                          backgroundColor: AppColors.accentBorder,
                        ),
                      ),
                    ),
                  ],
                ],
              ),
            ),
          _buildInputBar(state, myId),
        ],
      ),
    );
  }

  Widget _buildInputBar(AppState state, String? myId) {
    final disabled = _sending || _uploading;
    return Container(
      decoration: const BoxDecoration(
        color: AppColors.surface,
        border: Border(top: BorderSide(color: AppColors.borderWeak, width: 0.7)),
      ),
      child: SafeArea(
        top: false,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            if (_editing != null)
              Container(
                margin: const EdgeInsets.fromLTRB(10, 8, 10, 0),
                padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
                decoration: BoxDecoration(
                  color: AppColors.accentSoft,
                  borderRadius: BorderRadius.circular(AppRadius.md),
                  border: Border.all(color: AppColors.accentBorder),
                ),
                child: Row(
                  children: [
                    const Icon(Icons.edit_outlined, size: 16, color: AppColors.accent),
                    const SizedBox(width: 7),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          const Text(
                            '正在编辑消息',
                            style: TextStyle(
                              fontSize: 11.5,
                              fontWeight: FontWeight.w600,
                              color: AppColors.accent,
                            ),
                          ),
                          Text(
                            _editing!.text,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(fontSize: 12, color: AppColors.textSecondary),
                          ),
                        ],
                      ),
                    ),
                    IconButton(
                      tooltip: '取消编辑',
                      onPressed: _cancelEdit,
                      visualDensity: VisualDensity.compact,
                      icon: const Icon(Icons.close_rounded, size: 17, color: AppColors.textTertiary),
                    ),
                  ],
                ),
              ),
            Padding(
              padding: const EdgeInsets.fromLTRB(4, 7, 8, 7),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.end,
                children: [
                  IconButton(
                    tooltip: '表情',
                    onPressed: disabled || _editing != null ? null : _pickEmoji,
                    icon: const Icon(Icons.sentiment_satisfied_alt_rounded,
                        color: AppColors.textTertiary, size: 24),
                  ),
                  IconButton(
                    tooltip: '发送图片或文件',
                    onPressed: disabled || _editing != null ? null : _showAttachSheet,
                    icon: const Icon(Icons.add_circle_outline_rounded,
                        color: AppColors.textTertiary, size: 25),
                  ),
                  Expanded(
                    child: TextField(
                      controller: _controller,
                      focusNode: _focusNode,
                      onChanged: _onInputChanged,
                      minLines: 1,
                      maxLines: 4,
                      textInputAction: TextInputAction.newline,
                      decoration: InputDecoration(
                        hintText: _editing != null ? '编辑消息…' : '发消息…',
                        isDense: true,
                        contentPadding:
                            const EdgeInsets.symmetric(horizontal: 13, vertical: 10),
                      ),
                    ),
                  ),
                  const SizedBox(width: 7),
                  IconButton.filled(
                    tooltip: _editing != null ? '保存编辑' : '发送',
                    onPressed: disabled ? null : _submit,
                    style: IconButton.styleFrom(
                      backgroundColor: AppColors.accent,
                      foregroundColor: Colors.white,
                      minimumSize: const Size(42, 42),
                      shape: RoundedRectangleBorder(
                        borderRadius: BorderRadius.circular(13),
                      ),
                    ),
                    icon: _sending
                        ? const SizedBox(
                            width: 18,
                            height: 18,
                            child: CircularProgressIndicator(
                              strokeWidth: 2,
                              color: Colors.white,
                            ),
                          )
                        : Icon(
                            _editing != null ? Icons.check_rounded : Icons.arrow_upward_rounded,
                            size: 20,
                          ),
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _AnnouncementBar extends StatelessWidget {
  final String content;
  final bool read;
  final VoidCallback? onRead;
  final VoidCallback? onOpen;

  const _AnnouncementBar({
    required this.content,
    required this.read,
    this.onRead,
    this.onOpen,
  });

  @override
  Widget build(BuildContext context) {
    return Material(
      color: const Color(0xFFFFFBEB),
      child: InkWell(
        onTap: onOpen,
        child: Container(
          width: double.infinity,
          padding: const EdgeInsets.fromLTRB(14, 8, 10, 8),
          decoration: const BoxDecoration(
            border: Border(bottom: BorderSide(color: Color(0xFFFDE68A), width: 0.7)),
          ),
          child: Row(
            children: [
              const Icon(Icons.campaign_outlined, size: 17, color: AppColors.warning),
              const SizedBox(width: 7),
              Expanded(
                child: Text(
                  content.replaceAll('\n', ' '),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(fontSize: 12.5, color: Color(0xFF92400E)),
                ),
              ),
              if (onRead != null)
                Padding(
                  padding: const EdgeInsets.only(left: 6),
                  child: GestureDetector(
                    onTap: onRead,
                    child: Container(
                      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                      decoration: BoxDecoration(
                        color: AppColors.warning,
                        borderRadius: BorderRadius.circular(12),
                      ),
                      child: const Text(
                        '已读确认',
                        style: TextStyle(fontSize: 11, fontWeight: FontWeight.w600, color: Colors.white),
                      ),
                    ),
                  ),
                )
              else
                Padding(
                  padding: const EdgeInsets.only(left: 6),
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      const Icon(Icons.check_circle_rounded, size: 14, color: AppColors.success),
                      const SizedBox(width: 3),
                      const Text('已读', style: TextStyle(fontSize: 11, color: AppColors.success)),
                    ],
                  ),
                ),
              if (onOpen != null)
                const Padding(
                  padding: EdgeInsets.only(left: 2),
                  child: Icon(Icons.chevron_right_rounded, size: 18, color: AppColors.warning),
                ),
            ],
          ),
        ),
      ),
    );
  }
}

class _ChatEmpty extends StatelessWidget {
  final VoidCallback? onOpenInfo;
  const _ChatEmpty({this.onOpenInfo});

  @override
  Widget build(BuildContext context) {
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(28),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Container(
              width: 64,
              height: 64,
              decoration: const BoxDecoration(color: AppColors.accentSoft, shape: BoxShape.circle),
              child: const Icon(Icons.waving_hand_outlined, size: 28, color: AppColors.accent),
            ),
            const SizedBox(height: 14),
            const Text(
              '还没有消息',
              style: TextStyle(fontSize: 15, fontWeight: FontWeight.w600, color: AppColors.text2),
            ),
            const SizedBox(height: 5),
            const Text(
              '发一条打个招呼吧',
              style: TextStyle(fontSize: 12.5, color: AppColors.textTertiary),
            ),
            if (onOpenInfo != null) ...[
              const SizedBox(height: 14),
              OutlinedButton.icon(
                onPressed: onOpenInfo,
                icon: const Icon(Icons.campaign_outlined, size: 17),
                label: const Text('查看群公告 / 群文件'),
              ),
            ],
          ],
        ),
      ),
    );
  }
}

class _AttachOption extends StatelessWidget {
  final IconData icon;
  final String label;
  final Color color;
  final VoidCallback onTap;

  const _AttachOption({
    required this.icon,
    required this.label,
    required this.color,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    return InkWell(
      borderRadius: BorderRadius.circular(14),
      onTap: onTap,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 22, vertical: 10),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Container(
              width: 54,
              height: 54,
              decoration: BoxDecoration(
                color: color.withValues(alpha: 0.1),
                borderRadius: BorderRadius.circular(16),
              ),
              child: Icon(icon, color: color, size: 26),
            ),
            const SizedBox(height: 8),
            Text(label, style: const TextStyle(fontSize: 12.5, color: AppColors.textSecondary)),
          ],
        ),
      ),
    );
  }
}
