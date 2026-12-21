import 'package:flutter_test/flutter_test.dart';
import 'package:im_mobile/core/api_client.dart';
import 'package:im_mobile/core/config.dart';
import 'package:im_mobile/core/models.dart';

void main() {
  test('extractSessionToken parses Fastify set-cookie', () {
    expect(
      extractSessionToken('im_sid=abc123_-; Path=/; HttpOnly; SameSite=Lax; Secure'),
      'abc123_-',
    );
    expect(
      extractSessionToken('other=x; Path=/, im_sid=token456; Path=/; Secure'),
      'token456',
    );
    expect(extractSessionToken('other=x; Path=/'), isNull);
    expect(extractSessionToken(''), isNull);
  });

  test('ws url derives from api base subpath', () {
    expect(AppConfig.wsUrl, 'wss://ai.xzrobot.com/im/ws');
    expect(AppConfig.apiUrl('/api/auth/me'), 'https://ai.xzrobot.com/im/api/auth/me');
  });

  test('Message parses content, attachment and revoked', () {
    final message = Message.fromJson({
      'id': 'm1',
      'conversationId': 'c1',
      'seq': 7,
      'senderId': 'u1',
      'sender': {'id': 'u1', 'name': '张三'},
      'type': 'file',
      'content': {'text': ''},
      'attachment': {
        'id': 'a1',
        'kind': 'file',
        'name': '需求评审.pdf',
        'size': 2048,
        'mime': 'application/pdf',
      },
      'createdAt': '2026-12-20T10:00:00.000Z',
      'revokedAt': null,
    });
    expect(message.senderName, '张三');
    expect(message.attachment?.name, '需求评审.pdf');
    expect(message.preview, '[文件]');
    expect(message.revoked, isFalse);
    expect(formatFileSize(2048), '2.0 KB');
  });

  test('Conversation displayName prefers peer for direct chat', () {
    final direct = Conversation.fromJson({
      'id': 'c1',
      'type': 'direct',
      'name': '',
      'lastSeq': 3,
      'lastReadSeq': 1,
      'unread': 2,
      'hasMention': true,
      'pinned': false,
      'muted': false,
      'lastActivity': '2026-12-20T10:00:00.000Z',
      'peer': {'id': 'u2', 'name': '李四', 'dept': '研发'},
      'lastMessage': {
        'seq': 3,
        'text': '在吗',
        'senderId': 'u2',
        'type': 'text',
        'createdAt': '2026-12-20T10:00:00.000Z',
      },
    });
    expect(direct.displayName, '李四');
    expect(direct.unread, 2);
    expect(direct.subtitle, '在吗');

    final group = Conversation.fromJson({
      'id': 'g1',
      'type': 'group',
      'name': '',
      'lastSeq': 0,
      'lastReadSeq': 0,
      'unread': 0,
      'hasMention': false,
      'pinned': true,
      'muted': true,
      'lastActivity': null,
    });
    expect(group.displayName, '群聊');
    expect(group.pinned, isTrue);
  });
}
