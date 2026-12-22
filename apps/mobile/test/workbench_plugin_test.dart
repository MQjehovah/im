import 'package:flutter_test/flutter_test.dart';
import 'package:im_mobile/core/models.dart';
import 'package:im_mobile/features/workbench/workbench_plugin.dart';
import 'package:im_mobile/features/workbench/workbench_registry.dart';
import 'package:im_mobile/state/app_state.dart';

void main() {
  test(
    'default workbench registry exposes section plugins and ordered tool actions',
    () {
      final registry = createDefaultWorkbenchRegistry();
      final app = AppState();
      addTearDown(app.dispose);
      app.me = const Me(
        id: 'u1',
        ssoSub: 'A001',
        name: '测试用户',
        dept: '研发部',
        status: 'active',
        isAdmin: true,
      );
      final ctx = WorkbenchContext(app: app, registry: registry);

      final plugins = registry.visiblePlugins(ctx);
      expect(
        plugins.map((p) => p.id).toList(),
        containsAll([
          'core.overview',
          'core.zero_employee',
          'core.quick_tools',
          'core.notes',
          'core.schedule',
          'core.drive',
          'core.assistants',
          'core.todos',
          'core.platform_links',
        ]),
      );
      // 插件按 order 升序渲染
      final orders = plugins.map((p) => p.order).toList();
      expect(orders, List<int>.from(orders)..sort());

      final tools = registry.actionsFor('tools', ctx);
      expect(tools.length, 12);
      expect(tools.map((a) => a.id).toList(), [
        'tools.notes',
        'tools.schedule',
        'tools.drive',
        'tools.zero_employee',
        'tools.create_meeting',
        'tools.search_messages',
        'tools.call_history',
        'tools.notification_settings',
        'tools.group_announcements',
        'tools.group_todos',
        'tools.group_files',
        'tools.contacts',
      ]);
      expect(
        tools.map((a) => a.order).toList(),
        List<int>.from(tools.map((a) => a.order))..sort(),
      );

      final platform = registry.actionsFor('platform', ctx);
      expect(platform.map((a) => a.id), contains('platform.admin'));
      expect(
        platform.firstWhere((a) => a.id == 'platform.agent').title,
        '零号员工',
      );
    },
  );

  test('admin platform action is hidden for non-admin users', () {
    final registry = createDefaultWorkbenchRegistry();
    final app = AppState();
    addTearDown(app.dispose);
    app.me = const Me(
      id: 'u2',
      ssoSub: 'B002',
      name: '普通员工',
      dept: '产品部',
      status: 'active',
      isAdmin: false,
    );
    final ctx = WorkbenchContext(app: app, registry: registry);
    final platform = registry.actionsFor('platform', ctx);
    expect(platform.map((a) => a.id), isNot(contains('platform.admin')));
    expect(
      platform.map((a) => a.id),
      containsAll(['platform.market', 'platform.agent']),
    );
  });
}
