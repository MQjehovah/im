import 'dart:async';

import 'package:flutter/material.dart';

import '../../core/models.dart';
import '../../state/app_state.dart';
import '../../theme/app_theme.dart';
import '../../widgets/user_avatar.dart';
import '../chat/chat_page.dart';
import '../groups/group_info_page.dart';
import 'workbench_plugin.dart';

Future<void> showCreateMeetingDialog(
  BuildContext context,
  WorkbenchContext ctx,
) async {
  final app = ctx.app;
  final titleController = TextEditingController();
  String? targetGroupId;
  final groups = app.conversations.where((item) => item.isGroup).toList();
  await showDialog<void>(
    context: context,
    builder: (dialogContext) => StatefulBuilder(
      builder: (context, setLocal) => AlertDialog(
        title: const Text('发起会议'),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            const Text(
              '最多 100 人，进入后默认静音、不开摄像头',
              style: TextStyle(fontSize: 12, color: AppColors.textTertiary),
            ),
            const SizedBox(height: 14),
            TextField(
              controller: titleController,
              maxLength: 100,
              decoration: const InputDecoration(
                hintText: '会议主题（可选）',
                counterText: '',
                prefixIcon: Icon(Icons.edit_outlined, size: 18),
              ),
            ),
            const SizedBox(height: 10),
            DropdownButtonFormField<String?>(
              initialValue: targetGroupId,
              isExpanded: true,
              decoration: const InputDecoration(labelText: '通知群聊'),
              items: [
                const DropdownMenuItem<String?>(
                  value: null,
                  child: Text('不通知群聊（仅生成会议链接）'),
                ),
                for (final group in groups)
                  DropdownMenuItem<String?>(
                    value: group.id,
                    child: Text(group.displayName, overflow: TextOverflow.ellipsis),
                  ),
              ],
              onChanged: (value) => setLocal(() => targetGroupId = value),
            ),
          ],
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () {
              final title = titleController.text.trim();
              final target = targetGroupId;
              Navigator.of(dialogContext).pop();
              unawaited(
                app.call.createMeeting(
                  title: title.isEmpty ? null : title,
                  conversationId: target,
                ),
              );
            },
            child: const Text('创建并进入'),
          ),
        ],
      ),
    ),
  );
  titleController.dispose();
}

Future<void> openGroupFeature(
  BuildContext context,
  WorkbenchContext ctx, {
  required int initialTab,
  required String pickerTitle,
}) async {
  final app = ctx.app;
  final groups = app.conversations.where((c) => c.isGroup).toList();
  if (groups.isEmpty) {
    ctx.toast('还没有群聊');
    return;
  }
  final selected = await showModalBottomSheet<Conversation>(
    context: context,
    builder: (sheetContext) => SafeArea(
      top: false,
      child: ConstrainedBox(
        constraints: BoxConstraints(
          maxHeight: MediaQuery.of(context).size.height * 0.62,
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(18, 0, 18, 8),
              child: Align(
                alignment: Alignment.centerLeft,
                child: Text(
                  pickerTitle,
                  style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w700),
                ),
              ),
            ),
            const Divider(height: 1),
            Flexible(
              child: ListView.separated(
                shrinkWrap: true,
                itemCount: groups.length,
                separatorBuilder: (_, _) => const Divider(height: 1, indent: 68),
                itemBuilder: (_, index) {
                  final group = groups[index];
                  return ListTile(
                    leading: UserAvatar(
                      name: group.displayName,
                      seed: group.id,
                      size: 40,
                      square: true,
                    ),
                    title: Text(group.displayName, maxLines: 1, overflow: TextOverflow.ellipsis),
                    subtitle: Text(
                      group.subtitle,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontSize: 12),
                    ),
                    trailing: const Icon(Icons.chevron_right_rounded, size: 18),
                    onTap: () => Navigator.of(sheetContext).pop(group),
                  );
                },
              ),
            ),
            const SizedBox(height: 6),
          ],
        ),
      ),
    ),
  );
  if (selected == null || !context.mounted) return;
  await Navigator.of(context).push(
    MaterialPageRoute<void>(
      builder: (_) => GroupInfoPage(
        conversationId: selected.id,
        initialTab: initialTab,
      ),
    ),
  );
}

Future<void> openBotChat(
  BuildContext context,
  WorkbenchContext ctx,
  Contact bot,
) async {
  try {
    final conversationId = await ctx.app.openDirect(bot.id);
    if (!context.mounted) return;
    await Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => ChatPage(conversationId: conversationId),
      ),
    );
  } catch (e) {
    if (context.mounted) ctx.toast(AppState.messageOf(e));
  }
}
