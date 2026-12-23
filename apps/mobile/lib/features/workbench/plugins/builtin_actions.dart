import 'package:flutter/material.dart';

import '../../../theme/app_theme.dart';
import '../../drive/drive_page.dart';
import '../../notes/notes_page.dart';
import '../../schedule/schedule_page.dart';
import '../../search/search_page.dart';
import '../../settings/settings_page.dart';
import '../workbench_plugin.dart';
import '../workbench_shared.dart';

/// 常用工具（宫格）动作插件。
class NotesAction extends WorkbenchActionPlugin {
  @override
  String get id => 'tools.notes';
  @override
  String get title => '笔记';
  @override
  String get slot => 'tools';
  @override
  IconData get icon => Icons.edit_note_rounded;
  @override
  Color get color => const Color(0xFF0D9488);
  @override
  int get order => 5;

  @override
  Future<void> onTap(BuildContext context, WorkbenchContext ctx) async {
    await Navigator.of(
      context,
    ).push(MaterialPageRoute<void>(builder: (_) => const NotesPage()));
  }
}

class ScheduleAction extends WorkbenchActionPlugin {
  @override
  String get id => 'tools.schedule';
  @override
  String get title => '日程';
  @override
  String get slot => 'tools';
  @override
  IconData get icon => Icons.event_outlined;
  @override
  Color get color => const Color(0xFF7C3AED);
  @override
  int get order => 6;

  @override
  Future<void> onTap(BuildContext context, WorkbenchContext ctx) async {
    await Navigator.of(
      context,
    ).push(MaterialPageRoute<void>(builder: (_) => const SchedulePage()));
  }
}

class DriveAction extends WorkbenchActionPlugin {
  @override
  String get id => 'tools.drive';
  @override
  String get title => '云盘';
  @override
  String get slot => 'tools';
  @override
  IconData get icon => Icons.cloud_outlined;
  @override
  Color get color => const Color(0xFF0284C7);
  @override
  int get order => 7;

  @override
  Future<void> onTap(BuildContext context, WorkbenchContext ctx) async {
    await Navigator.of(
      context,
    ).push(MaterialPageRoute<void>(builder: (_) => const DrivePage()));
  }
}

class ZeroEmployeeAction extends WorkbenchActionPlugin {
  @override
  String get id => 'tools.zero_employee';
  @override
  String get title => '零号员工';
  @override
  String get slot => 'tools';
  @override
  IconData get icon => Icons.auto_awesome_rounded;
  @override
  Color get color => AppColors.accent;
  @override
  int get order => 8;

  @override
  Future<void> onTap(BuildContext context, WorkbenchContext ctx) async {
    await ctx.openPlatform('/agent/');
  }
}

class CreateMeetingAction extends WorkbenchActionPlugin {
  @override
  String get id => 'tools.create_meeting';
  @override
  String get title => '发起会议';
  @override
  String get slot => 'tools';
  @override
  IconData get icon => Icons.video_call_outlined;
  @override
  Color get color => AppColors.accent;
  @override
  int get order => 10;

  @override
  Future<void> onTap(BuildContext context, WorkbenchContext ctx) =>
      showCreateMeetingDialog(context, ctx);
}

class SearchMessagesAction extends WorkbenchActionPlugin {
  @override
  String get id => 'tools.search_messages';
  @override
  String get title => '搜索消息';
  @override
  String get slot => 'tools';
  @override
  IconData get icon => Icons.search_rounded;
  @override
  Color get color => const Color(0xFF0D9488);
  @override
  int get order => 20;

  @override
  Future<void> onTap(BuildContext context, WorkbenchContext ctx) async {
    await Navigator.of(
      context,
    ).push(MaterialPageRoute<void>(builder: (_) => const SearchPage()));
  }
}

class CallHistoryAction extends WorkbenchActionPlugin {
  @override
  String get id => 'tools.call_history';
  @override
  String get title => '通话记录';
  @override
  String get slot => 'tools';
  @override
  IconData get icon => Icons.call_outlined;
  @override
  Color get color => const Color(0xFF059669);
  @override
  int get order => 30;
  // 通话与消息合并：点击打开独立通话记录页（保留在消息聚合体系内）

  @override
  Future<void> onTap(BuildContext context, WorkbenchContext ctx) async {
    ctx.openCalls();
  }
}

class NotificationSettingsAction extends WorkbenchActionPlugin {
  @override
  String get id => 'tools.notification_settings';
  @override
  String get title => '通知设置';
  @override
  String get slot => 'tools';
  @override
  IconData get icon => Icons.notifications_none_rounded;
  @override
  Color get color => const Color(0xFFD97706);
  @override
  int get order => 40;

  @override
  Future<void> onTap(BuildContext context, WorkbenchContext ctx) async {
    await Navigator.of(
      context,
    ).push(MaterialPageRoute<void>(builder: (_) => const SettingsPage()));
  }
}

class GroupAnnouncementsAction extends WorkbenchActionPlugin {
  @override
  String get id => 'tools.group_announcements';
  @override
  String get title => '群公告';
  @override
  String get slot => 'tools';
  @override
  IconData get icon => Icons.campaign_outlined;
  @override
  Color get color => const Color(0xFFDC2626);
  @override
  int get order => 50;

  @override
  Future<void> onTap(BuildContext context, WorkbenchContext ctx) =>
      openGroupFeature(context, ctx, initialTab: 0, pickerTitle: '选择群聊查看公告');
}

class GroupTodosAction extends WorkbenchActionPlugin {
  @override
  String get id => 'tools.group_todos';
  @override
  String get title => '群待办';
  @override
  String get slot => 'tools';
  @override
  IconData get icon => Icons.checklist_rounded;
  @override
  Color get color => const Color(0xFF7C3AED);
  @override
  int get order => 60;

  @override
  Future<void> onTap(BuildContext context, WorkbenchContext ctx) =>
      openGroupFeature(context, ctx, initialTab: 1, pickerTitle: '选择群聊查看待办');
}

class GroupFilesAction extends WorkbenchActionPlugin {
  @override
  String get id => 'tools.group_files';
  @override
  String get title => '群文件';
  @override
  String get slot => 'tools';
  @override
  IconData get icon => Icons.folder_open_rounded;
  @override
  Color get color => const Color(0xFF0284C7);
  @override
  int get order => 70;

  @override
  Future<void> onTap(BuildContext context, WorkbenchContext ctx) =>
      openGroupFeature(context, ctx, initialTab: 2, pickerTitle: '选择群聊查看文件');
}

class ContactsAction extends WorkbenchActionPlugin {
  @override
  String get id => 'tools.contacts';
  @override
  String get title => '通讯录';
  @override
  String get slot => 'tools';
  @override
  IconData get icon => Icons.people_outline_rounded;
  @override
  Color get color => const Color(0xFF4F46E5);
  @override
  int get order => 80;

  @override
  Future<void> onTap(BuildContext context, WorkbenchContext ctx) async {
    ctx.openTab(2);
  }
}

/// 零号员工平台入口（列表）动作插件。
abstract class _PlatformLinkAction extends WorkbenchActionPlugin {
  String get path;
  @override
  String get slot => 'platform';
  @override
  IconData get icon => Icons.open_in_new_rounded;
  @override
  Color get color => AppColors.accent;

  @override
  Future<void> onTap(BuildContext context, WorkbenchContext ctx) async {
    await ctx.openPlatform(path);
  }
}

class MarketAction extends _PlatformLinkAction {
  @override
  String get id => 'platform.market';
  @override
  String get title => 'AI 专家市场';
  @override
  String get subtitle => '发现并使用企业 AI 专家与能力';
  @override
  String get path => '/market/';
  @override
  IconData get icon => Icons.storefront_outlined;
  @override
  Color get color => AppColors.accent;
  @override
  int get order => 10;
}

class AgentAction extends _PlatformLinkAction {
  @override
  String get id => 'platform.agent';
  @override
  String get title => '零号员工';
  @override
  String get subtitle => '7×24 在线 AI 同事 · 对话与工作流';
  @override
  String get path => '/agent/';
  @override
  IconData get icon => Icons.auto_awesome_outlined;
  @override
  Color get color => const Color(0xFF7C3AED);
  @override
  int get order => 20;
}

class KnowledgeBaseAction extends _PlatformLinkAction {
  @override
  String get id => 'platform.rag';
  @override
  String get title => '知识库';
  @override
  String get subtitle => '企业文档与知识检索问答';
  @override
  String get path => '/rag/';
  @override
  IconData get icon => Icons.menu_book_outlined;
  @override
  Color get color => const Color(0xFF0D9488);
  @override
  int get order => 30;
}

class ModelGatewayAction extends _PlatformLinkAction {
  @override
  String get id => 'platform.gateway';
  @override
  String get title => '模型网关';
  @override
  String get subtitle => '统一模型接入与调用管理';
  @override
  String get path => '/gateway/';
  @override
  IconData get icon => Icons.hub_outlined;
  @override
  Color get color => const Color(0xFFD97706);
  @override
  int get order => 40;
}

class AdminConsoleAction extends _PlatformLinkAction {
  @override
  String get id => 'platform.admin';
  @override
  String get title => '管理后台';
  @override
  String get subtitle => '在 Web 端管理应用、机器人、目录同步与审计日志';
  @override
  String get path => '/im/';
  @override
  IconData get icon => Icons.admin_panel_settings_outlined;
  @override
  Color get color => const Color(0xFFDC2626);
  @override
  int get order => 50;

  @override
  bool isVisible(WorkbenchContext ctx) => ctx.app.me?.isAdmin == true;
}
