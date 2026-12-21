import 'package:flutter_test/flutter_test.dart';
import 'package:im_mobile/core/call_utils.dart';
import 'package:im_mobile/core/models.dart';

void main() {
  test('formatCallDuration formats mm:ss and h:mm:ss', () {
    expect(formatCallDuration(0), '00:00');
    expect(formatCallDuration(65), '01:05');
    expect(formatCallDuration(3661), '1:01:01');
    expect(formatCallDuration(-5), '00:00');
  });

  test('parseMeetingCallId extracts call id from http(s) links only', () {
    expect(parseMeetingCallId('https://ai.xzrobot.com/im/?call=abc-123'), 'abc-123');
    expect(parseMeetingCallId('http://127.0.0.1:5173/?call=%20id%20'), 'id');
    expect(parseMeetingCallId('https://ai.xzrobot.com/im/'), isNull);
    expect(parseMeetingCallId('https://ai.xzrobot.com/im/?call='), isNull);
    expect(parseMeetingCallId('javascript:alert(1)?call=x'), isNull);
    expect(parseMeetingCallId('not a url'), isNull);
    expect(parseMeetingCallId(''), isNull);
  });

  test('isRingingExpired respects 60 second timeout', () {
    final created = DateTime.utc(2026, 12, 20, 10, 0, 0);
    expect(
      isRingingExpired(created, now: created.add(const Duration(seconds: 59))),
      isFalse,
    );
    expect(
      isRingingExpired(created, now: created.add(const Duration(seconds: 61))),
      isTrue,
    );
    expect(isRingingExpired(null), isFalse);
  });

  test('callDisplayTitle picks peer name for direct and title for meeting', () {
    expect(
      callDisplayTitle(
        kind: 'direct',
        creatorId: 'u1',
        creatorName: '张三',
        calleeName: '李四',
        title: '',
        selfId: 'u1',
      ),
      '李四',
    );
    expect(
      callDisplayTitle(
        kind: 'direct',
        creatorId: 'u1',
        creatorName: '张三',
        calleeName: '李四',
        title: '',
        selfId: 'u2',
      ),
      '张三',
    );
    expect(
      callDisplayTitle(
        kind: 'meeting',
        creatorId: 'u1',
        creatorName: '张三',
        title: '周会',
        selfId: 'u2',
      ),
      '周会',
    );
    expect(
      callDisplayTitle(
        kind: 'meeting',
        creatorId: 'u1',
        creatorName: '张三',
        title: '  ',
        selfId: 'u2',
      ),
      '会议',
    );
  });

  test('nameInitial handles empty names and emoji', () {
    expect(nameInitial('张三'), '张');
    expect(nameInitial('  '), '?');
    expect(nameInitial('😀小明'), '😀');
  });

  test('CallInfo and RtcInfo parse server payloads', () {
    final call = CallInfo.fromJson({
      'id': 'call-1',
      'kind': 'meeting',
      'mode': 'video',
      'status': 'active',
      'conversationId': 'conv-1',
      'creatorId': 'u1',
      'creatorName': '张三',
      'calleeId': null,
      'calleeName': null,
      'title': '周会',
      'roomName': 'call-call-1',
      'maxParticipants': 100,
      'createdAt': '2026-12-20T10:00:00.000Z',
      'acceptedAt': null,
      'endedAt': null,
    });
    expect(call.isMeeting, isTrue);
    expect(call.isDirect, isFalse);
    expect(call.isVideo, isTrue);
    expect(call.maxParticipants, 100);
    expect(call.createdAt, isNotNull);
    expect(call.conversationId, 'conv-1');

    final rtc = RtcInfo.fromJson({
      'provider': 'livekit',
      'url': 'wss://ai.xzrobot.com/livekit',
      'token': 'jwt-token',
    });
    expect(rtc.provider, 'livekit');
    expect(rtc.url, 'wss://ai.xzrobot.com/livekit');
    expect(() => RtcInfo.fromJson({'url': '', 'token': 'x'}), throwsFormatException);
    expect(() => CallInfo.fromJson({'kind': 'direct'}), throwsFormatException);
  });
}
