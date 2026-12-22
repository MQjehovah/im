import 'package:flutter/material.dart';

import '../app.dart';
import '../core/call_utils.dart';
import '../core/config.dart';
import '../core/models.dart';
import '../theme/app_theme.dart';
import 'user_avatar.dart';

class MessageBubble extends StatelessWidget {
  final Message message;
  final bool isMine;
  final bool showSender;
  final Map<String, String> attachmentHeaders;
  final String selfId;
  final VoidCallback? onLongPress;
  final void Function(String emoji)? onReactionTap;

  const MessageBubble({
    super.key,
    required this.message,
    required this.isMine,
    required this.showSender,
    required this.attachmentHeaders,
    this.selfId = '',
    this.onLongPress,
    this.onReactionTap,
  });

  @override
  Widget build(BuildContext context) {
    if (message.isSystem) {
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: 8, horizontal: 28),
        child: Center(
          child: Container(
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 4),
            decoration: BoxDecoration(
              color: Colors.black.withValues(alpha: 0.04),
              borderRadius: BorderRadius.circular(20),
            ),
            child: Text(
              message.text,
              textAlign: TextAlign.center,
              style: const TextStyle(color: AppColors.textTertiary, fontSize: 11.5),
            ),
          ),
        ),
      );
    }
    if (message.revoked) {
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: 7, horizontal: 20),
        child: Center(
          child: Text(
            isMine ? '你撤回了一条消息' : '${message.senderName.isEmpty ? "对方" : message.senderName} 撤回了一条消息',
            style: const TextStyle(color: AppColors.textQuaternary, fontSize: 11.5),
          ),
        ),
      );
    }

    final bubbleColor = isMine ? AppColors.accent : AppColors.bubbleIn;
    final textColor = isMine ? Colors.white : AppColors.text;
    final isImage = message.type == 'image';
    final bubble = Container(
      constraints: BoxConstraints(maxWidth: MediaQuery.of(context).size.width * 0.74),
      padding: isImage
          ? const EdgeInsets.all(3)
          : const EdgeInsets.symmetric(horizontal: 12, vertical: 9),
      decoration: BoxDecoration(
        color: bubbleColor,
        borderRadius: BorderRadius.only(
          topLeft: const Radius.circular(16),
          topRight: const Radius.circular(16),
          bottomLeft: Radius.circular(isMine ? 16 : 4),
          bottomRight: Radius.circular(isMine ? 4 : 16),
        ),
        border: isMine ? null : Border.all(color: AppColors.borderWeak),
        boxShadow: AppShadows.bubble,
      ),
      child: _buildContent(context, textColor),
    );

    final column = Column(
      crossAxisAlignment: isMine ? CrossAxisAlignment.end : CrossAxisAlignment.start,
      children: [
        if (showSender && !isMine)
          Padding(
            padding: const EdgeInsets.only(left: 4, bottom: 3),
            child: Text(
              message.senderName.isEmpty ? '未知用户' : message.senderName,
              style: const TextStyle(fontSize: 11.5, color: AppColors.textTertiary),
            ),
          ),
        GestureDetector(
          onLongPress: onLongPress,
          child: bubble,
        ),
        if (message.reactions.isNotEmpty) ...[
          const SizedBox(height: 5),
          Wrap(
            spacing: 5,
            runSpacing: 4,
            children: [
              for (final reaction in message.reactions)
                _ReactionChip(
                  reaction: reaction,
                  mine: selfId.isNotEmpty && reaction.userIds.contains(selfId),
                  onTap: onReactionTap == null ? null : () => onReactionTap!(reaction.emoji),
                ),
            ],
          ),
        ],
        Padding(
          padding: const EdgeInsets.only(top: 3, left: 4, right: 4),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(
                formatMessageTime(message.createdAt),
                style: const TextStyle(fontSize: 10, color: AppColors.textQuaternary),
              ),
              if (message.edited) ...[
                const SizedBox(width: 5),
                const Text(
                  '已编辑',
                  style: TextStyle(fontSize: 10, color: AppColors.textQuaternary),
                ),
              ],
            ],
          ),
        ),
      ],
    );

    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 5),
      child: Row(
        mainAxisAlignment: isMine ? MainAxisAlignment.end : MainAxisAlignment.start,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          if (!isMine) ...[
            UserAvatar(name: message.senderName, seed: message.senderId, size: 34),
            const SizedBox(width: 8),
          ],
          Flexible(child: column),
        ],
      ),
    );
  }

  Widget _buildContent(BuildContext context, Color textColor) {
    switch (message.type) {
      case 'image':
        final attachment = message.attachment;
        if (attachment == null) return _text('[图片]', textColor);
        final url = AppConfig.apiUrl('/api/attachments/${attachment.id}?preview=1');
        return ClipRRect(
          borderRadius: BorderRadius.circular(13),
          child: Image.network(
            url,
            headers: attachmentHeaders,
            width: 200,
            height: 200,
            fit: BoxFit.cover,
            loadingBuilder: (context, child, progress) {
              if (progress == null) return child;
              return Container(
                width: 200,
                height: 200,
                color: const Color(0xFFE5E7EB),
                alignment: Alignment.center,
                child: const SizedBox(
                  width: 22,
                  height: 22,
                  child: CircularProgressIndicator(strokeWidth: 2),
                ),
              );
            },
            errorBuilder: (_, _, _) => Container(
              width: 200,
              height: 120,
              color: const Color(0xFFE5E7EB),
              alignment: Alignment.center,
              child: const Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Icon(Icons.broken_image_outlined, color: AppColors.textQuaternary),
                  SizedBox(height: 4),
                  Text('图片加载失败', style: TextStyle(fontSize: 12, color: AppColors.textTertiary)),
                ],
              ),
            ),
          ),
        );
      case 'file':
        final attachment = message.attachment;
        final name = attachment?.name ?? (message.text.isNotEmpty ? message.text : '文件');
        final size = attachment == null ? '' : formatFileSize(attachment.size);
        return Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Container(
              width: 38,
              height: 38,
              decoration: BoxDecoration(
                color: isMine ? Colors.white.withValues(alpha: 0.18) : AppColors.accentSoft,
                borderRadius: BorderRadius.circular(10),
              ),
              child: Icon(
                Icons.insert_drive_file_outlined,
                color: isMine ? Colors.white : AppColors.accent,
                size: 21,
              ),
            ),
            const SizedBox(width: 9),
            Flexible(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: [
                  Text(
                    name,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(color: textColor, fontWeight: FontWeight.w600, fontSize: 13.5),
                  ),
                  if (size.isNotEmpty)
                    Text(
                      size,
                      style: TextStyle(color: textColor.withValues(alpha: 0.75), fontSize: 11),
                    ),
                ],
              ),
            ),
          ],
        );
      case 'voice':
        final seconds = message.attachment?.duration;
        return Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(Icons.mic_none_rounded, color: textColor, size: 19),
            const SizedBox(width: 6),
            Text(seconds == null ? '语音消息' : '语音 $seconds″',
                style: TextStyle(color: textColor, fontSize: 14)),
          ],
        );
      case 'card':
        final card = message.card ?? const <String, dynamic>{};
        final title = card['title'] is String ? card['title'] as String : '卡片消息';
        final cardText = card['text'] is String ? card['text'] as String : '';
        final fields = card['fields'] is List ? card['fields'] as List : const [];
        return Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(
              title,
              style: TextStyle(
                color: isMine ? Colors.white : AppColors.text,
                fontWeight: FontWeight.w700,
              ),
            ),
            if (cardText.isNotEmpty) ...[
              const SizedBox(height: 4),
              Text(cardText, style: TextStyle(color: textColor, fontSize: 13)),
            ],
            for (final f in fields)
              if (f is Map)
                Padding(
                  padding: const EdgeInsets.only(top: 4),
                  child: Text(
                    _fieldLine(f),
                    style: TextStyle(color: textColor.withValues(alpha: 0.9), fontSize: 12),
                  ),
                ),
            ..._buildCardActions(context, card, textColor),
          ],
        );
      default:
        return _text(message.text, textColor);
    }
  }

  List<Widget> _buildCardActions(
    BuildContext context,
    Map<String, dynamic> card,
    Color textColor,
  ) {
    final rawActions = card['actions'];
    if (rawActions is! List) return const [];
    final buttons = <Widget>[];
    for (final raw in rawActions) {
      if (raw is! Map) continue;
      final url = raw['url'] is String ? raw['url'] as String : '';
      final callId = parseMeetingCallId(url);
      if (callId == null) continue;
      final rawLabel = raw['label'] is String ? (raw['label'] as String).trim() : '';
      final label = rawLabel.isEmpty ? '加入会议' : rawLabel;
      buttons.add(
        OutlinedButton(
          onPressed: () {
            AppScope.of(context).call.joinMeeting(callId);
          },
          style: OutlinedButton.styleFrom(
            foregroundColor: isMine ? Colors.white : AppColors.accent,
            side: BorderSide(color: isMine ? Colors.white70 : AppColors.accent),
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 4),
            minimumSize: const Size(0, 32),
            tapTargetSize: MaterialTapTargetSize.shrinkWrap,
            visualDensity: VisualDensity.compact,
          ),
          child: Text(label, style: const TextStyle(fontSize: 12)),
        ),
      );
    }
    if (buttons.isEmpty) return const [];
    return [
      Padding(
        padding: const EdgeInsets.only(top: 8),
        child: Wrap(spacing: 8, runSpacing: 6, children: buttons),
      ),
    ];
  }

  String _fieldLine(Map<dynamic, dynamic> field) {
    final label = field['label'] is String ? field['label'] as String : '';
    final raw = field['value'];
    final value = raw is String ? raw : (raw == null ? '' : raw.toString());
    return '$label：$value';
  }

  Widget _text(String value, Color color) {
    return Text(
      value,
      style: TextStyle(color: color, fontSize: 15, height: 1.42),
    );
  }
}

class _ReactionChip extends StatelessWidget {
  final MessageReaction reaction;
  final bool mine;
  final VoidCallback? onTap;

  const _ReactionChip({required this.reaction, required this.mine, this.onTap});

  @override
  Widget build(BuildContext context) {
    return InkWell(
      borderRadius: BorderRadius.circular(20),
      onTap: onTap,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 3),
        decoration: BoxDecoration(
          color: mine ? AppColors.accentSoft : AppColors.surface,
          borderRadius: BorderRadius.circular(20),
          border: Border.all(color: mine ? AppColors.accentBorder : AppColors.borderWeak),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(reaction.emoji, style: const TextStyle(fontSize: 13)),
            if (reaction.userIds.length > 1) ...[
              const SizedBox(width: 3),
              Text(
                '${reaction.userIds.length}',
                style: TextStyle(
                  fontSize: 11,
                  fontWeight: FontWeight.w600,
                  color: mine ? AppColors.accent : AppColors.textTertiary,
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }
}
