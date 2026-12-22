import 'dart:async';

import 'package:flutter/material.dart';

import '../../app.dart';
import '../../core/models.dart';
import '../../state/app_state.dart';
import '../../theme/app_theme.dart';
import '../../widgets/app_empty.dart';
import '../../widgets/presence_dot.dart';
import '../../widgets/user_avatar.dart';
import '../chat/chat_page.dart';

class ContactsPage extends StatefulWidget {
  const ContactsPage({super.key});

  @override
  State<ContactsPage> createState() => _ContactsPageState();
}

class _ContactsPageState extends State<ContactsPage> {
  final TextEditingController _searchController = TextEditingController();
  Timer? _debounce;
  AppState? _app;
  bool _loadedOnce = false;
  bool _loading = false;
  String? _error;
  List<Contact> _contacts = [];
  String? _openingUserId;
  String? _selectedDept;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final app = AppScope.of(context);
    _app = app;
    if (!_loadedOnce) {
      _loadedOnce = true;
      WidgetsBinding.instance.addPostFrameCallback((_) => _load());
    }
  }

  @override
  void dispose() {
    _debounce?.cancel();
    _searchController.dispose();
    super.dispose();
  }

  Future<void> _load([String? query]) async {
    final app = _app;
    if (app == null) return;
    final q = (query ?? _searchController.text).trim();
    if (mounted) {
      setState(() {
        _loading = true;
        _error = null;
      });
    }
    try {
      final list = await app.loadContacts(query: q);
      if (!mounted) return;
      setState(() {
        _contacts = list;
        _loading = false;
      });
      unawaited(
        app.loadPresenceFor(
          list.where((c) => c.type != 'bot' && c.id.isNotEmpty).map((c) => c.id),
        ),
      );
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = AppState.messageOf(e);
        _loading = false;
      });
    }
  }

  void _onSearchChanged(String value) {
    _debounce?.cancel();
    _debounce = Timer(const Duration(milliseconds: 320), () => _load(value));
  }

  Future<void> _openChat(Contact contact) async {
    final app = _app;
    if (app == null || _openingUserId != null) return;
    setState(() => _openingUserId = contact.id);
    try {
      final conversationId = await app.openDirect(contact.id);
      if (!mounted) return;
      await Navigator.of(context).push(
        MaterialPageRoute<void>(builder: (_) => ChatPage(conversationId: conversationId)),
      );
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(AppState.messageOf(e))),
      );
    } finally {
      if (mounted) setState(() => _openingUserId = null);
    }
  }

  @override
  Widget build(BuildContext context) {
    final app = _app;
    final selfId = app?.me?.id;
    return Scaffold(
      appBar: AppBar(
        title: const Text('通讯录'),
        actions: [
          IconButton(
            tooltip: '刷新',
            onPressed: _loading ? null : () => _load(),
            icon: const Icon(Icons.refresh_rounded, size: 21),
          ),
          const SizedBox(width: 4),
        ],
      ),
      body: Column(
        children: [
          Container(
            color: AppColors.surface,
            padding: const EdgeInsets.fromLTRB(14, 6, 14, 10),
            child: TextField(
              controller: _searchController,
              onChanged: _onSearchChanged,
              onSubmitted: _load,
              textInputAction: TextInputAction.search,
              decoration: InputDecoration(
                hintText: '搜索姓名或工号',
                prefixIcon: const Icon(Icons.search_rounded, size: 20),
                suffixIcon: _searchController.text.isEmpty
                    ? null
                    : IconButton(
                        tooltip: '清空',
                        icon: const Icon(Icons.close_rounded, size: 18),
                        onPressed: () {
                          _searchController.clear();
                          _load('');
                          setState(() {});
                        },
                      ),
              ),
            ),
          ),
          Expanded(
            child: RefreshIndicator(
              onRefresh: () => _load(),
              child: _buildList(app, selfId),
            ),
          ),
        ],
      ),
    );
  }

  List<String> _departments() {
    final set = <String>{};
    for (final c in _contacts) {
      final dept = c.dept.trim();
      if (dept.isNotEmpty) set.add(dept);
    }
    final list = set.toList()..sort();
    return list;
  }

  Widget _buildList(AppState? app, String? selfId) {
    if (_loading && _contacts.isEmpty) {
      return const AppSkeletonList(rows: 8);
    }
    if (_error != null && _contacts.isEmpty) {
      return ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        children: [
          SizedBox(height: MediaQuery.of(context).size.height * 0.15),
          AppEmpty(
            icon: Icons.cloud_off_rounded,
            title: '通讯录加载失败',
            subtitle: _error,
            action: OutlinedButton.icon(
              onPressed: () => _load(),
              icon: const Icon(Icons.refresh_rounded, size: 17),
              label: const Text('重试'),
            ),
          ),
        ],
      );
    }
    if (_contacts.isEmpty) {
      return ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        children: const [
          SizedBox(height: 120),
          AppEmpty(
            icon: Icons.people_outline_rounded,
            title: '没有找到同事',
            subtitle: '换个姓名或工号试试',
          ),
        ],
      );
    }
    final depts = _departments();
    final filtered = _selectedDept == null
        ? _contacts
        : _contacts.where((c) => c.dept.trim() == _selectedDept).toList();
    return Column(
      children: [
        if (depts.isNotEmpty)
          Container(
            height: 44,
            color: AppColors.surface,
            child: ListView(
              scrollDirection: Axis.horizontal,
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
              children: [
                _DeptChip(
                  label: '全部',
                  selected: _selectedDept == null,
                  onTap: () => setState(() => _selectedDept = null),
                ),
                for (final dept in depts)
                  _DeptChip(
                    label: dept,
                    selected: _selectedDept == dept,
                    onTap: () => setState(() => _selectedDept = dept),
                  ),
              ],
            ),
          ),
        const Divider(height: 1),
        Expanded(
          child: ListView.separated(
            physics: const AlwaysScrollableScrollPhysics(),
            padding: const EdgeInsets.symmetric(vertical: 4),
            itemCount: filtered.length,
            separatorBuilder: (_, _) => const Divider(height: 1, indent: 72),
            itemBuilder: (context, index) {
              final c = filtered[index];
              final opening = _openingUserId == c.id;
              final isBot = c.type == 'bot';
              final presence = app?.presenceOf(c.id) ?? PresenceEntry.offline;
              final avatar = UserAvatar(
                name: c.name.isEmpty ? c.ssoSub : c.name,
                seed: c.id,
                size: 44,
                square: isBot,
              );
              return Material(
                color: AppColors.surface,
                child: InkWell(
                  onTap: c.id == selfId ? null : () => _openChat(c),
                  child: Padding(
                    padding: const EdgeInsets.fromLTRB(14, 10, 14, 10),
                    child: Row(
                      children: [
                        if (isBot)
                          avatar
                        else
                          AvatarWithPresence(avatar: avatar, presence: presence),
                        const SizedBox(width: 12),
                        Expanded(
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Row(
                                children: [
                                  Flexible(
                                    child: Text(
                                      c.name.isEmpty ? c.ssoSub : c.name,
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                      style: const TextStyle(
                                        fontWeight: FontWeight.w600,
                                        fontSize: 15,
                                        color: AppColors.text,
                                      ),
                                    ),
                                  ),
                                  if (isBot)
                                    const Padding(
                                      padding: EdgeInsets.only(left: 6),
                                      child: _Badge(text: 'AI', color: AppColors.accent),
                                    ),
                                  if (c.id == selfId)
                                    const Padding(
                                      padding: EdgeInsets.only(left: 6),
                                      child: Text(
                                        '（我）',
                                        style: TextStyle(fontSize: 11, color: AppColors.textQuaternary),
                                      ),
                                    ),
                                ],
                              ),
                              const SizedBox(height: 3),
                              Text(
                                [
                                  if (c.dept.trim().isNotEmpty) c.dept.trim(),
                                  if (c.ssoSub.trim().isNotEmpty) '工号 ${c.ssoSub.trim()}',
                                ].join(' · '),
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: const TextStyle(fontSize: 12, color: AppColors.textTertiary),
                              ),
                            ],
                          ),
                        ),
                        const SizedBox(width: 8),
                        opening
                            ? const SizedBox(
                                width: 18,
                                height: 18,
                                child: CircularProgressIndicator(strokeWidth: 2),
                              )
                            : Container(
                                width: 34,
                                height: 34,
                                decoration: BoxDecoration(
                                  color: AppColors.surfaceSubtle,
                                  borderRadius: BorderRadius.circular(10),
                                ),
                                child: const Icon(
                                  Icons.chat_bubble_outline_rounded,
                                  size: 17,
                                  color: AppColors.textTertiary,
                                ),
                              ),
                      ],
                    ),
                  ),
                ),
              );
            },
          ),
        ),
      ],
    );
  }
}

class _DeptChip extends StatelessWidget {
  final String label;
  final bool selected;
  final VoidCallback onTap;

  const _DeptChip({required this.label, required this.selected, required this.onTap});

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.only(right: 8),
      child: InkWell(
        borderRadius: BorderRadius.circular(16),
        onTap: onTap,
        child: Container(
          alignment: Alignment.center,
          padding: const EdgeInsets.symmetric(horizontal: 12),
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
              fontSize: 12.5,
              fontWeight: selected ? FontWeight.w600 : FontWeight.w500,
              color: selected ? AppColors.accent : AppColors.textSecondary,
            ),
          ),
        ),
      ),
    );
  }
}

class _Badge extends StatelessWidget {
  final String text;
  final Color color;

  const _Badge({required this.text, required this.color});

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1.5),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.1),
        borderRadius: BorderRadius.circular(6),
      ),
      child: Text(
        text,
        style: TextStyle(fontSize: 10, color: color, fontWeight: FontWeight.w700),
      ),
    );
  }
}
