import 'package:flutter/material.dart';

import '../../../core/daily_models.dart';
import '../../../core/models.dart' show formatConversationTime;
import '../../../state/app_state.dart';
import '../../../theme/app_theme.dart';
import '../../chat/chat_page.dart';
import '../../groups/group_info_page.dart';
import '../../schedule/event_editor_sheet.dart';
import '../../schedule/schedule_page.dart';
import '../workbench_plugin.dart';
import '../workbench_shared.dart';

/// 工作台置顶插件：AI 助手 + 每日工作内容（今日待办 / 重要事件 / 会议与日程 / 今日总结）。
class DailyWorkbenchPlugin extends WorkbenchPlugin {
  @override
  String get id => 'core.daily';

  @override
  String get name => 'AI 每日工作台';

  @override
  int get order => 10;

  @override
  Widget build(BuildContext context, WorkbenchContext ctx) {
    return _DailyWorkbenchSection(
      key: ValueKey('daily-workbench-${ctx.refreshTick}'),
      ctx: ctx,
    );
  }
}

class _ChatEntry {
  final String role; // user | assistant
  final String content;
  final bool isError;

  const _ChatEntry({
    required this.role,
    required this.content,
    this.isError = false,
  });

  bool get isUser => role == 'user';
}

class _DailyWorkbenchSection extends StatefulWidget {
  final WorkbenchContext ctx;

  const _DailyWorkbenchSection({super.key, required this.ctx});

  @override
  State<_DailyWorkbenchSection> createState() => _DailyWorkbenchSectionState();
}

class _DailyWorkbenchSectionState extends State<_DailyWorkbenchSection> {
  static const List<String> _quickPrompts = [
    '今天先做什么',
    '生成今日总结',
    '下一场会议准备什么',
  ];

  final TextEditingController _inputController = TextEditingController();
  final ScrollController _chatScrollController = ScrollController();

  bool _loading = true;
  String? _error;
  DailyBrief? _brief;
  String? _completingTodoId;

  bool _asking = false;
  String? _conversationId;
  final List<_ChatEntry> _messages = [];

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    _inputController.dispose();
    _chatScrollController.dispose();
    super.dispose();
  }

  Future<void> _load({bool force = false}) async {
    if (mounted) {
      setState(() {
        _loading = true;
        _error = null;
      });
    }
    try {
      final brief = await widget.ctx.app.api.getDailyBrief(refresh: force);
      if (!mounted) return;
      setState(() {
        _brief = brief;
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

  Future<void> _ask([String? rawText]) async {
    final text = (rawText ?? _inputController.text).trim();
    if (text.isEmpty || _asking) return;
    final history = _messages
        .where((item) => !item.isError)
        .map((item) => <String, String>{'role': item.role, 'content': item.content})
        .toList();
    if (rawText == null) _inputController.clear();
    setState(() {
      _messages.add(_ChatEntry(role: 'user', content: text));
      _asking = true;
    });
    _scrollChatToBottom();
    try {
      final result = await widget.ctx.app.api.askDailyAssistant(
        text,
        history: history,
        sessionId: _conversationId,
      );
      if (!mounted) return;
      setState(() {
        if (result.sessionId.isNotEmpty) _conversationId = result.sessionId;
        _messages.add(
          _ChatEntry(
            role: 'assistant',
            content: result.content.trim().isEmpty
                ? 'AI 没有返回内容，请换个说法再试。'
                : result.content,
          ),
        );
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _messages.add(
          _ChatEntry(
            role: 'assistant',
            content: AppState.messageOf(e),
            isError: true,
          ),
        );
      });
    } finally {
      if (mounted) setState(() => _asking = false);
      _scrollChatToBottom();
    }
  }

  void _scrollChatToBottom() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!_chatScrollController.hasClients) return;
      _chatScrollController.animateTo(
        _chatScrollController.position.maxScrollExtent,
        duration: const Duration(milliseconds: 180),
        curve: Curves.easeOut,
      );
    });
  }

  Future<void> _completeTodo(DailyTodoItem todo) async {
    if (_completingTodoId != null) return;
    setState(() => _completingTodoId = todo.id);
    try {
      await widget.ctx.app.api.setGroupTodoDone(
        todo.conversationId,
        todo.id,
        true,
      );
      if (!mounted) return;
      setState(() {
        _brief = _brief?.withoutTodo(todo.id);
      });
      widget.ctx.toast('已完成待办');
    } catch (e) {
      if (mounted) widget.ctx.toast(AppState.messageOf(e));
    } finally {
      if (mounted) setState(() => _completingTodoId = null);
    }
  }

  Future<void> _openTodoSource(DailyTodoItem todo) async {
    if (todo.conversationId.isEmpty) return;
    await Navigator.of(context).push<void>(
      MaterialPageRoute<void>(
        builder: (_) => ChatPage(conversationId: todo.conversationId),
      ),
    );
  }

  Future<void> _openEvent(DailyImportantEvent event) async {
    if (event.type == 'missed_call') {
      widget.ctx.openCalls();
      return;
    }
    final conversationId = event.conversationId;
    if (conversationId == null || conversationId.isEmpty) return;
    if (event.type == 'announcement') {
      await Navigator.of(context).push<void>(
        MaterialPageRoute<void>(
          builder: (_) => GroupInfoPage(
            conversationId: conversationId,
            initialTab: 0,
          ),
        ),
      );
      return;
    }
    await Navigator.of(context).push<void>(
      MaterialPageRoute<void>(
        builder: (_) => ChatPage(conversationId: conversationId),
      ),
    );
  }

  Future<void> _openMeeting(DailyMeetingItem meeting) async {
    if (meeting.isCall) {
      widget.ctx.openCalls();
      return;
    }
    await Navigator.of(context).push<void>(
      MaterialPageRoute<void>(builder: (_) => const SchedulePage()),
    );
  }

  Future<void> _createEvent() async {
    final changed = await showCalendarEventEditor(
      context,
      api: widget.ctx.app.api,
    );
    if (changed) await _load(force: true);
  }

  void _openFullAgent() {
    widget.ctx.openPlatform('/market/');
  }

  String _greeting() {
    final hour = DateTime.now().hour;
    if (hour < 6) return '夜深了';
    if (hour < 12) return '早上好';
    if (hour < 14) return '中午好';
    if (hour < 18) return '下午好';
    return '晚上好';
  }

  String _dateLabel() {
    final now = DateTime.now();
    const weekdays = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
    return '${now.month}月${now.day}日 ${weekdays[now.weekday - 1]}';
  }

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        _buildAiCard(context),
        const SizedBox(height: 18),
        _buildTodos(context),
        const SizedBox(height: 18),
        _buildEvents(context),
        const SizedBox(height: 18),
        _buildMeetings(context),
        const SizedBox(height: 18),
        _buildSummary(context),
      ],
    );
  }

  /* ------------------------------- AI 助手卡片 ------------------------------- */

  Widget _buildAiCard(BuildContext context) {
    final app = widget.ctx.app;
    final brief = _brief;
    final name = (app.me?.name ?? '').trim().isEmpty ? '同事' : app.me!.name.trim();
    final dept = (app.me?.dept ?? '').trim().isEmpty ? '零号员工' : app.me!.dept.trim();
    final updated = brief?.generatedAt == null
        ? ''
        : formatConversationTime(brief!.generatedAt);

    return Container(
      key: const ValueKey('workbench-ai-card'),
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
            color: AppColors.accent.withValues(alpha: 0.24),
            blurRadius: 18,
            offset: const Offset(0, 7),
          ),
        ],
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Container(
                width: 44,
                height: 44,
                decoration: BoxDecoration(
                  color: Colors.white.withValues(alpha: 0.18),
                  borderRadius: BorderRadius.circular(13),
                  border: Border.all(color: Colors.white.withValues(alpha: 0.22)),
                ),
                child: const Icon(Icons.auto_awesome_rounded, color: Colors.white, size: 23),
              ),
              const SizedBox(width: 11),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        const Text(
                          'AI 助手',
                          style: TextStyle(
                            fontSize: 17,
                            fontWeight: FontWeight.w800,
                            color: Colors.white,
                            letterSpacing: 0.2,
                          ),
                        ),
                        const SizedBox(width: 7),
                        Container(
                          padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
                          decoration: BoxDecoration(
                            color: Colors.white.withValues(alpha: 0.16),
                            borderRadius: BorderRadius.circular(20),
                          ),
                          child: const Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              _OnlineDot(),
                              SizedBox(width: 4),
                              Text(
                                '零号员工',
                                style: TextStyle(
                                  fontSize: 10.5,
                                  fontWeight: FontWeight.w500,
                                  color: Color(0xE6FFFFFF),
                                ),
                              ),
                            ],
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 2),
                    Text(
                      '${_greeting()}，$name · $dept',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontSize: 12, color: Color(0xDBFFFFFF)),
                    ),
                  ],
                ),
              ),
              const SizedBox(width: 4),
              _AiGhostButton(
                tooltip: '重新分析今日工作',
                icon: Icons.refresh_rounded,
                busy: _loading,
                onTap: _loading ? null : () => _load(force: true),
              ),
              const SizedBox(width: 4),
              _AiGhostButton(
                tooltip: '进入完整对话',
                icon: Icons.open_in_new_rounded,
                onTap: _openFullAgent,
              ),
            ],
          ),
          const SizedBox(height: 8),
          Text(
            updated.isEmpty ? _dateLabel() : '${_dateLabel()} · 简报更新于 $updated',
            style: const TextStyle(fontSize: 11, color: Color(0xB8FFFFFF)),
          ),
          const SizedBox(height: 11),
          _buildBriefPanel(brief),
          if (_messages.isNotEmpty) ...[
            const SizedBox(height: 11),
            _buildChatPanel(context),
          ],
          const SizedBox(height: 11),
          SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            physics: const BouncingScrollPhysics(),
            child: Row(
              children: [
                for (var i = 0; i < _quickPrompts.length; i++) ...[
                  if (i > 0) const SizedBox(width: 6),
                  _AiPromptChip(
                    label: _quickPrompts[i],
                    onTap: _asking ? null : () => _ask(_quickPrompts[i]),
                  ),
                ],
              ],
            ),
          ),
          const SizedBox(height: 10),
          _buildComposer(),
        ],
      ),
    );
  }

  Widget _buildBriefPanel(DailyBrief? brief) {
    final error = _error;
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.fromLTRB(12, 11, 12, 12),
      decoration: BoxDecoration(
        color: Colors.white.withValues(alpha: 0.13),
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: Colors.white.withValues(alpha: 0.15)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              const Icon(Icons.auto_awesome_rounded, size: 13, color: Color(0xDCFFFFFF)),
              const SizedBox(width: 4),
              const Text(
                'AI 今日简报',
                style: TextStyle(
                  fontSize: 11,
                  fontWeight: FontWeight.w600,
                  color: Color(0xDCFFFFFF),
                ),
              ),
              const Spacer(),
              if (brief != null)
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1),
                  decoration: BoxDecoration(
                    color: Colors.white.withValues(alpha: 0.16),
                    borderRadius: BorderRadius.circular(20),
                  ),
                  child: Text(
                    brief.isAi ? 'AI 分析' : '今日概览',
                    style: const TextStyle(fontSize: 10, color: Color(0xDCFFFFFF)),
                  ),
                ),
            ],
          ),
          const SizedBox(height: 5),
          if (_loading && brief == null)
            const Padding(
              padding: EdgeInsets.symmetric(vertical: 8),
              child: Row(
                children: [
                  SizedBox(
                    width: 14,
                    height: 14,
                    child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white),
                  ),
                  SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      'AI 正在分析今天的待办、会议和重要事件…',
                      style: TextStyle(fontSize: 13, height: 1.4, color: Color(0xEBFFFFFF)),
                    ),
                  ),
                ],
              ),
            )
          else if (error != null && brief == null)
            Row(
              children: [
                Expanded(
                  child: Text(
                    error,
                    style: const TextStyle(fontSize: 13, height: 1.4, color: Color(0xEBFFFFFF)),
                  ),
                ),
                const SizedBox(width: 8),
                _WhiteSmallButton(
                  label: '重试',
                  onTap: _loading ? null : () => _load(force: true),
                ),
              ],
            )
          else if (brief != null) ...[
            Text(
              brief.headline.isEmpty ? '今天暂无待办和日程，可以规划一下工作重点。' : brief.headline,
              style: const TextStyle(
                fontSize: 14,
                height: 1.45,
                fontWeight: FontWeight.w600,
                color: Colors.white,
              ),
            ),
            if (brief.focus.isNotEmpty) ...[
              const SizedBox(height: 7),
              for (final item in brief.focus)
                Padding(
                  padding: const EdgeInsets.only(top: 3),
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Container(
                        width: 4,
                        height: 4,
                        margin: const EdgeInsets.only(top: 7),
                        decoration: const BoxDecoration(
                          color: Color(0xFFBFDBFE),
                          shape: BoxShape.circle,
                        ),
                      ),
                      const SizedBox(width: 6),
                      Expanded(
                        child: Text(
                          item.reason.isEmpty ? item.title : '${item.title} · ${item.reason}',
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                          style: const TextStyle(fontSize: 12, height: 1.45, color: Color(0xE6FFFFFF)),
                        ),
                      ),
                    ],
                  ),
                ),
            ],
            if (error != null) ...[
              const SizedBox(height: 6),
              Text(
                '刷新失败：$error（当前展示上一次简报）',
                style: const TextStyle(fontSize: 11, height: 1.4, color: Color(0xFFFDE68A)),
              ),
            ],
          ],
        ],
      ),
    );
  }

  Widget _buildChatPanel(BuildContext context) {
    final maxWidth = MediaQuery.of(context).size.width * 0.82;
    return Container(
      constraints: const BoxConstraints(maxHeight: 240),
      padding: const EdgeInsets.fromLTRB(9, 8, 9, 9),
      decoration: BoxDecoration(
        color: const Color(0x24101828),
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: Colors.white.withValues(alpha: 0.14)),
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              const Expanded(
                child: Text(
                  '与 AI 助手的对话',
                  style: TextStyle(fontSize: 10.5, color: Color(0xB8FFFFFF)),
                ),
              ),
              GestureDetector(
                onTap: _asking
                    ? null
                    : () {
                        setState(() {
                          _messages.clear();
                          _conversationId = null;
                        });
                      },
                child: const Padding(
                  padding: EdgeInsets.symmetric(horizontal: 2, vertical: 2),
                  child: Text(
                    '清空',
                    style: TextStyle(
                      fontSize: 10.5,
                      color: Color(0xCCFFFFFF),
                      decoration: TextDecoration.underline,
                      decorationColor: Color(0xCCFFFFFF),
                    ),
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 4),
          Flexible(
            child: SingleChildScrollView(
              controller: _chatScrollController,
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  for (final message in _messages)
                    Padding(
                      padding: const EdgeInsets.only(top: 6),
                      child: Align(
                        alignment: message.isUser
                            ? Alignment.centerRight
                            : Alignment.centerLeft,
                        child: Container(
                          constraints: BoxConstraints(maxWidth: maxWidth),
                          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
                          decoration: BoxDecoration(
                            color: message.isUser
                                ? Colors.white.withValues(alpha: 0.2)
                                : message.isError
                                    ? const Color(0xFFFEF2F2)
                                    : Colors.white,
                            borderRadius: BorderRadius.circular(10),
                          ),
                          child: Text(
                            message.content,
                            style: TextStyle(
                              fontSize: 13,
                              height: 1.45,
                              color: message.isUser
                                  ? Colors.white
                                  : message.isError
                                      ? const Color(0xFFB91C1C)
                                      : AppColors.text,
                            ),
                          ),
                        ),
                      ),
                    ),
                  if (_asking)
                    Padding(
                      padding: const EdgeInsets.only(top: 6),
                      child: Align(
                        alignment: Alignment.centerLeft,
                        child: Container(
                          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
                          decoration: BoxDecoration(
                            color: Colors.white,
                            borderRadius: BorderRadius.circular(10),
                          ),
                          child: const Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              SizedBox(
                                width: 13,
                                height: 13,
                                child: CircularProgressIndicator(strokeWidth: 2),
                              ),
                              SizedBox(width: 7),
                              Text(
                                'AI 正在思考…',
                                style: TextStyle(fontSize: 13, color: AppColors.textSecondary),
                              ),
                            ],
                          ),
                        ),
                      ),
                    ),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildComposer() {
    return Container(
      padding: const EdgeInsets.fromLTRB(12, 3, 4, 3),
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(12),
        boxShadow: const [
          BoxShadow(color: Color(0x1F0F172A), blurRadius: 8, offset: Offset(0, 2)),
        ],
      ),
      child: Row(
        children: [
          Expanded(
            child: TextField(
              controller: _inputController,
              enabled: !_asking,
              minLines: 1,
              maxLines: 2,
              textInputAction: TextInputAction.send,
              onChanged: (_) => setState(() {}),
              onSubmitted: (_) => _ask(),
              style: const TextStyle(fontSize: 14, color: AppColors.text),
              decoration: const InputDecoration(
                isDense: true,
                filled: false,
                border: InputBorder.none,
                enabledBorder: InputBorder.none,
                focusedBorder: InputBorder.none,
                disabledBorder: InputBorder.none,
                contentPadding: EdgeInsets.symmetric(vertical: 9),
                hintText: '问 AI 助手：今天先做什么、下一场会议准备什么…',
                hintStyle: TextStyle(fontSize: 13.5, color: Color(0xFF94A3B8)),
              ),
            ),
          ),
          const SizedBox(width: 4),
          InkWell(
            borderRadius: BorderRadius.circular(9),
            onTap: _asking || _inputController.text.trim().isEmpty ? null : () => _ask(),
            child: Container(
              width: 34,
              height: 34,
              alignment: Alignment.center,
              decoration: BoxDecoration(
                color: _asking || _inputController.text.trim().isEmpty
                    ? AppColors.accent.withValues(alpha: 0.4)
                    : AppColors.accent,
                borderRadius: BorderRadius.circular(9),
              ),
              child: const Icon(Icons.send_rounded, size: 17, color: Colors.white),
            ),
          ),
        ],
      ),
    );
  }

  /* ------------------------------- 每日工作内容 ------------------------------ */

  Widget _sectionHeader({
    required IconData icon,
    required Color color,
    required String title,
    int? count,
    List<Widget> trailing = const [],
  }) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(4, 0, 4, 8),
      child: Row(
        children: [
          Container(
            width: 22,
            height: 22,
            alignment: Alignment.center,
            decoration: BoxDecoration(
              color: color.withValues(alpha: 0.1),
              borderRadius: BorderRadius.circular(7),
            ),
            child: Icon(icon, size: 14, color: color),
          ),
          const SizedBox(width: 6),
          Text(
            title,
            style: const TextStyle(
              fontSize: 13,
              fontWeight: FontWeight.w600,
              color: AppColors.textSecondary,
            ),
          ),
          if (count != null) ...[
            const SizedBox(width: 5),
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1),
              decoration: BoxDecoration(
                color: AppColors.bgApp,
                borderRadius: BorderRadius.circular(20),
              ),
              child: Text(
                '$count',
                style: const TextStyle(
                  fontSize: 11,
                  fontWeight: FontWeight.w500,
                  color: AppColors.textTertiary,
                ),
              ),
            ),
          ],
          const Spacer(),
          ...trailing,
        ],
      ),
    );
  }

  Widget _card({required Widget child}) {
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

  Widget _loadingRow(String text) {
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 13, vertical: 15),
      child: Row(
        children: [
          const SizedBox(
            width: 14,
            height: 14,
            child: CircularProgressIndicator(strokeWidth: 2),
          ),
          const SizedBox(width: 8),
          Text(text, style: const TextStyle(fontSize: 12.5, color: AppColors.textTertiary)),
        ],
      ),
    );
  }

  Widget _errorRow() {
    return _infoRow(
      icon: Icons.cloud_off_rounded,
      text: '今日内容加载失败：${_error ?? '请稍后重试'}',
      action: TextButton(onPressed: () => _load(), child: const Text('重试')),
    );
  }

  Widget _infoRow({
    required IconData icon,
    required String text,
    Widget? action,
  }) {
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
              style: const TextStyle(fontSize: 12.5, height: 1.4, color: AppColors.textTertiary),
            ),
          ),
          ?action,
        ],
      ),
    );
  }

  Widget _buildTodos(BuildContext context) {
    final brief = _brief;
    final todos = brief?.todos ?? const <DailyTodoItem>[];
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        _sectionHeader(
          icon: Icons.check_rounded,
          color: const Color(0xFF0D9488),
          title: '今日待办',
          count: brief == null ? null : todos.length,
          trailing: [
            TextButton(
              onPressed: () => openGroupFeature(
                context,
                widget.ctx,
                initialTab: 1,
                pickerTitle: '选择群聊查看待办',
              ),
              style: TextButton.styleFrom(
                minimumSize: const Size(0, 28),
                padding: const EdgeInsets.symmetric(horizontal: 8),
                tapTargetSize: MaterialTapTargetSize.shrinkWrap,
              ),
              child: const Text('群待办', style: TextStyle(fontSize: 12.5)),
            ),
          ],
        ),
        _card(
          child: _loading && brief == null
              ? _loadingRow('正在整理今日待办…')
              : (_error != null && brief == null)
                  ? _errorRow()
                  : todos.isEmpty
                      ? _infoRow(
                          icon: Icons.check_circle_outline_rounded,
                          text: '今天没有待处理的待办，保持专注',
                        )
                      : Column(
                          children: [
                            for (var i = 0; i < todos.length; i++) ...[
                              if (i > 0) const Divider(height: 1, indent: 12),
                              _buildTodoRow(todos[i]),
                            ],
                          ],
                        ),
        ),
      ],
    );
  }

  Widget _buildTodoRow(DailyTodoItem todo) {
    final busy = _completingTodoId == todo.id;
    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 10, 8, 10),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.center,
        children: [
          InkWell(
            borderRadius: BorderRadius.circular(7),
            onTap: _completingTodoId != null ? null : () => _completeTodo(todo),
            child: Container(
              width: 22,
              height: 22,
              alignment: Alignment.center,
              decoration: BoxDecoration(
                color: AppColors.surface,
                borderRadius: BorderRadius.circular(7),
                border: Border.all(color: const Color(0xFFCBD5E1), width: 1.5),
              ),
              child: busy
                  ? const SizedBox(
                      width: 12,
                      height: 12,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    )
                  : null,
            ),
          ),
          const SizedBox(width: 10),
          Expanded(
            child: InkWell(
              borderRadius: BorderRadius.circular(8),
              onTap: () => _openTodoSource(todo),
              child: Padding(
                padding: const EdgeInsets.symmetric(vertical: 2),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        Flexible(
                          child: Text(
                            todo.text,
                            maxLines: 2,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(
                              fontSize: 14,
                              height: 1.35,
                              fontWeight: FontWeight.w500,
                              color: AppColors.text,
                            ),
                          ),
                        ),
                        if (todo.isHigh) ...[
                          const SizedBox(width: 6),
                          _SmallTag(
                            label: '优先',
                            background: AppColors.dangerSoft,
                            foreground: AppColors.danger,
                          ),
                        ],
                        const SizedBox(width: 6),
                        _SmallTag(label: todo.isAssignee ? '指派给我' : '我创建'),
                      ],
                    ),
                    const SizedBox(height: 3),
                    Text(
                      [
                        if (todo.reason.isNotEmpty) todo.reason,
                        todo.conversationName,
                      ].join(' · '),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontSize: 11.5, color: AppColors.textTertiary),
                    ),
                  ],
                ),
              ),
            ),
          ),
          const Icon(Icons.chevron_right_rounded, size: 18, color: AppColors.textQuaternary),
        ],
      ),
    );
  }

  Widget _buildEvents(BuildContext context) {
    final brief = _brief;
    final events = brief?.importantEvents ?? const <DailyImportantEvent>[];
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        _sectionHeader(
          icon: Icons.auto_awesome_rounded,
          color: AppColors.danger,
          title: '重要事件',
          count: brief == null ? null : events.length,
        ),
        _card(
          child: _loading && brief == null
              ? _loadingRow('正在筛选重要事件…')
              : (_error != null && brief == null)
                  ? _errorRow()
                  : events.isEmpty
                      ? _infoRow(
                          icon: Icons.inbox_outlined,
                          text: '暂无需要特别关注的事件',
                        )
                      : Column(
                          children: [
                            for (var i = 0; i < events.length; i++) ...[
                              if (i > 0) const Divider(height: 1, indent: 56),
                              _buildEventRow(events[i]),
                            ],
                          ],
                        ),
        ),
      ],
    );
  }

  Widget _buildEventRow(DailyImportantEvent event) {
    final (icon, color) = switch (event.type) {
      'announcement' => (Icons.campaign_outlined, AppColors.warning),
      'missed_call' => (Icons.phone_missed_rounded, AppColors.danger),
      _ => (Icons.alternate_email_rounded, AppColors.accent),
    };
    final time = event.createdAt == null ? '' : formatConversationTime(event.createdAt);
    return InkWell(
      onTap: () => _openEvent(event),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(12, 10, 8, 10),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.center,
          children: [
            Container(
              width: 34,
              height: 34,
              alignment: Alignment.center,
              decoration: BoxDecoration(
                color: color.withValues(alpha: 0.1),
                borderRadius: BorderRadius.circular(9),
              ),
              child: Icon(icon, size: 18, color: color),
            ),
            const SizedBox(width: 10),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    event.title,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(
                      fontSize: 14,
                      fontWeight: FontWeight.w500,
                      color: AppColors.text,
                    ),
                  ),
                  if (event.detail.isNotEmpty) ...[
                    const SizedBox(height: 2),
                    Text(
                      event.detail,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontSize: 12, color: AppColors.textTertiary),
                    ),
                  ],
                  const SizedBox(height: 4),
                  Row(
                    children: [
                      _SmallTag(label: event.typeLabel),
                      if (event.reason.isNotEmpty) ...[
                        const SizedBox(width: 6),
                        Expanded(
                          child: Text(
                            event.reason,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(fontSize: 11, color: AppColors.textTertiary),
                          ),
                        ),
                      ] else
                        const Spacer(),
                      if (time.isNotEmpty) ...[
                        const SizedBox(width: 6),
                        Text(
                          time,
                          style: const TextStyle(fontSize: 11, color: AppColors.textQuaternary),
                        ),
                      ],
                    ],
                  ),
                ],
              ),
            ),
            const SizedBox(width: 4),
            const Icon(Icons.chevron_right_rounded, size: 18, color: AppColors.textQuaternary),
          ],
        ),
      ),
    );
  }

  Widget _buildMeetings(BuildContext context) {
    final brief = _brief;
    final meetings = brief?.meetings ?? const <DailyMeetingItem>[];
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        _sectionHeader(
          icon: Icons.event_outlined,
          color: const Color(0xFF7C3AED),
          title: '会议与日程',
          count: brief == null ? null : meetings.length,
          trailing: [
            IconButton(
              tooltip: '新建日程',
              onPressed: _createEvent,
              visualDensity: VisualDensity.compact,
              icon: const Icon(Icons.add_rounded, size: 19, color: AppColors.textTertiary),
            ),
            TextButton(
              onPressed: () => Navigator.of(context).push<void>(
                MaterialPageRoute<void>(builder: (_) => const SchedulePage()),
              ),
              style: TextButton.styleFrom(
                minimumSize: const Size(0, 28),
                padding: const EdgeInsets.symmetric(horizontal: 8),
                tapTargetSize: MaterialTapTargetSize.shrinkWrap,
              ),
              child: const Text('全部日程', style: TextStyle(fontSize: 12.5)),
            ),
          ],
        ),
        _card(
          child: _loading && brief == null
              ? _loadingRow('正在整理会议与日程…')
              : (_error != null && brief == null)
                  ? _errorRow()
                  : meetings.isEmpty
                      ? _infoRow(
                          icon: Icons.event_available_outlined,
                          text: '今天没有会议或日程',
                          action: TextButton(onPressed: _createEvent, child: const Text('新建')),
                        )
                      : Column(
                          children: [
                            for (var i = 0; i < meetings.length; i++) ...[
                              if (i > 0) const Divider(height: 1, indent: 12),
                              _buildMeetingRow(meetings[i]),
                            ],
                          ],
                        ),
        ),
      ],
    );
  }

  Widget _buildMeetingRow(DailyMeetingItem meeting) {
    final statusColor = meeting.isOngoing
        ? AppColors.success
        : meeting.isEnded
            ? AppColors.textQuaternary
            : AppColors.accent;
    final statusBg = meeting.isOngoing
        ? AppColors.successSoft
        : meeting.isEnded
            ? AppColors.bgApp
            : AppColors.accentSoft;
    final meta = [
      if (meeting.location.isNotEmpty) meeting.location,
      if (meeting.tip.isNotEmpty) meeting.tip,
    ].join(' · ');
    return Opacity(
      opacity: meeting.isEnded ? 0.72 : 1,
      child: InkWell(
        onTap: () => _openMeeting(meeting),
        child: Padding(
          padding: const EdgeInsets.fromLTRB(12, 11, 8, 11),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              SizedBox(
                width: 86,
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.end,
                  children: [
                    Text(
                      meeting.clockLabel,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        fontSize: 13,
                        fontWeight: FontWeight.w600,
                        color: AppColors.text,
                      ),
                    ),
                    const SizedBox(height: 3),
                    Container(
                      padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 1),
                      decoration: BoxDecoration(
                        color: statusBg,
                        borderRadius: BorderRadius.circular(5),
                      ),
                      child: Text(
                        meeting.statusLabel,
                        style: TextStyle(fontSize: 10, color: statusColor),
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(width: 10),
              Container(
                width: 3,
                height: 40,
                margin: const EdgeInsets.only(top: 1),
                decoration: BoxDecoration(
                  color: meeting.isOngoing
                      ? AppColors.success
                      : meeting.isEnded
                          ? const Color(0xFFCBD5E1)
                          : AppColors.accent,
                  borderRadius: BorderRadius.circular(2),
                ),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        Flexible(
                          child: Text(
                            meeting.title,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(
                              fontSize: 14,
                              fontWeight: FontWeight.w500,
                              color: AppColors.text,
                            ),
                          ),
                        ),
                        const SizedBox(width: 5),
                        _SmallTag(label: meeting.isCall ? '会议' : '日程'),
                      ],
                    ),
                    if (meta.isNotEmpty) ...[
                      const SizedBox(height: 2),
                      Text(
                        meta,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(fontSize: 12, color: AppColors.textTertiary),
                      ),
                    ],
                    if (meeting.description.isNotEmpty) ...[
                      const SizedBox(height: 2),
                      Text(
                        meeting.description,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(fontSize: 12, color: AppColors.textTertiary),
                      ),
                    ],
                  ],
                ),
              ),
              const SizedBox(width: 4),
              const Padding(
                padding: EdgeInsets.only(top: 2),
                child: Icon(Icons.chevron_right_rounded, size: 18, color: AppColors.textQuaternary),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildSummary(BuildContext context) {
    final brief = _brief;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        _sectionHeader(
          icon: Icons.notes_rounded,
          color: AppColors.accent,
          title: '今日总结',
        ),
        Container(
          width: double.infinity,
          padding: const EdgeInsets.fromLTRB(14, 13, 14, 13),
          decoration: BoxDecoration(
            color: AppColors.surface,
            borderRadius: BorderRadius.circular(AppRadius.lg),
            border: Border.all(color: AppColors.borderWeak),
          ),
          child: _loading && brief == null
              ? _loadingRow('AI 正在生成今日总结…')
              : brief == null
                  ? _infoRow(
                      icon: Icons.notes_rounded,
                      text: _error == null ? '今日总结将在内容加载后生成' : '今日总结暂不可用',
                    )
                  : Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          brief.summaryText.isEmpty
                              ? '今天暂无待办、会议和重要事件，可以整理一下近期笔记或规划明天的工作。'
                              : brief.summaryText,
                          style: const TextStyle(
                            fontSize: 14,
                            height: 1.65,
                            color: AppColors.text,
                          ),
                        ),
                        if (brief.suggestions.isNotEmpty) ...[
                          const SizedBox(height: 10),
                          const Divider(height: 1),
                          const SizedBox(height: 8),
                          const Text(
                            '建议',
                            style: TextStyle(
                              fontSize: 11.5,
                              fontWeight: FontWeight.w600,
                              color: AppColors.textTertiary,
                            ),
                          ),
                          const SizedBox(height: 4),
                          for (final suggestion in brief.suggestions)
                            Padding(
                              padding: const EdgeInsets.only(top: 4),
                              child: Row(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Container(
                                    width: 4,
                                    height: 4,
                                    margin: const EdgeInsets.only(top: 7),
                                    decoration: const BoxDecoration(
                                      color: AppColors.accent,
                                      shape: BoxShape.circle,
                                    ),
                                  ),
                                  const SizedBox(width: 6),
                                  Expanded(
                                    child: Text(
                                      suggestion,
                                      style: const TextStyle(
                                        fontSize: 13,
                                        height: 1.45,
                                        color: AppColors.text2,
                                      ),
                                    ),
                                  ),
                                ],
                              ),
                            ),
                        ],
                        const SizedBox(height: 10),
                        Text(
                          brief.stats.todosDoneToday > 0
                              ? '已完成 ${brief.stats.todosDoneToday} 项待办 · 基于今日工作内容由 AI 生成，可点击顶部「重新分析」更新'
                              : '基于今日工作内容由 AI 生成，可点击顶部「重新分析」更新',
                          style: const TextStyle(fontSize: 11, color: AppColors.textQuaternary),
                        ),
                      ],
                    ),
        ),
      ],
    );
  }
}

/* --------------------------------- 小组件 --------------------------------- */

class _OnlineDot extends StatelessWidget {
  const _OnlineDot();

  @override
  Widget build(BuildContext context) {
    return Container(
      width: 5,
      height: 5,
      decoration: const BoxDecoration(color: Color(0xFF86EFAC), shape: BoxShape.circle),
    );
  }
}

class _AiGhostButton extends StatelessWidget {
  final String tooltip;
  final IconData icon;
  final VoidCallback? onTap;
  final bool busy;

  const _AiGhostButton({
    required this.tooltip,
    required this.icon,
    required this.onTap,
    this.busy = false,
  });

  @override
  Widget build(BuildContext context) {
    return Tooltip(
      message: tooltip,
      child: InkWell(
        borderRadius: BorderRadius.circular(9),
        onTap: onTap,
        child: Container(
          width: 30,
          height: 30,
          alignment: Alignment.center,
          decoration: BoxDecoration(
            color: Colors.white.withValues(alpha: 0.12),
            borderRadius: BorderRadius.circular(9),
            border: Border.all(color: Colors.white.withValues(alpha: 0.2)),
          ),
          child: busy
              ? const SizedBox(
                  width: 14,
                  height: 14,
                  child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white),
                )
              : Icon(icon, size: 15, color: Colors.white),
        ),
      ),
    );
  }
}

class _AiPromptChip extends StatelessWidget {
  final String label;
  final VoidCallback? onTap;

  const _AiPromptChip({required this.label, required this.onTap});

  @override
  Widget build(BuildContext context) {
    return InkWell(
      borderRadius: BorderRadius.circular(999),
      onTap: onTap,
      child: Opacity(
        opacity: onTap == null ? 0.55 : 1,
        child: Container(
          height: 27,
          padding: const EdgeInsets.symmetric(horizontal: 10),
          decoration: BoxDecoration(
            color: Colors.white.withValues(alpha: 0.13),
            borderRadius: BorderRadius.circular(999),
            border: Border.all(color: Colors.white.withValues(alpha: 0.18)),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(
                label,
                style: const TextStyle(
                  fontSize: 11.5,
                  fontWeight: FontWeight.w500,
                  color: Color(0xF0FFFFFF),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _WhiteSmallButton extends StatelessWidget {
  final String label;
  final VoidCallback? onTap;

  const _WhiteSmallButton({required this.label, required this.onTap});

  @override
  Widget build(BuildContext context) {
    return InkWell(
      borderRadius: BorderRadius.circular(7),
      onTap: onTap,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 4),
        decoration: BoxDecoration(
          color: Colors.white,
          borderRadius: BorderRadius.circular(7),
        ),
        child: Text(
          label,
          style: const TextStyle(
            fontSize: 12,
            fontWeight: FontWeight.w600,
            color: AppColors.accent,
          ),
        ),
      ),
    );
  }
}

class _SmallTag extends StatelessWidget {
  final String label;
  final Color? background;
  final Color? foreground;

  const _SmallTag({
    required this.label,
    this.background,
    this.foreground,
  });

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 1),
      decoration: BoxDecoration(
        color: background ?? AppColors.bgApp,
        borderRadius: BorderRadius.circular(5),
      ),
      child: Text(
        label,
        style: TextStyle(
          fontSize: 10,
          fontWeight: FontWeight.w500,
          color: foreground ?? AppColors.textTertiary,
        ),
      ),
    );
  }
}
