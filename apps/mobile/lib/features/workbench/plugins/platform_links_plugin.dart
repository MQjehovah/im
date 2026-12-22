import 'package:flutter/material.dart';

import '../../../theme/app_theme.dart';
import '../workbench_plugin.dart';

/// 零号员工平台入口区块：内容来自注册表中 slot=platform 的动作插件。
class PlatformLinksPlugin extends WorkbenchPlugin {
  @override
  String get id => 'core.platform_links';
  @override
  String get name => '零号员工平台';
  @override
  int get order => 50;

  @override
  bool isVisible(WorkbenchContext ctx) {
    final actions = ctx.registry?.actionsFor('platform', ctx) ?? const <WorkbenchActionPlugin>[];
    return actions.isNotEmpty;
  }

  @override
  Widget build(BuildContext context, WorkbenchContext ctx) {
    final actions = ctx.registry?.actionsFor('platform', ctx) ?? const <WorkbenchActionPlugin>[];
    if (actions.isEmpty) return const SizedBox.shrink();
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        const Padding(
          padding: EdgeInsets.only(left: 4, bottom: 8),
          child: Text(
            '零号员工平台',
            style: TextStyle(
              fontSize: 13,
              fontWeight: FontWeight.w600,
              color: AppColors.textSecondary,
            ),
          ),
        ),
        Container(
          decoration: BoxDecoration(
            color: AppColors.surface,
            borderRadius: BorderRadius.circular(AppRadius.lg),
            border: Border.all(color: AppColors.borderWeak),
          ),
          child: Column(
            children: [
              for (var i = 0; i < actions.length; i++) ...[
                if (i > 0) const Divider(height: 1, indent: 52),
                InkWell(
                  onTap: () => actions[i].onTap(context, ctx),
                  child: Padding(
                    padding: const EdgeInsets.fromLTRB(14, 10, 12, 10),
                    child: Row(
                      children: [
                        Container(
                          width: 34,
                          height: 34,
                          decoration: BoxDecoration(
                            color: actions[i].color.withValues(alpha: 0.1),
                            borderRadius: BorderRadius.circular(10),
                          ),
                          child: Icon(actions[i].icon, size: 18, color: actions[i].color),
                        ),
                        const SizedBox(width: 12),
                        Expanded(
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Text(
                                actions[i].title,
                                style: const TextStyle(
                                  fontSize: 14,
                                  fontWeight: FontWeight.w500,
                                  color: AppColors.text,
                                ),
                              ),
                              if (actions[i].subtitle.isNotEmpty) ...[
                                const SizedBox(height: 2),
                                Text(
                                  actions[i].subtitle,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: const TextStyle(fontSize: 11.5, color: AppColors.textTertiary),
                                ),
                              ],
                            ],
                          ),
                        ),
                        const Icon(Icons.open_in_new_rounded, size: 15, color: AppColors.textQuaternary),
                      ],
                    ),
                  ),
                ),
              ],
            ],
          ),
        ),
      ],
    );
  }
}
