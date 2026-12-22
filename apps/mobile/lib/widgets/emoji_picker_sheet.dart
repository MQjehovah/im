import 'package:flutter/material.dart';

import '../theme/app_theme.dart';

const List<String> kQuickReactionEmojis = ['👍', '❤️', '😂', '😮', '😢', '🎉'];

const Map<String, List<String>> kEmojiGroups = {
  '常用': [
    '👍', '👏', '🙏', '🤝', '💪', '👌', '✌️', '🤞', '👋', '🙌',
    '❤️', '🧡', '💛', '💚', '💙', '💜', '🔥', '✨', '🎉', '🎊',
    '😂', '😊', '😁', '😄', '😃', '😀', '😉', '😍', '🥰', '😘',
    '😎', '🤔', '🤗', '😅', '😆', '😋', '😴', '😢', '😭', '😮',
    '😱', '😡', '😤', '😬', '🙄', '😏', '🤯', '🥳', '🤩', '😇',
  ],
  '物品/符号': [
    '📅', '📌', '📍', '📝', '✅', '❌', '⚠️', '❓', '❗', '💡',
    '📣', '📢', '🔔', '📁', '📂', '📄', '📊', '📈', '🖥️', '💻',
    '📱', '☎️', '📞', '📧', '✉️', '🔗', '🔒', '🔑', '⚙️', '🛠️',
    '⏰', '⏳', '🚀', '🏆', '⭐', '🌟', '💯', '💬', '💭', '☕',
  ],
  '动作': [
    '🏃', '🚶', '🧑‍💻', '👨‍💻', '👩‍💻', '🧑‍🔧', '🧑‍🏫', '🧑‍💼', '🧘', '🛌',
    '🍚', '🍜', '🍵', '🍎', '🍰', '🎂', '🍻', '🥂', '🎁', '🌹',
    '☀️', '🌤️', '🌧️', '🌈', '🌙', '⚡', '❄️', '🏠', '🏢', '🚗',
  ],
};

/// 底部表情选择器；返回选中的 emoji，取消返回 null。
Future<String?> showEmojiPickerSheet(BuildContext context, {String title = '选择表情'}) {
  return showModalBottomSheet<String>(
    context: context,
    isScrollControlled: true,
    showDragHandle: true,
    builder: (ctx) => _EmojiPickerSheet(title: title),
  );
}

class _EmojiPickerSheet extends StatefulWidget {
  final String title;
  const _EmojiPickerSheet({required this.title});

  @override
  State<_EmojiPickerSheet> createState() => _EmojiPickerSheetState();
}

class _EmojiPickerSheetState extends State<_EmojiPickerSheet> {
  String _group = kEmojiGroups.keys.first;

  @override
  Widget build(BuildContext context) {
    final emojis = kEmojiGroups[_group] ?? const <String>[];
    return SafeArea(
      top: false,
      child: SizedBox(
        height: 390,
        child: Column(
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(18, 0, 12, 8),
              child: Row(
                children: [
                  Text(
                    widget.title,
                    style: const TextStyle(
                      fontSize: 16,
                      fontWeight: FontWeight.w700,
                      color: AppColors.text,
                    ),
                  ),
                  const Spacer(),
                  IconButton(
                    tooltip: '关闭',
                    onPressed: () => Navigator.of(context).pop(),
                    icon: const Icon(Icons.close_rounded, size: 20),
                  ),
                ],
              ),
            ),
            SizedBox(
              height: 36,
              child: ListView(
                scrollDirection: Axis.horizontal,
                padding: const EdgeInsets.symmetric(horizontal: 14),
                children: [
                  for (final group in kEmojiGroups.keys)
                    Padding(
                      padding: const EdgeInsets.only(right: 8),
                      child: ChoiceChip(
                        label: Text(group),
                        selected: _group == group,
                        showCheckmark: false,
                        selectedColor: AppColors.accentSoft,
                        labelStyle: TextStyle(
                          fontSize: 13,
                          color: _group == group ? AppColors.accent : AppColors.textSecondary,
                          fontWeight: _group == group ? FontWeight.w600 : FontWeight.w500,
                        ),
                        side: BorderSide(
                          color: _group == group ? AppColors.accentBorder : AppColors.borderWeak,
                        ),
                        onSelected: (_) => setState(() => _group = group),
                      ),
                    ),
                ],
              ),
            ),
            const SizedBox(height: 8),
            Expanded(
              child: GridView.builder(
                padding: const EdgeInsets.fromLTRB(14, 4, 14, 12),
                gridDelegate: const SliverGridDelegateWithFixedCrossAxisCount(
                  crossAxisCount: 8,
                  mainAxisSpacing: 4,
                  crossAxisSpacing: 4,
                ),
                itemCount: emojis.length,
                itemBuilder: (_, i) {
                  final emoji = emojis[i];
                  return InkWell(
                    borderRadius: BorderRadius.circular(10),
                    onTap: () => Navigator.of(context).pop(emoji),
                    child: Center(
                      child: Text(emoji, style: const TextStyle(fontSize: 24)),
                    ),
                  );
                },
              ),
            ),
          ],
        ),
      ),
    );
  }
}
