import 'package:flutter/material.dart';

import '../../app.dart';
import 'workbench_plugin.dart';
import 'workbench_registry.dart';

/// 工作台壳层：只负责导航栏、下拉刷新与按注册表渲染插件，不硬编码任何业务入口。
class WorkbenchPage extends StatefulWidget {
  final ValueChanged<int>? onOpenTab;
  final VoidCallback? onOpenCalls;
  final WorkbenchRegistry? registry;

  const WorkbenchPage({
    super.key,
    this.onOpenTab,
    this.onOpenCalls,
    this.registry,
  });

  @override
  State<WorkbenchPage> createState() => _WorkbenchPageState();
}

class _WorkbenchPageState extends State<WorkbenchPage> {
  late final WorkbenchRegistry _registry;
  int _refreshTick = 0;

  @override
  void initState() {
    super.initState();
    _registry = widget.registry ?? createDefaultWorkbenchRegistry();
  }

  Future<void> _refresh() async {
    if (!mounted) return;
    setState(() => _refreshTick += 1);
    await Future<void>.delayed(const Duration(milliseconds: 350));
  }

  @override
  Widget build(BuildContext context) {
    final app = AppScope.of(context);
    final ctx = WorkbenchContext(
      app: app,
      onOpenTab: widget.onOpenTab,
      onOpenCalls: widget.onOpenCalls,
      refreshTick: _refreshTick,
      registry: _registry,
    );
    final plugins = _registry.visiblePlugins(ctx);
    return Scaffold(
      appBar: AppBar(
        title: const Text('工作台'),
        actions: [
          IconButton(
            tooltip: '刷新工作台',
            onPressed: _refresh,
            icon: const Icon(Icons.refresh_rounded, size: 21),
          ),
          const SizedBox(width: 4),
        ],
      ),
      body: RefreshIndicator(
        onRefresh: _refresh,
        child: ListView.separated(
          physics: const AlwaysScrollableScrollPhysics(),
          padding: const EdgeInsets.fromLTRB(14, 12, 14, 28),
          itemCount: plugins.length + 1,
          separatorBuilder: (_, _) => const SizedBox(height: 18),
          itemBuilder: (context, index) {
            if (index == plugins.length) {
              return const Padding(
                padding: EdgeInsets.only(top: 6),
                child: Text(
                  '工作台插件可扩展：新增插件后在此自动展示。',
                  textAlign: TextAlign.center,
                  style: TextStyle(fontSize: 11.5, color: Color(0xFF94A3B8)),
                ),
              );
            }
            final plugin = plugins[index];
            return KeyedSubtree(
              key: ValueKey('${plugin.id}-$_refreshTick'),
              child: plugin.build(context, ctx),
            );
          },
        ),
      ),
    );
  }
}
