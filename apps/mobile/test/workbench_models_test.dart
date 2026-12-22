import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:im_mobile/core/models.dart';
import 'package:im_mobile/core/rag_auth.dart';

class _MemoryTokenStore extends RagTokenStore {
  String? accessToken;
  String? refreshToken;
  DateTime? expiresAt;

  @override
  Future<StoredRagTokens> read() async => StoredRagTokens(
    accessToken: accessToken,
    refreshToken: refreshToken,
    expiresAt: expiresAt,
  );

  @override
  Future<void> write({
    String? accessToken,
    String? refreshToken,
    DateTime? expiresAt,
  }) async {
    this.accessToken = accessToken;
    this.refreshToken = refreshToken;
    this.expiresAt = expiresAt;
  }
}

void main() {
  test('CalendarEvent and DriveListing parse server payloads', () {
    final event = CalendarEvent.fromJson({
      'id': 'e1',
      'title': '周会',
      'description': '同步进度',
      'location': '3F',
      'startAt': '2026-12-23T02:00:00.000Z',
      'endAt': '2026-12-23T03:00:00.000Z',
      'allDay': false,
      'remindMinutes': 15,
    });
    expect(event.id, 'e1');
    expect(event.title, '周会');
    expect(event.remindMinutes, 15);
    expect(event.endAt.isAfter(event.startAt), isTrue);

    final listing = DriveListing.fromJson({
      'parent': {
        'id': 'f1',
        'parentId': null,
        'kind': 'folder',
        'name': '项目资料',
        'size': 0,
        'mime': '',
        'hasContent': false,
      },
      'breadcrumbs': [
        {'id': 'f1', 'name': '项目资料'},
      ],
      'items': [
        {
          'id': 'f2',
          'parentId': 'f1',
          'kind': 'folder',
          'name': '子目录',
          'size': 0,
          'mime': '',
          'hasContent': false,
        },
        {
          'id': 'file1',
          'parentId': 'f1',
          'kind': 'file',
          'name': '方案.pdf',
          'size': 2048,
          'mime': 'application/pdf',
          'hasContent': true,
        },
      ],
      'usedBytes': 2048,
      'totalItems': 2,
      'trashCount': 1,
    });
    expect(listing.parent?.name, '项目资料');
    expect(listing.breadcrumbs.single.name, '项目资料');
    expect(listing.items.length, 2);
    expect(listing.items.first.isFolder, isTrue);
    expect(listing.items.last.isFolder, isFalse);
    expect(listing.usedBytes, 2048);
    expect(listing.trashCount, 1);
  });

  test('RagAuth exchanges id_token and refreshes via refresh_token', () async {
    final requests = <Map<String, String>>[];
    final client = MockClient((request) async {
      final form = Uri.splitQueryString(request.body);
      requests.add(form);
      if (form['grant_type'] ==
          'urn:ietf:params:oauth:grant-type:token-exchange') {
        expect(form['client_id'], 'im');
        expect(form['audience'], 'gateway');
        expect(form['subject_token'], startsWith('id-'));
        return http.Response(
          jsonEncode({
            'access_token': 'gw-${form['subject_token']}',
            'expires_in': 3600,
          }),
          200,
          headers: {'content-type': 'application/json'},
        );
      }
      if (form['grant_type'] == 'refresh_token') {
        return http.Response(
          jsonEncode({'id_token': 'id-2', 'refresh_token': 'r-2'}),
          200,
          headers: {'content-type': 'application/json'},
        );
      }
      return http.Response('{}', 400);
    });
    final store = _MemoryTokenStore();
    final auth = RagAuth(store: store, client: client);

    await auth.acceptLogin(idToken: 'id-1', refreshToken: 'r-1');
    expect(await auth.ensureAccessToken(), 'gw-id-1');
    expect(store.refreshToken, 'r-1');
    expect(store.accessToken, 'gw-id-1');

    await auth.invalidateAccessToken();
    expect(await auth.ensureAccessToken(), 'gw-id-2');
    expect(store.refreshToken, 'r-2');
    expect(requests.map((r) => r['grant_type']).toList(), [
      'urn:ietf:params:oauth:grant-type:token-exchange',
      'refresh_token',
      'urn:ietf:params:oauth:grant-type:token-exchange',
    ]);

    await auth.clear();
    expect(store.accessToken, isNull);
    expect(store.refreshToken, isNull);
  });
}
