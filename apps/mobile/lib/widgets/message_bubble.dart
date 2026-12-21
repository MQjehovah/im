import 'package:flutter/material.dart';

import '../app.dart';
import '../core/call_utils.dart';
import '../core/config.dart';
import '../core/models.dart';
import 'user_avatar.dart';

class MessageBubble extends StatelessWidget {
  final Message message;
  final bool isMine;
  final bool showSender;
  final Map<String, String> attachmentHeaders;

  const MessageBubble({
    super.key,
    required this.message,
    required this.isMine,
    required this.showSender,
    required this.attachmentHeaders,
  });

  @override
  Widget build(BuildContext context) {
    if (message.isSystem) {
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: 8, horizontal: 24),
        child: Center(
          child: Text(
            message.text,
            textAlign: TextAlign.center,
            style: const TextStyle(color: Color(0xFF8A94A6), fontSize: 12),
          ),
        ),
      );
    }
    if (message.revoked) {
      return const Padding(
        padding: EdgeInsets.symmetric(vertical: 8),
        child: Center(
          child: Text('消息已撤回', style: TextStyle(color: Color(0xFF9CA3AF), fontSize: 12)),
        ),
      );
    }

    final bubbleColor = isMine ? const Color(0xFF2563EB) : Colors.white;
    final textColor = isMine ? Colors.white : const Color(0xFF1F2937);

    final content = _buildContent(context, textColor);
    final bubble = Container(
      constraints: BoxConstraints(maxWidth: MediaQuery.of(context).size.width * 0.72),
      padding: message.type == 'image'
          ? const EdgeInsets.all(4)
          : const EdgeInsets.symmetric(horizontal: 12, vertical: 9),
      decoration: BoxDecoration(
        color: bubbleColor,
        borderRadius: BorderRadius.only(
          topLeft: const Radius.circular(16),
          topRight: const Radius.circular(16),
          bottomLeft: Radius.circular(isMine ? 16 : 4),
          bottomRight: Radius.circular(isMine ? 4 : 16),
        ),
        boxShadow: const [
          BoxShadow(color: Color(0x0F000000), blurRadius: 4, offset: Offset(0, 1)),
        ],
      ),
      child: content,
    );

    final column = Column(
      crossAxisAlignment: isMine ? CrossAxisAlignment.end : CrossAxisAlignment.start,
      children: [
        if (showSender && !isMine)
          Padding(
            padding: const EdgeInsets.only(left: 4, bottom: 3),
            child: Text(
              message.senderName.isEmpty ? '未知用户' : message.senderName,
              style: const TextStyle(fontSize: 12, color: Color(0xFF6B7280)),
            ),
          ),
        bubble,
        Padding(
          padding: const EdgeInsets.only(top: 3, left: 4, right: 4),
          child: Text(
            formatMessageTime(message.createdAt),
            style: const TextStyle(fontSize: 10, color: Color(0xFF9CA3AF)),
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
            UserAvatar(
              name: message.senderName,
              seed: message.senderId,
              size: 34,
            ),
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
        final url = AppConfig.apiUrl('/api/attachments/${attachment.id}');
        return ClipRRect(
          borderRadius: BorderRadius.circular(12),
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
                  Icon(Icons.broken_image_outlined, color: Color(0xFF9CA3AF)),
                  SizedBox(height: 4),
                  Text('图片加载失败', style: TextStyle(fontSize: 12, color: Color(0xFF6B7280))),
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
            Icon(Icons.insert_drive_file_outlined, color: textColor, size: 28),
            const SizedBox(width: 8),
            Flexible(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: [
                  Text(name, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(color: textColor, fontWeight: FontWeight.w600)),
                  if (size.isNotEmpty)
                    Text(size, style: TextStyle(color: textColor.withValues(alpha: 0.75), fontSize: 11)),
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
            Icon(Icons.mic_none_rounded, color: textColor, size: 20),
            const SizedBox(width: 6),
            Text(seconds == null ? '语音消息' : '语音 $seconds秒', style: TextStyle(color: textColor)),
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
            Text(title, style: TextStyle(color: isMine ? Colors.white : const Color(0xFF111827), fontWeight: FontWeight.w700)),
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
            // 卡片动作按钮：目前支持带 ?call=<id> 的会议邀请链接，点击在应用内入会
            ..._buildCardActions(context, card, textColor),
          ],
        );
      default:
        return _text(message.text, textColor);
    }
  }

  /// 渲染卡片里可执行的会议邀请按钮（其它类型的动作暂不处理）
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
            foregroundColor: isMine ? Colors.white : const Color(0xFF2563EB),
            side: BorderSide(color: isMine ? Colors.white70 : const Color(0xFF2563EB)),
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
      style: TextStyle(color: color, fontSize: 15, height: 1.4),
    );
  }
}
