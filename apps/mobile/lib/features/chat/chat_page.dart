import 'dart:async';
import 'dart:io';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import 'package:image_picker/image_picker.dart';

import '../../app.dart';
import '../../state/app_state.dart';
import '../../widgets/message_bubble.dart';

class ChatPage extends StatefulWidget {
  final String conversationId;

  const ChatPage({super.key, required this.conversationId});

  @override
  State<ChatPage> createState() => _ChatPageState();
}

class _ChatPageState extends State<ChatPage> {
  final TextEditingController _controller = TextEditingController();
  final FocusNode _focusNode = FocusNode();
  final ImagePicker _imagePicker = ImagePicker();

  AppState? _app;
  bool _opened = false;
  bool _sending = false;
  bool _uploading = false;
  DateTime _lastTypingSent = DateTime.fromMillisecondsSinceEpoch(0);

  static const int _maxTextLength = 4000;
  static const int _maxImageBytes = 20 * 1024 * 1024;
  static const int _maxFileBytes = 50 * 1024 * 1024;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final app = AppScope.of(context);
    _app = app;
    if (!_opened) {
      _opened = true;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) app.openConversation(widget.conversationId);
      });
    }
  }

  @override
  void dispose() {
    final app = _app;
    final id = widget.conversationId;
    Future.microtask(() => app?.leaveConversation(id));
    _controller.dispose();
    _focusNode.dispose();
    super.dispose();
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

  Future<void> _sendText() async {
    if (_sending || _uploading) return;
    final app = _app;
    if (app == null) return;
    final text = _controller.text.trim();
    if (text.isEmpty) return;
    if (text.length > _maxTextLength) {
      _showError('消息内容不能超过 $_maxTextLength 字');
      return;
    }
    setState(() => _sending = true);
    try {
      await app.sendText(widget.conversationId, text);
      _controller.clear();
      _focusNode.requestFocus();
    } catch (e) {
      _showError(AppState.messageOf(e));
    } finally {
      if (mounted) setState(() => _sending = false);
    }
  }

  Future<void> _showAttachSheet() async {
    final choice = await showModalBottomSheet<String>(
      context: context,
      showDragHandle: true,
      builder: (ctx) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            ListTile(
              leading: const Icon(Icons.image_outlined, color: Color(0xFF2563EB)),
              title: const Text('图片'),
              onTap: () => Navigator.of(ctx).pop('image'),
            ),
            ListTile(
              leading: const Icon(Icons.attach_file_rounded, color: Color(0xFF0D9488)),
              title: const Text('文件'),
              onTap: () => Navigator.of(ctx).pop('file'),
            ),
            const SizedBox(height: 8),
          ],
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
      final file = File(picked.path);
      final size = await file.length();
      if (size > _maxImageBytes) {
        _showError('图片超过 20MB，无法上传');
        return;
      }
      setState(() => _uploading = true);
      await app.sendAttachment(
        widget.conversationId,
        file: file,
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
      final result = await FilePicker.platform.pickFiles(withData: false);
      if (result == null || result.files.isEmpty || !mounted) return;
      final picked = result.files.single;
      final path = picked.path;
      if (path == null || path.isEmpty) {
        _showError('无法读取所选文件');
        return;
      }
      final file = File(path);
      final size = await file.length();
      if (size > _maxFileBytes) {
        _showError('文件超过 50MB，无法上传');
        return;
      }
      setState(() => _uploading = true);
      await app.sendAttachment(
        widget.conversationId,
        file: file,
        kind: 'file',
        fileName: picked.name,
      );
    } catch (e) {
      _showError(e is Exception ? AppState.messageOf(e) : '选择文件失败');
    } finally {
      if (mounted) setState(() => _uploading = false);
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
    final myId = state.me?.id;

    return Scaffold(
      backgroundColor: const Color(0xFFF2F4F8),
      appBar: AppBar(
        titleSpacing: 0,
        title: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              title,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w700),
            ),
            if (typing != null)
              Text(
                typing,
                style: const TextStyle(fontSize: 11, color: Color(0xFF2563EB), fontWeight: FontWeight.w400),
              )
            else if (conversation != null)
              Text(
                isGroup ? '群聊' : '单聊',
                style: const TextStyle(fontSize: 11, color: Color(0xFF9CA3AF), fontWeight: FontWeight.w400),
              ),
          ],
        ),
        actions: [
          if (conversation != null && !isGroup) ...[
            IconButton(
              tooltip: '语音通话',
              onPressed: () => state.call.startDirectCall(widget.conversationId, 'voice'),
              icon: const Icon(Icons.call_rounded),
            ),
            IconButton(
              tooltip: '视频通话',
              onPressed: () => state.call.startDirectCall(widget.conversationId, 'video'),
              icon: const Icon(Icons.videocam_rounded),
            ),
          ],
          if (conversation != null && isGroup)
            IconButton(
              tooltip: '发起会议',
              onPressed: () => state.call.createMeeting(
                title: '${conversation.displayName}的会议',
                conversationId: widget.conversationId,
              ),
              icon: const Icon(Icons.video_call_rounded),
            ),
          IconButton(
            tooltip: '刷新消息',
            onPressed: loading ? null : () => state.loadMessages(widget.conversationId, refresh: true),
            icon: const Icon(Icons.refresh_rounded),
          ),
        ],
      ),
      body: Column(
        children: [
          Expanded(
            child: messages.isEmpty
                ? (loading
                    ? const Center(child: CircularProgressIndicator())
                    : ListView(
                        children: const [
                          SizedBox(height: 180),
                          Center(
                            child: Text('还没有消息，发一条打个招呼吧', style: TextStyle(color: Color(0xFF9CA3AF))),
                          ),
                        ],
                      ))
                : ListView.builder(
                    reverse: true,
                    padding: const EdgeInsets.symmetric(vertical: 10),
                    itemCount: messages.length + ((hasMore || loading) ? 1 : 0),
                    itemBuilder: (context, index) {
                      if (index >= messages.length) {
                        if (loading) {
                          return const Padding(
                            padding: EdgeInsets.all(12),
                            child: Center(
                              child: SizedBox(width: 20, height: 20, child: CircularProgressIndicator(strokeWidth: 2)),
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
                      final message = messages[messages.length - 1 - index];
                      return MessageBubble(
                        message: message,
                        isMine: message.senderId == myId,
                        showSender: isGroup,
                        attachmentHeaders: state.api.attachmentHeaders(),
                      );
                    },
                  ),
          ),
          if (_uploading)
            Container(
              width: double.infinity,
              color: const Color(0xFFEFF6FF),
              padding: const EdgeInsets.symmetric(vertical: 6, horizontal: 14),
              child: const Row(
                children: [
                  SizedBox(width: 14, height: 14, child: CircularProgressIndicator(strokeWidth: 2)),
                  SizedBox(width: 8),
                  Text('正在上传附件…', style: TextStyle(fontSize: 12, color: Color(0xFF2563EB))),
                ],
              ),
            ),
          _buildInputBar(state),
        ],
      ),
    );
  }

  Widget _buildInputBar(AppState state) {
    final disabled = _sending || _uploading;
    return Container(
      decoration: const BoxDecoration(
        color: Colors.white,
        border: Border(top: BorderSide(color: Color(0xFFE5E7EB), width: 0.5)),
      ),
      child: SafeArea(
        top: false,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(6, 8, 10, 8),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.end,
            children: [
              IconButton(
                onPressed: disabled ? null : _showAttachSheet,
                icon: const Icon(Icons.add_circle_outline_rounded, color: Color(0xFF4B5563), size: 26),
              ),
              Expanded(
                child: TextField(
                  controller: _controller,
                  focusNode: _focusNode,
                  onChanged: _onTyping,
                  minLines: 1,
                  maxLines: 4,
                  textInputAction: TextInputAction.newline,
                  decoration: const InputDecoration(
                    hintText: '发消息…',
                    isDense: true,
                  ),
                ),
              ),
              const SizedBox(width: 8),
              IconButton.filled(
                onPressed: disabled ? null : _sendText,
                style: IconButton.styleFrom(
                  backgroundColor: const Color(0xFF2563EB),
                  foregroundColor: Colors.white,
                  minimumSize: const Size(42, 42),
                ),
                icon: _sending
                    ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white))
                    : const Icon(Icons.send_rounded, size: 19),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
