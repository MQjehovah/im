import 'package:flutter/material.dart';

import '../../app.dart';
import '../../theme/app_theme.dart';
import '../contacts/contacts_page.dart';
import '../me/me_page.dart';
import '../messages/messages_page.dart';
import '../workbench/workbench_page.dart';

class HomePage extends StatefulWidget {
  const HomePage({super.key});

  @override
  State<HomePage> createState() => _HomePageState();
}

class _HomePageState extends State<HomePage> {
  int _index = 0;
  final GlobalKey<MessagesPageState> _messagesKey =
      GlobalKey<MessagesPageState>();

  void _openMessagesTab(int tab) {
    setState(() => _index = 0);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _messagesKey.currentState?.showTab(tab);
    });
  }

  void _openTab(int index) {
    if (index == 0) {
      _openMessagesTab(0);
      return;
    }
    if (index < 0 || index > 3) return;
    setState(() => _index = index);
  }

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context);
    final unread = state.totalUnread;
    final missed = state.unseenMissedCount;
    final messageBadge = unread > 0 ? unread : missed;
    return Scaffold(
      body: IndexedStack(
        index: _index,
        children: [
          MessagesPage(key: _messagesKey),
          WorkbenchPage(
            onOpenTab: _openTab,
            onOpenCalls: () => _openMessagesTab(1),
          ),
          const ContactsPage(),
          const MePage(),
        ],
      ),
      bottomNavigationBar: Container(
        decoration: const BoxDecoration(
          border: Border(
            top: BorderSide(color: AppColors.borderWeak, width: 0.6),
          ),
        ),
        child: NavigationBar(
          selectedIndex: _index,
          onDestinationSelected: (i) => setState(() => _index = i),
          labelBehavior: NavigationDestinationLabelBehavior.alwaysShow,
          destinations: [
            NavigationDestination(
              icon: Badge(
                isLabelVisible: messageBadge > 0,
                label: Text(messageBadge > 99 ? '99+' : '$messageBadge'),
                child: const Icon(Icons.chat_bubble_outline_rounded),
              ),
              selectedIcon: Badge(
                isLabelVisible: messageBadge > 0,
                label: Text(messageBadge > 99 ? '99+' : '$messageBadge'),
                child: const Icon(Icons.chat_bubble_rounded),
              ),
              label: '消息',
            ),
            const NavigationDestination(
              icon: Icon(Icons.dashboard_customize_outlined),
              selectedIcon: Icon(Icons.dashboard_customize_rounded),
              label: '工作台',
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
