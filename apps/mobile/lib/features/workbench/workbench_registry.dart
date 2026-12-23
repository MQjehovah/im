import 'plugins/builtin_actions.dart';
import 'plugins/daily_plugin.dart';
import 'plugins/platform_links_plugin.dart';
import 'plugins/quick_tools_plugin.dart';
import 'workbench_plugin.dart';

/// 默认工作台插件清单：新增工作台功能只需实现插件并在此注册（或传入自定义 WorkbenchRegistry）。
/// 首屏顺序：AI 每日工作台（置顶 AI 助手 + 每日内容）→ 工具与服务 → 零号员工平台入口。
WorkbenchRegistry createDefaultWorkbenchRegistry() {
  return WorkbenchRegistry(
    plugins: [
      DailyWorkbenchPlugin(),
      QuickToolsPlugin(),
      PlatformLinksPlugin(),
    ],
    actions: [
      // 常用工具宫格（slot=tools）
      NotesAction(),
      ScheduleAction(),
      DriveAction(),
      AgentToolAction(),
      CreateMeetingAction(),
      SearchMessagesAction(),
      CallHistoryAction(),
      NotificationSettingsAction(),
      GroupAnnouncementsAction(),
      GroupTodosAction(),
      GroupFilesAction(),
      ContactsAction(),
      // 零号员工平台入口（slot=platform）
      MarketAction(),
      AgentAction(),
      KnowledgeBaseAction(),
      ModelGatewayAction(),
      AdminConsoleAction(),
    ],
  );
}
