import 'package:flutter_test/flutter_test.dart';
import 'package:im_mobile/core/daily_models.dart';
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

  test('DailyBrief parses daily brief payload and removing a todo updates stats', () {
    final brief = DailyBrief.fromJson({
      'date': '2026-12-23',
      'timezone': 'Asia/Shanghai',
      'generatedAt': '2026-12-23T02:00:00.000Z',
      'aiStatus': 'ai',
      'headline': '今天聚焦部署确认',
      'focus': [
        {'type': 'todo', 'id': 't1', 'title': '确认部署清单', 'reason': '最优先'},
        {'type': 'meeting', 'id': 'schedule:e1', 'title': '周会', 'reason': '提前准备'},
      ],
      'todos': [
        {
          'id': 't1',
          'text': '确认部署清单',
          'conversationId': 'c1',
          'conversationName': '项目群',
          'role': 'assignee',
          'priority': 'high',
          'reason': '今天到期',
        },
      ],
      'importantEvents': [
        {
          'id': 'mention:m1',
          'type': 'mention',
          'title': '李四 @ 你',
          'detail': '请确认时间',
          'conversationId': 'c1',
          'createdAt': '2026-12-23T01:00:00.000Z',
          'reason': '及时回复',
        },
      ],
      'meetings': [
        {
          'id': 'schedule:e1',
          'source': 'schedule',
          'title': '云平台周会',
          'startAt': '2026-12-23T03:00:00.000Z',
          'endAt': '2026-12-23T04:00:00.000Z',
          'location': '3F',
          'status': 'upcoming',
          'tip': '11:00 开始',
        },
      ],
      'summary': {
        'text': '今天完成了部署确认。',
        'suggestions': ['准备周会', '', 12],
      },
      'stats': {
        'todosPending': 1,
        'todosDoneToday': 0,
        'meetingsToday': 1,
        'importantEvents': 1,
      },
    });

    expect(brief.isAi, isTrue);
    expect(brief.todos.single.isHigh, isTrue);
    expect(brief.importantEvents.single.typeLabel, '@ 我的消息');
    expect(brief.meetings.single.isCall, isFalse);
    expect(brief.meetings.single.clockLabel, contains('–'));
    expect(brief.suggestions, ['准备周会']);
    expect(brief.stats.todosPending, 1);

    final next = brief.withoutTodo('t1');
    expect(next.todos, isEmpty);
    expect(next.focus.map((e) => e.id).toList(), ['schedule:e1']);
    expect(next.stats.todosPending, 0);
    expect(next.stats.todosDoneToday, 1);

    final empty = DailyBrief.fromJson(const {});
    expect(empty.isAi, isFalse);
    expect(empty.todos, isEmpty);
    expect(empty.meetings, isEmpty);
    expect(empty.summaryText, '');
  });
}
