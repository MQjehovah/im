import 'package:flutter/material.dart';

import '../../app.dart';
import '../chat/conversations_page.dart';
import '../contacts/contacts_page.dart';
import '../me/me_page.dart';

class HomePage extends StatefulWidget {
  const HomePage({super.key});

  @override
  State<HomePage> createState() => _HomePageState();
}

class _HomePageState extends State<HomePage> {
  int _index = 0;

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context);
    final unread = state.totalUnread;
    return Scaffold(
      body: IndexedStack(
        index: _index,
        children: const [
          ConversationsPage(),
          ContactsPage(),
          MePage(),
        ],
      ),
      bottomNavigationBar: NavigationBar(
        selectedIndex: _index,
        onDestinationSelected: (i) => setState(() => _index = i),
        destinations: [
          NavigationDestination(
            icon: unread > 0
                ? Badge(label: Text(unread > 99 ? '99+' : '$unread'), child: const Icon(Icons.chat_bubble_outline_rounded))
                : const Icon(Icons.chat_bubble_outline_rounded),
            selectedIcon: unread > 0
                ? Badge(label: Text(unread > 99 ? '99+' : '$unread'), child: const Icon(Icons.chat_bubble_rounded))
                : const Icon(Icons.chat_bubble_rounded),
            label: '消息',
          ),
          const NavigationDestination(
            icon: Icon(Icons.people_outline_rounded),
            selectedIcon: Icon(Icons.people_rounded),
            label: '通讯录',
          ),
          const NavigationDestination(
            icon: Icon(Icons.person_outline_rounded),
            selectedIcon: Icon(Icons.person_rounded),
            label: '我的',
          ),
        ],
      ),
    );
  }
}
