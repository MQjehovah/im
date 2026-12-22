import 'package:flutter/material.dart';

import '../../app.dart';
import '../../theme/app_theme.dart';
import '../calls/calls_page.dart';
import '../chat/conversations_page.dart';
import '../contacts/contacts_page.dart';
import '../me/me_page.dart';
import '../workbench/workbench_page.dart';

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
    final missed = state.unseenMissedCount;
    return Scaffold(
      body: IndexedStack(
        index: _index,
        children: [
          const ConversationsPage(),
          WorkbenchPage(onOpenTab: (i) => setState(() => _index = i)),
          CallsPage(active: _index == 2),
          const ContactsPage(),
          const MePage(),
        ],
      ),
      bottomNavigationBar: Container(
        decoration: const BoxDecoration(
          border: Border(top: BorderSide(color: AppColors.borderWeak, width: 0.6)),
        ),
        child: NavigationBar(
          selectedIndex: _index,
          onDestinationSelected: (i) => setState(() => _index = i),
          labelBehavior: NavigationDestinationLabelBehavior.alwaysShow,
          destinations: [
            NavigationDestination(
              icon: Badge(
                isLabelVisible: unread > 0,
                label: Text(unread > 99 ? '99+' : '$unread'),
                child: const Icon(Icons.chat_bubble_outline_rounded),
              ),
              selectedIcon: Badge(
                isLabelVisible: unread > 0,
                label: Text(unread > 99 ? '99+' : '$unread'),
                child: const Icon(Icons.chat_bubble_rounded),
              ),
              label: '消息',
            ),
            const NavigationDestination(
              icon: Icon(Icons.dashboard_customize_outlined),
              selectedIcon: Icon(Icons.dashboard_customize_rounded),
              label: '工作台',
            ),
            NavigationDestination(
              icon: Badge(
                isLabelVisible: missed > 0,
                label: Text(missed > 99 ? '99+' : '$missed'),
                child: const Icon(Icons.call_outlined),
              ),
              selectedIcon: Badge(
                isLabelVisible: missed > 0,
                label: Text(missed > 99 ? '99+' : '$missed'),
                child: const Icon(Icons.call_rounded),
              ),
              label: '通话',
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
      ),
    );
  }
}
