import 'dart:async';

import 'package:flutter/material.dart';

import '../../app.dart';
import '../../core/models.dart';
import '../../state/app_state.dart';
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
    _debounce = Timer(const Duration(milliseconds: 350), () => _load(value));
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
        title: const Text('通讯录', style: TextStyle(fontWeight: FontWeight.w700)),
        actions: [
          IconButton(
            tooltip: '刷新',
            onPressed: _loading ? null : () => _load(),
            icon: const Icon(Icons.refresh_rounded),
          ),
        ],
      ),
      body: Column(
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(14, 10, 14, 8),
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
              child: _buildList(selfId),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildList(String? selfId) {
    if (_loading && _contacts.isEmpty) {
      return const Center(child: CircularProgressIndicator());
    }
    if (_error != null && _contacts.isEmpty) {
      return ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        children: [
          const SizedBox(height: 140),
          const Icon(Icons.cloud_off_rounded, size: 48, color: Color(0xFF9CA3AF)),
          const SizedBox(height: 12),
          Center(
            child: Text(_error!, style: const TextStyle(color: Color(0xFFB91C1C))),
          ),
          const SizedBox(height: 10),
          Center(
            child: OutlinedButton(onPressed: () => _load(), child: const Text('重试')),
          ),
        ],
      );
    }
    if (_contacts.isEmpty) {
      return ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        children: const [
          SizedBox(height: 140),
          Center(child: Text('没有找到同事', style: TextStyle(color: Color(0xFF6B7280)))),
        ],
      );
    }
    return ListView.separated(
      physics: const AlwaysScrollableScrollPhysics(),
      itemCount: _contacts.length,
      separatorBuilder: (_, _) => const Divider(height: 1, indent: 68),
      itemBuilder: (context, index) {
        final c = _contacts[index];
        final opening = _openingUserId == c.id;
        return ListTile(
          contentPadding: const EdgeInsets.symmetric(horizontal: 14, vertical: 4),
          leading: UserAvatar(name: c.name, seed: c.id, size: 42),
          title: Row(
            children: [
              Flexible(
                child: Text(
                  c.name.isEmpty ? c.ssoSub : c.name,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(fontWeight: FontWeight.w600),
                ),
              ),
              if (c.type == 'bot')
                Padding(
                  padding: const EdgeInsets.only(left: 6),
                  child: Container(
                    padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1),
                    decoration: BoxDecoration(
                      color: const Color(0xFFEFF6FF),
                      borderRadius: BorderRadius.circular(8),
                    ),
                    child: const Text('AI', style: TextStyle(fontSize: 10, color: Color(0xFF2563EB), fontWeight: FontWeight.w700)),
                  ),
                ),
              if (c.id == selfId)
                const Padding(
                  padding: EdgeInsets.only(left: 6),
                  child: Text('（我）', style: TextStyle(fontSize: 11, color: Color(0xFF9CA3AF))),
                ),
            ],
          ),
          subtitle: Text(
            [
              if (c.dept.trim().isNotEmpty) c.dept.trim(),
              if (c.ssoSub.trim().isNotEmpty) '工号 ${c.ssoSub.trim()}',
            ].join(' · '),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: const TextStyle(fontSize: 12, color: Color(0xFF6B7280)),
          ),
          trailing: opening
              ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2))
              : const Icon(Icons.chat_bubble_outline_rounded, size: 19, color: Color(0xFF9CA3AF)),
          onTap: c.id == selfId ? null : () => _openChat(c),
        );
      },
    );
  }
}
