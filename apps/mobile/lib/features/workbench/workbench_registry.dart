import 'plugins/assistants_plugin.dart';
import 'plugins/builtin_actions.dart';
import 'plugins/drive_plugin.dart';
import 'plugins/notes_plugin.dart';
import 'plugins/overview_plugin.dart';
import 'plugins/platform_links_plugin.dart';
import 'plugins/quick_tools_plugin.dart';
import 'plugins/schedule_plugin.dart';
import 'plugins/todos_plugin.dart';
import 'plugins/zero_employee_plugin.dart';
import 'workbench_plugin.dart';

/// 默认工作台插件清单：新增工作台功能只需实现插件并在此注册（或传入自定义 WorkbenchRegistry）。
WorkbenchRegistry createDefaultWorkbenchRegistry() {
  return WorkbenchRegistry(
    plugins: [
      WorkbenchOverviewPlugin(),
      ZeroEmployeePlugin(),
      QuickToolsPlugin(),
      NotesPlugin(),
      SchedulePlugin(),
      DrivePlugin(),
      AssistantsPlugin(),
      TodosPlugin(),
      PlatformLinksPlugin(),
    ],
    actions: [
      // 常用工具宫格（slot=tools）
      NotesAction(),
      ScheduleAction(),
      DriveAction(),
      ZeroEmployeeAction(),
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
