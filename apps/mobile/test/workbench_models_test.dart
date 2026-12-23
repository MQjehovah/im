import 'package:flutter_test/flutter_test.dart';
import 'package:im_mobile/core/models.dart';
import 'package:im_mobile/core/note_models.dart';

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

  test('Note models and zero-employee status parse backend plugin payloads', () {
    final notebook = RagNotebook.fromJson({
      'id': 'nb1',
      'name': '产品知识库',
      'icon': '📘',
      'description': '需求与复盘',
    });
    expect(notebook.id, 'nb1');
    expect(notebook.name, '产品知识库');

    final summary = RagNoteSummary.fromJson({
      'id': 'n1',
      'title': 'Phase 1 复盘',
      'notebook_id': 'nb1',
      'icon': '📝',
      'updated_at': '2026-12-23T02:00:00.000Z',
    });
    expect(summary.id, 'n1');
    expect(summary.notebookId, 'nb1');
    expect(summary.updatedAt, isNotNull);

    final hit = RagSearchHit.fromJson({
      'id': 'n1',
      'title': 'Phase 1 复盘',
      'content': '摘要',
      'score': 0.92,
      'source': 'bm25',
    });
    expect(hit.score, 0.92);
    expect(hit.source, 'bm25');

    final status = ZeroEmployeeStatus.fromJson({
      'name': '零号员工',
      'description': '在线 AI 同事',
      'status': 'idle',
      'model': 'mock-model',
      'tools': ['a', 'b'],
      'subagents': [],
    });
    expect(status.name, '零号员工');
    expect(status.model, 'mock-model');
    expect(status.toolCount, 2);

    final session = ZeroEmployeeSession.fromJson({
      'id': 'web:1',
      'title': '最近对话',
      'channel': 'web',
      'messages': 4,
      'last_accessed': '2026-12-23T02:00:00.000Z',
    });
    expect(session.id, 'web:1');
    expect(session.title, '最近对话');
    expect(session.messages, 4);
    expect(session.lastAccessed, isNotNull);
  });
}
