import 'package:flutter/material.dart';

import '../../../core/models.dart';
import '../../../state/app_state.dart';
import '../../../theme/app_theme.dart';
import '../../schedule/event_editor_sheet.dart';
import '../../schedule/schedule_page.dart';
import '../workbench_plugin.dart';

/// 工作台「日程」插件：展示接下来 30 天的日程，可直接新建 / 编辑。
class SchedulePlugin extends WorkbenchPlugin {
  @override
  String get id => 'core.schedule';

  @override
  String get name => '日程';

  @override
  int get order => 26;

  @override
  Widget build(BuildContext context, WorkbenchContext ctx) {
    return _ScheduleSection(
      key: ValueKey('schedule-${ctx.refreshTick}'),
      ctx: ctx,
    );
  }
}

class _ScheduleSection extends StatefulWidget {
  final WorkbenchContext ctx;

  const _ScheduleSection({super.key, required this.ctx});

  @override
  State<_ScheduleSection> createState() => _ScheduleSectionState();
}

class _ScheduleSectionState extends State<_ScheduleSection> {
  bool _loading = true;
  String? _error;
  List<CalendarEvent> _events = [];

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    if (mounted) {
      setState(() {
        _loading = true;
        _error = null;
      });
    }
    try {
      final now = DateTime.now();
      final from = DateTime(now.year, now.month, now.day);
      final events = await widget.ctx.app.api.getCalendarEvents(
        from: from,
        to: from.add(const Duration(days: 30)),
      );
      if (!mounted) return;
      final upcoming = events.where((e) => !e.endAt.isBefore(now)).toList()
        ..sort((a, b) {
          if (a.allDay != b.allDay) return a.allDay ? -1 : 1;
          return a.startAt.compareTo(b.startAt);
        });
      setState(() {
        _events = upcoming.take(3).toList();
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = AppState.messageOf(e);
        _loading = false;
      });
    }
  }

  Future<void> _openEditor({CalendarEvent? event}) async {
    final now = DateTime.now();
    final start =
        event?.startAt ??
        DateTime(
          now.year,
          now.month,
          now.day,
          now.hour,
        ).add(const Duration(hours: 1));
    final changed = await showCalendarEventEditor(
      context,
      api: widget.ctx.app.api,
      initialStart: start,
      event: event,
    );
    if (changed) await _load();
  }

  Future<void> _openAll() async {
    await Navigator.of(
      context,
    ).push<void>(MaterialPageRoute<void>(builder: (_) => const SchedulePage()));
    await _load();
  }

  String _timeLabel(CalendarEvent event) {
    final now = DateTime.now();
    final today = DateTime(now.year, now.month, now.day);
    final startDay = DateTime(
      event.startAt.year,
      event.startAt.month,
      event.startAt.day,
    );
    final dayLabel = startDay == today
        ? '今天'
        : (startDay == today.add(const Duration(days: 1))
              ? '明天'
              : '${event.startAt.month}月${event.startAt.day}日');
    if (event.allDay) return '$dayLabel · 全天';
    final time =
        '${event.startAt.hour.toString().padLeft(2, '0')}:${event.startAt.minute.toString().padLeft(2, '0')}';
    return '$dayLabel $time';
  }

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          children: [
            const Padding(
              padding: EdgeInsets.only(left: 4),
              child: Text(
                '日程',
                style: TextStyle(
                  fontSize: 13,
                  fontWeight: FontWeight.w600,
                  color: AppColors.textSecondary,
                ),
              ),
            ),
            const Spacer(),
            IconButton(
              tooltip: '新建日程',
              onPressed: () => _openEditor(),
              visualDensity: VisualDensity.compact,
              icon: const Icon(
                Icons.add_rounded,
                size: 19,
                color: AppColors.textTertiary,
              ),
            ),
            TextButton(
              onPressed: _openAll,
              style: TextButton.styleFrom(
                minimumSize: const Size(0, 30),
                padding: const EdgeInsets.symmetric(horizontal: 8),
                tapTargetSize: MaterialTapTargetSize.shrinkWrap,
              ),
              child: const Text('全部', style: TextStyle(fontSize: 12.5)),
            ),
          ],
        ),
        const SizedBox(height: 2),
        Container(
          width: double.infinity,
          decoration: BoxDecoration(
            color: AppColors.surface,
            borderRadius: BorderRadius.circular(AppRadius.lg),
            border: Border.all(color: AppColors.borderWeak),
          ),
          clipBehavior: Clip.antiAlias,
          child: _loading
              ? const Padding(
                  padding: EdgeInsets.symmetric(vertical: 18),
                  child: Center(
                    child: CircularProgressIndicator(strokeWidth: 2.5),
                  ),
                )
              : _error != null
              ? _InfoRow(
                  icon: Icons.cloud_off_rounded,
                  text: '日程加载失败：$_error',
                  action: TextButton(onPressed: _load, child: const Text('重试')),
                )
              : _events.isEmpty
              ? _InfoRow(
                  icon: Icons.event_available_outlined,
                  text: '接下来 30 天没有日程',
                  action: TextButton(
                    onPressed: () => _openEditor(),
                    child: const Text('新建'),
                  ),
                )
              : Column(
                  children: [
                    for (var i = 0; i < _events.length; i++) ...[
                      if (i > 0) const Divider(height: 1, indent: 48),
                      InkWell(
                        onTap: () => _openEditor(event: _events[i]),
                        child: Padding(
                          padding: const EdgeInsets.fromLTRB(12, 9, 10, 9),
                          child: Row(
                            children: [
                              Container(
                                width: 32,
                                height: 32,
                                decoration: BoxDecoration(
                                  color: const Color(
                                    0xFF7C3AED,
                                  ).withValues(alpha: 0.1),
                                  borderRadius: BorderRadius.circular(8),
                                ),
                                child: const Icon(
                                  Icons.event_outlined,
                                  size: 17,
                                  color: Color(0xFF7C3AED),
                                ),
                              ),
                              const SizedBox(width: 10),
                              Expanded(
                                child: Column(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  children: [
                                    Text(
                                      _events[i].title,
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                      style: const TextStyle(
                                        fontSize: 13.5,
                                        fontWeight: FontWeight.w500,
                                        color: AppColors.text,
                                      ),
                                    ),
                                    const SizedBox(height: 2),
                                    Text(
                                      _events[i].location.trim().isEmpty
                                          ? _timeLabel(_events[i])
                                          : '${_timeLabel(_events[i])} · ${_events[i].location}',
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                      style: const TextStyle(
                                        fontSize: 11.5,
                                        color: AppColors.textTertiary,
                                      ),
                                    ),
                                  ],
                                ),
                              ),
                              const Icon(
                                Icons.chevron_right_rounded,
                                size: 17,
                                color: AppColors.textQuaternary,
                              ),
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

class _InfoRow extends StatelessWidget {
  final IconData icon;
  final String text;
  final Widget? action;

  const _InfoRow({required this.icon, required this.text, this.action});

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 13, vertical: 12),
      child: Row(
        children: [
          Icon(icon, size: 18, color: AppColors.textQuaternary),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              text,
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: const TextStyle(
                fontSize: 12.5,
                color: AppColors.textTertiary,
              ),
            ),
          ),
          ?action,
        ],
      ),
    );
  }
}
