import 'package:flutter/material.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../core/app_messenger.dart';
import '../../core/config.dart';
import '../../state/app_state.dart';

/// 工作台插件运行上下文（平台能力入口由壳层注入，插件不直接依赖 HomePage）。
class WorkbenchContext {
  final AppState app;
  final ValueChanged<int>? onOpenTab;

  /// 打开「消息」页里的「通话」子 Tab（通话已并入消息，不再是独立底部 Tab）。
  final VoidCallback? onOpenCalls;
  final int refreshTick;
  final WorkbenchRegistry? registry;

  const WorkbenchContext({
    required this.app,
    this.onOpenTab,
    this.onOpenCalls,
    this.refreshTick = 0,
    this.registry,
  });

  void openTab(int index) => onOpenTab?.call(index);

  void openCalls() => onOpenCalls?.call();

  void toast(String message) => showAppToast(message);

  Future<bool> openPlatform(String path) async {
    final url = AppConfig.platformUrl(path);
    try {
      final ok = await launchUrl(
        Uri.parse(url),
        mode: LaunchMode.externalApplication,
      );
      if (!ok) toast('无法打开链接：$url');
      return ok;
    } catch (_) {
      toast('无法打开链接：$url');
      return false;
    }
  }
}

/// 区块级工作台插件：自己负责渲染整个区块（标题 + 内容）。
abstract class WorkbenchPlugin {
  String get id;

  /// 插件名称（用于注册表/调试与可选无障碍标签）。
  String get name;

  /// 越小越靠前。
  int get order;

  bool isVisible(WorkbenchContext ctx) => true;

  Widget build(BuildContext context, WorkbenchContext ctx);
}

/// 动作级插件：由区块插件（如常用工具、平台入口）统一渲染成宫格或列表项。
abstract class WorkbenchActionPlugin {
  String get id;
  String get title;
  String get subtitle => '';
  String get slot; // tools | platform
  IconData get icon;
  Color get color;
  int get order;

  bool isVisible(WorkbenchContext ctx) => true;

  Future<void> onTap(BuildContext context, WorkbenchContext ctx);
}

class WorkbenchRegistry {
  final List<WorkbenchPlugin> plugins;
  final List<WorkbenchActionPlugin> actions;

  const WorkbenchRegistry({required this.plugins, required this.actions});

  List<WorkbenchPlugin> visiblePlugins(WorkbenchContext ctx) {
    final list = plugins.where((p) => p.isVisible(ctx)).toList()
      ..sort((a, b) => a.order.compareTo(b.order));
    return list;
  }

  List<WorkbenchActionPlugin> actionsFor(String slot, WorkbenchContext ctx) {
    final list =
        actions.where((a) => a.slot == slot && a.isVisible(ctx)).toList()
          ..sort((a, b) => a.order.compareTo(b.order));
    return list;
  }
}
