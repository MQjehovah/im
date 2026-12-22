import 'package:flutter/material.dart';
import 'package:intl/intl.dart';

import '../../app.dart';
import '../../core/models.dart';
import '../../state/app_state.dart';
import '../../theme/app_theme.dart';
import '../../widgets/app_empty.dart';
import 'event_editor_sheet.dart';

DateTime _dateOnly(DateTime value) =>
    DateTime(value.year, value.month, value.day);

DateTime _mondayOf(DateTime day) =>
    _dateOnly(day).subtract(Duration(days: day.weekday - 1));

/// 工作台「日程」：按周切换、按天查看，支持新建 / 编辑 / 删除个人日程。
class SchedulePage extends StatefulWidget {
  final DateTime? initialDay;

  const SchedulePage({super.key, this.initialDay});

  @override
  State<SchedulePage> createState() => _SchedulePageState();
}

class _SchedulePageState extends State<SchedulePage> {
  AppState? _app;
  late DateTime _selectedDay;
  late DateTime _weekStart;
  bool _loadedOnce = false;
  bool _loading = false;
  String? _error;
  List<CalendarEvent> _events = [];

  @override
  void initState() {
    super.initState();
    _selectedDay = _dateOnly(widget.initialDay ?? DateTime.now());
    _weekStart = _mondayOf(_selectedDay);
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _app = AppScope.of(context);
    if (!_loadedOnce) {
      _loadedOnce = true;
      WidgetsBinding.instance.addPostFrameCallback((_) => _load());
    }
  }

  Future<void> _load() async {
    final app = _app;
    if (app == null) return;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final events = await app.api.getCalendarEvents(
        from: _weekStart,
        to: _weekStart.add(const Duration(days: 7)),
      );
      if (!mounted) return;
      setState(() {
        _events = events;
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

  void _selectDay(DateTime day) {
    setState(() => _selectedDay = _dateOnly(day));
  }

  void _shiftWeek(int weeks) {
    final nextStart = _weekStart.add(Duration(days: 7 * weeks));
    final weekdayOffset = _selectedDay.weekday - 1;
    setState(() {
      _weekStart = nextStart;
      _selectedDay = nextStart.add(Duration(days: weekdayOffset));
    });
    _load();
  }

  void _goToday() {
    final today = _dateOnly(DateTime.now());
    setState(() {
      _selectedDay = today;
      _weekStart = _mondayOf(today);
    });
    _load();
  }

  Future<void> _openEditor({CalendarEvent? event}) async {
    final app = _app;
    if (app == null) return;
    final now = DateTime.now();
    DateTime initialStart;
    if (event != null) {
      initialStart = event.startAt;
    } else if (_selectedDay == _dateOnly(now)) {
      initialStart = DateTime(
        now.year,
        now.month,
        now.day,
        now.hour,
      ).add(const Duration(hours: 1));
    } else {
      initialStart = DateTime(
        _selectedDay.year,
        _selectedDay.month,
        _selectedDay.day,
        9,
      );
    }
    final changed = await showCalendarEventEditor(
      context,
      api: app.api,
      initialStart: initialStart,
      event: event,
    );
    if (changed) await _load();
  }

  bool _occursOn(CalendarEvent event, DateTime day) {
    final startDay = _dateOnly(event.startAt);
    final endDay = _dateOnly(event.endAt);
    return !startDay.isAfter(day) && !endDay.isBefore(day);
  }

  @override
  Widget build(BuildContext context) {
    final dayEvents = _events.where((e) => _occursOn(e, _selectedDay)).toList()
      ..sort((a, b) {
        if (a.allDay != b.allDay) return a.allDay ? -1 : 1;
        return a.startAt.compareTo(b.startAt);
      });
    final monthLabel = DateFormat('yyyy年M月').format(_selectedDay);
    return Scaffold(
      appBar: AppBar(
        title: const Text('日程'),
        actions: [
          TextButton(onPressed: _goToday, child: const Text('今天')),
          IconButton(
            tooltip: '刷新',
            onPressed: _loading ? null : _load,
            icon: const Icon(Icons.refresh_rounded, size: 21),
          ),
          const SizedBox(width: 4),
        ],
      ),
      floatingActionButton: FloatingActionButton.extended(
        onPressed: () => _openEditor(),
        backgroundColor: AppColors.accent,
        foregroundColor: Colors.white,
        elevation: 2,
        icon: const Icon(Icons.add_rounded, size: 20),
        label: const Text(
          '新建日程',
          style: TextStyle(fontWeight: FontWeight.w600),
        ),
      ),
      body: Column(
        children: [
          Container(
            decoration: const BoxDecoration(
              color: AppColors.surface,
              border: Border(
                bottom: BorderSide(color: AppColors.borderWeak, width: 0.6),
              ),
            ),
            padding: const EdgeInsets.fromLTRB(8, 0, 8, 10),
            child: Column(
              children: [
                Row(
                  children: [
                    const SizedBox(width: 8),
                    Text(
                      monthLabel,
                      style: const TextStyle(
                        fontSize: 15,
                        fontWeight: FontWeight.w700,
                        color: AppColors.text,
                      ),
                    ),
                    const Spacer(),
                    IconButton(
                      tooltip: '上一周',
                      onPressed: () => _shiftWeek(-1),
                      icon: const Icon(Icons.chevron_left_rounded),
                    ),
                    IconButton(
                      tooltip: '下一周',
                      onPressed: () => _shiftWeek(1),
                      icon: const Icon(Icons.chevron_right_rounded),
                    ),
                  ],
                ),
                const SizedBox(height: 2),
                Row(
                  children: [
                    for (var i = 0; i < 7; i++)
                      Expanded(
                        child: _WeekDayCell(
                          day: _weekStart.add(Duration(days: i)),
                          weekdayLabel: const [
                            '一',
                            '二',
                            '三',
                            '四',
                            '五',
                            '六',
                            '日',
                          ][i],
                          selected:
                              _dateOnly(_weekStart.add(Duration(days: i))) ==
                              _selectedDay,
                          isToday:
                              _dateOnly(_weekStart.add(Duration(days: i))) ==
                              _dateOnly(DateTime.now()),
                          onTap: () =>
                              _selectDay(_weekStart.add(Duration(days: i))),
                        ),
                      ),
                  ],
                ),
              ],
            ),
          ),
          if (_error != null && _events.isNotEmpty)
            AppErrorBanner(message: _error!, onRetry: _load),
          Expanded(
            child: RefreshIndicator(
              onRefresh: _load,
              child: _buildBody(dayEvents),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildBody(List<CalendarEvent> dayEvents) {
    if (_loading && _events.isEmpty) {
      return const Center(child: CircularProgressIndicator(strokeWidth: 2.5));
    }
    if (_error != null && _events.isEmpty) {
      return ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        children: [
          AppEmpty(
            icon: Icons.cloud_off_rounded,
            title: '日程加载失败',
            subtitle: _error,
            action: OutlinedButton(onPressed: _load, child: const Text('重试')),
          ),
        ],
      );
    }
    final weekday = const [
      '一',
      '二',
      '三',
      '四',
      '五',
      '六',
      '日',
    ][_selectedDay.weekday - 1];
    final selectedLabel =
        '${_selectedDay.month}月${_selectedDay.day}日 星期$weekday';
    return ListView(
      physics: const AlwaysScrollableScrollPhysics(),
      padding: const EdgeInsets.fromLTRB(14, 12, 14, 96),
      children: [
        Padding(
          padding: const EdgeInsets.only(left: 4, bottom: 8),
          child: Row(
            children: [
              Text(
                selectedLabel,
                style: const TextStyle(
                  fontSize: 13,
                  fontWeight: FontWeight.w600,
                  color: AppColors.textSecondary,
                ),
              ),
              const Spacer(),
              Text(
                '${dayEvents.length} 项日程',
                style: const TextStyle(
                  fontSize: 11.5,
                  color: AppColors.textQuaternary,
                ),
              ),
            ],
          ),
        ),
        if (dayEvents.isEmpty)
          AppEmpty(
            icon: Icons.event_available_outlined,
            title: '当天没有日程',
            subtitle: '点击「新建日程」安排会议、提醒或个人事项',
            action: FilledButton.icon(
              onPressed: () => _openEditor(),
              icon: const Icon(Icons.add_rounded, size: 18),
              label: const Text('新建日程'),
            ),
          )
        else
          for (var i = 0; i < dayEvents.length; i++) ...[
            if (i > 0) const SizedBox(height: 8),
            _EventCard(
              event: dayEvents[i],
              day: _selectedDay,
              onTap: () => _openEditor(event: dayEvents[i]),
            ),
          ],
      ],
    );
  }
}

class _WeekDayCell extends StatelessWidget {
  final DateTime day;
  final String weekdayLabel;
  final bool selected;
  final bool isToday;
  final VoidCallback onTap;

  const _WeekDayCell({
    required this.day,
    required this.weekdayLabel,
    required this.selected,
    required this.isToday,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    return InkWell(
      borderRadius: BorderRadius.circular(12),
      onTap: onTap,
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 4),
        child: Column(
          children: [
            Text(
              weekdayLabel,
              style: TextStyle(
                fontSize: 11,
                fontWeight: FontWeight.w500,
                color: selected ? AppColors.accent : AppColors.textTertiary,
              ),
            ),
            const SizedBox(height: 4),
            Container(
              width: 34,
              height: 34,
              alignment: Alignment.center,
              decoration: BoxDecoration(
                color: selected ? AppColors.accent : Colors.transparent,
                shape: BoxShape.circle,
                border: !selected && isToday
                    ? Border.all(color: AppColors.accentBorder, width: 1.2)
                    : null,
              ),
              child: Text(
                '${day.day}',
                style: TextStyle(
                  fontSize: 14,
                  fontWeight: selected || isToday
                      ? FontWeight.w700
                      : FontWeight.w500,
                  color: selected
                      ? Colors.white
                      : (isToday ? AppColors.accent : AppColors.text2),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _EventCard extends StatelessWidget {
  final CalendarEvent event;
  final DateTime day;
  final VoidCallback onTap;

  const _EventCard({
    required this.event,
    required this.day,
    required this.onTap,
  });

  String _timeText() {
    if (event.allDay) return '全天';
    final startDay = _dateOnly(event.startAt);
    final endDay = _dateOnly(event.endAt);
    final start = DateFormat('HH:mm').format(event.startAt);
    final end = DateFormat('HH:mm').format(event.endAt);
    if (startDay == endDay) return '$start\n$end';
    if (startDay != day) return '进行中';
    final endLabel = DateFormat('MM-dd HH:mm').format(event.endAt);
    return '$start\n至 $endLabel';
  }

  @override
  Widget build(BuildContext context) {
    final ongoing = event.isOngoing;
    return Material(
      color: AppColors.surface,
      borderRadius: BorderRadius.circular(AppRadius.md),
      child: InkWell(
        borderRadius: BorderRadius.circular(AppRadius.md),
        onTap: onTap,
        child: Container(
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(AppRadius.md),
            border: Border.all(color: AppColors.borderWeak),
          ),
          child: IntrinsicHeight(
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Container(
                  width: 4,
                  decoration: BoxDecoration(
                    color: ongoing ? AppColors.accent : AppColors.accentBorder,
                    borderRadius: const BorderRadius.horizontal(
                      left: Radius.circular(AppRadius.md),
                    ),
                  ),
                ),
                SizedBox(
                  width: 66,
                  child: Padding(
                    padding: const EdgeInsets.symmetric(
                      vertical: 13,
                      horizontal: 8,
                    ),
                    child: Text(
                      _timeText(),
                      textAlign: TextAlign.center,
                      style: const TextStyle(
                        fontSize: 11.5,
                        height: 1.35,
                        fontWeight: FontWeight.w600,
                        color: AppColors.textTertiary,
                      ),
                    ),
                  ),
                ),
                Expanded(
                  child: Padding(
                    padding: const EdgeInsets.fromLTRB(2, 11, 12, 11),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Row(
                          children: [
                            Expanded(
                              child: Text(
                                event.title,
                                maxLines: 2,
                                overflow: TextOverflow.ellipsis,
                                style: const TextStyle(
                                  fontSize: 14.5,
                                  fontWeight: FontWeight.w600,
                                  color: AppColors.text,
                                ),
                              ),
                            ),
                            if (ongoing)
                              Container(
                                margin: const EdgeInsets.only(left: 6),
                                padding: const EdgeInsets.symmetric(
                                  horizontal: 6,
                                  vertical: 2,
                                ),
                                decoration: BoxDecoration(
                                  color: AppColors.successSoft,
                                  borderRadius: BorderRadius.circular(6),
                                ),
                                child: const Text(
                                  '进行中',
                                  style: TextStyle(
                                    fontSize: 10,
                                    fontWeight: FontWeight.w700,
                                    color: AppColors.success,
                                  ),
                                ),
                              ),
                          ],
                        ),
                        if (event.location.trim().isNotEmpty ||
                            event.description.trim().isNotEmpty) ...[
                          const SizedBox(height: 5),
                          if (event.location.trim().isNotEmpty)
                            Row(
                              children: [
                                const Icon(
                                  Icons.location_on_outlined,
                                  size: 13,
                                  color: AppColors.textQuaternary,
                                ),
                                const SizedBox(width: 3),
                                Expanded(
                                  child: Text(
                                    event.location,
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: const TextStyle(
                                      fontSize: 12,
                                      color: AppColors.textTertiary,
                                    ),
                                  ),
                                ),
                              ],
                            ),
                          if (event.description.trim().isNotEmpty) ...[
                            if (event.location.trim().isNotEmpty)
                              const SizedBox(height: 3),
                            Text(
                              event.description,
                              maxLines: 2,
                              overflow: TextOverflow.ellipsis,
                              style: const TextStyle(
                                fontSize: 12,
                                height: 1.4,
                                color: AppColors.textTertiary,
                              ),
                            ),
                          ],
                        ],
                      ],
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
