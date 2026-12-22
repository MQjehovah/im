import 'dart:async';

import 'package:flutter/material.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../../app.dart';
import '../../core/models.dart';
import '../../state/app_state.dart';
import '../../theme/app_theme.dart';
import '../../widgets/app_empty.dart';
import '../../widgets/user_avatar.dart';
import '../chat/chat_page.dart';

/// 全局/会话内消息搜索页。
/// - `pickResult` 为 true 时选中结果通过 Navigator.pop 返回（供聊天页加载定位）；
/// - 否则直接打开对应会话并定位到该条消息。
class SearchPage extends StatefulWidget {
  final String? conversationId;
  final String? title;
  final bool pickResult;

  const SearchPage({super.key, this.conversationId, this.title, this.pickResult = false});

  @override
  State<SearchPage> createState() => _SearchPageState();
}

class _SearchPageState extends State<SearchPage> {
  static const _historyKey = 'im_mobile_search_history';
  static const _minChars = 2;

  final TextEditingController _controller = TextEditingController();
  final FocusNode _focus = FocusNode();
  Timer? _debounce;
  int _seq = 0;

  List<SearchHit> _hits = [];
  String? _nextCursor;
  bool _loading = false;
  bool _loadingMore = false;
  bool _searched = false;
  String? _error;
  List<String> _history = [];

  @override
  void initState() {
    super.initState();
    _loadHistory();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) _focus.requestFocus();
    });
  }

  @override
  void dispose() {
    _debounce?.cancel();
    _controller.dispose();
    _focus.dispose();
    super.dispose();
  }

  Future<void> _loadHistory() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      final raw = prefs.getStringList(_historyKey) ?? const [];
      if (!mounted) return;
      setState(() => _history = raw.take(10).toList());
    } catch (_) {}
  }

  Future<void> _remember(String q) async {
    try {
      final prefs = await SharedPreferences.getInstance();
      final next = [q, ..._history.where((item) => item != q)].take(10).toList();
      await prefs.setStringList(_historyKey, next);
      if (mounted) setState(() => _history = next);
    } catch (_) {}
  }

  Future<void> _clearHistory() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      await prefs.remove(_historyKey);
    } catch (_) {}
    if (mounted) setState(() => _history = []);
  }

  void _onChanged(String value) {
    _debounce?.cancel();
    final q = value.trim();
    if (!mounted) return;
    setState(() {});
    if (q.length < _minChars) {
      setState(() {
        _hits = [];
        _nextCursor = null;
        _searched = false;
        _loading = false;
        _error = null;
      });
      return;
    }
    _debounce = Timer(const Duration(milliseconds: 320), () => _search(q));
  }

  Future<void> _search(String raw, {bool append = false}) async {
    final q = raw.trim();
    if (q.length < _minChars) return;
    final seq = ++_seq;
    setState(() {
      if (append) {
        _loadingMore = true;
      } else {
        _loading = true;
        _error = null;
        _searched = true;
        _hits = [];
        _nextCursor = null;
      }
    });
    try {
      final app = AppScope.of(context);
      final data = await app.api.searchMessages(
        q: q,
        conversationId: widget.conversationId,
        limit: 20,
        cursor: append ? _nextCursor : null,
      );
      if (!mounted || seq != _seq) return;
      final items = (data['results'] as List? ?? const []).cast<SearchHit>();
      setState(() {
        _hits = append ? [..._hits, ...items] : items;
        _nextCursor = data['nextCursor'] as String?;
        _loading = false;
        _loadingMore = false;
      });
      if (!append) unawaited(_remember(q));
    } catch (e) {
      if (!mounted || seq != _seq) return;
      setState(() {
        _error = AppState.messageOf(e);
        _loading = false;
        _loadingMore = false;
      });
    }
  }

  void _select(SearchHit hit) {
    if (widget.pickResult) {
      Navigator.of(context).pop(hit);
      return;
    }
    Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => ChatPage(conversationId: hit.conversationId, focusSeq: hit.seq),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final q = _controller.text.trim();
    final ready = q.length >= _minChars;
    return Scaffold(
      appBar: AppBar(
        title: Text(widget.title ?? '搜索消息'),
        titleTextStyle: const TextStyle(
          fontSize: 17,
          fontWeight: FontWeight.w700,
          color: AppColors.text,
        ),
      ),
      body: Column(
        children: [
          Container(
            color: AppColors.surface,
            padding: const EdgeInsets.fromLTRB(14, 4, 14, 12),
            child: TextField(
              controller: _controller,
              focusNode: _focus,
              onChanged: _onChanged,
              onSubmitted: (value) => _search(value),
              textInputAction: TextInputAction.search,
              decoration: InputDecoration(
                hintText: widget.conversationId == null
                    ? '搜索消息正文或附件名（至少 2 个字）'
                    : '在当前会话中搜索（至少 2 个字）',
                prefixIcon: const Icon(Icons.search_rounded, size: 20),
                suffixIcon: _controller.text.isEmpty
                    ? null
                    : IconButton(
                        tooltip: '清空',
                        icon: const Icon(Icons.close_rounded, size: 18),
                        onPressed: () {
                          _controller.clear();
                          _onChanged('');
                          setState(() {});
                        },
                      ),
              ),
            ),
          ),
          Expanded(child: _buildBody(q, ready)),
        ],
      ),
    );
  }

  Widget _buildBody(String q, bool ready) {
    if (!ready) {
      if (_history.isEmpty) {
        return const AppEmpty(
          icon: Icons.manage_search_rounded,
          title: '搜索历史消息',
          subtitle: '输入至少 2 个字，支持消息正文与附件文件名',
        );
      }
      return ListView(
        padding: const EdgeInsets.fromLTRB(14, 12, 14, 24),
        children: [
          Row(
            children: [
              const Text(
                '最近搜索',
                style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: AppColors.textSecondary),
              ),
              const Spacer(),
              TextButton(
                onPressed: _clearHistory,
                style: TextButton.styleFrom(
                  minimumSize: const Size(0, 32),
                  padding: const EdgeInsets.symmetric(horizontal: 8),
                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                ),
                child: const Text('清空', style: TextStyle(fontSize: 12.5)),
              ),
            ],
          ),
          const SizedBox(height: 4),
          Wrap(
            spacing: 8,
            runSpacing: 8,
            children: [
              for (final item in _history)
                ActionChip(
                  label: Text(item),
                  backgroundColor: AppColors.surface,
                  side: const BorderSide(color: AppColors.borderWeak),
                  labelStyle: const TextStyle(fontSize: 13, color: AppColors.text2),
                  onPressed: () {
                    _controller.text = item;
                    _controller.selection = TextSelection.collapsed(offset: item.length);
                    _search(item);
                  },
                ),
            ],
          ),
        ],
      );
    }
    if (_loading) {
      return const Center(child: CircularProgressIndicator(strokeWidth: 2.5));
    }
    if (_error != null) {
      return ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        children: [
          const SizedBox(height: 60),
          AppErrorBanner(message: _error!, onRetry: () => _search(q)),
        ],
      );
    }
    if (_searched && _hits.isEmpty) {
      return AppEmpty(
        icon: Icons.search_off_rounded,
        title: '没有找到相关消息',
        subtitle: '换个关键词试试，支持搜正文和附件文件名',
        action: OutlinedButton(
          onPressed: () => _search(q),
          child: const Text('重新搜索'),
        ),
      );
    }
    return ListView.separated(
      padding: const EdgeInsets.symmetric(vertical: 6),
      itemCount: _hits.length + (_nextCursor != null ? 1 : 0),
      separatorBuilder: (_, _) => const Divider(height: 1, indent: 60),
      itemBuilder: (context, index) {
        if (index >= _hits.length) {
          return Padding(
            padding: const EdgeInsets.symmetric(vertical: 10),
            child: Center(
              child: TextButton(
                onPressed: _loadingMore ? null : () => _search(q, append: true),
                child: Text(_loadingMore ? '加载中…' : '加载更多'),
              ),
            ),
          );
        }
        final hit = _hits[index];
        final snippet = hit.text.trim().isNotEmpty
            ? hit.text.trim()
            : (hit.attachmentName != null && hit.attachmentName!.isNotEmpty
                ? '[文件] ${hit.attachmentName}'
                : '[无文字内容]');
        return InkWell(
          onTap: () => _select(hit),
          child: Padding(
            padding: const EdgeInsets.fromLTRB(14, 10, 14, 10),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                UserAvatar(name: hit.senderName, seed: hit.senderId, size: 38),
                const SizedBox(width: 11),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        children: [
                          Flexible(
                            child: Text(
                              hit.displayConversation,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: const TextStyle(
                                fontSize: 13.5,
                                fontWeight: FontWeight.w600,
                                color: AppColors.text,
                              ),
                            ),
                          ),
                          const SizedBox(width: 6),
                          Text(
                            hit.senderName,
                            style: const TextStyle(fontSize: 12, color: AppColors.textTertiary),
                          ),
                          const Spacer(),
                          Text(
                            formatMessageTime(hit.createdAt),
                            style: const TextStyle(fontSize: 11, color: AppColors.textQuaternary),
                          ),
                        ],
                      ),
                      const SizedBox(height: 4),
                      Text.rich(
                        _highlight(snippet, q),
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(fontSize: 13.5, height: 1.45, color: AppColors.textSecondary),
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
        );
      },
    );
  }

  TextSpan _highlight(String text, String q) {
    final needle = q.trim().toLowerCase();
    if (needle.isEmpty) return TextSpan(text: text);
    final spans = <TextSpan>[];
    final lower = text.toLowerCase();
    var index = 0;
    while (index < text.length) {
      final at = lower.indexOf(needle, index);
      if (at < 0) {
        spans.add(TextSpan(text: text.substring(index)));
        break;
      }
      if (at > index) spans.add(TextSpan(text: text.substring(index, at)));
      spans.add(
        TextSpan(
          text: text.substring(at, at + needle.length),
          style: const TextStyle(color: AppColors.accent, fontWeight: FontWeight.w700),
        ),
      );
      index = at + needle.length;
    }
    return TextSpan(children: spans);
  }
}
