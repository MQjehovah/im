import 'package:flutter/material.dart';
import 'package:intl/intl.dart';

import '../../core/api_client.dart';
import '../../core/models.dart';
import '../../state/app_state.dart';
import '../../theme/app_theme.dart';

const List<(int?, String)> kRemindOptions = [
  (null, '不提醒'),
  (0, '开始时'),
  (5, '5 分钟前'),
  (15, '15 分钟前'),
  (30, '30 分钟前'),
  (60, '1 小时前'),
  (1440, '1 天前'),
];

/// 打开日程新建/编辑面板；保存或删除成功返回 true。
Future<bool> showCalendarEventEditor(
  BuildContext context, {
  required ApiClient api,
  DateTime? initialStart,
  CalendarEvent? event,
}) async {
  final changed = await showModalBottomSheet<bool>(
    context: context,
    isScrollControlled: true,
    builder: (sheetContext) => Padding(
      padding: EdgeInsets.only(
        bottom: MediaQuery.of(sheetContext).viewInsets.bottom,
      ),
      child: _CalendarEventEditor(
        api: api,
        initialStart: initialStart,
        event: event,
      ),
    ),
  );
  return changed == true;
}

class _CalendarEventEditor extends StatefulWidget {
  final ApiClient api;
  final DateTime? initialStart;
  final CalendarEvent? event;

  const _CalendarEventEditor({
    required this.api,
    this.initialStart,
    this.event,
  });

  @override
  State<_CalendarEventEditor> createState() => _CalendarEventEditorState();
}

class _CalendarEventEditorState extends State<_CalendarEventEditor> {
  final TextEditingController _titleController = TextEditingController();
  final TextEditingController _locationController = TextEditingController();
  final TextEditingController _descriptionController = TextEditingController();

  late DateTime _startAt;
  late DateTime _endAt;
  late bool _allDay;
  int? _remindMinutes;
  bool _saving = false;
  String? _titleError;

  bool get _isEditing => widget.event != null;

  @override
  void initState() {
    super.initState();
    final event = widget.event;
    if (event != null) {
      _titleController.text = event.title;
      _locationController.text = event.location;
      _descriptionController.text = event.description;
      _startAt = event.startAt;
      _endAt = event.endAt;
      _allDay = event.allDay;
      _remindMinutes = event.remindMinutes;
    } else {
      final now = DateTime.now();
      var base = widget.initialStart ?? now.add(const Duration(hours: 1));
      if (widget.initialStart == null) {
        base = DateTime(base.year, base.month, base.day, base.hour);
      }
      _startAt = base;
      _endAt = base.add(const Duration(hours: 1));
      _allDay = false;
      _remindMinutes = 15;
    }
  }

  @override
  void dispose() {
    _titleController.dispose();
    _locationController.dispose();
    _descriptionController.dispose();
    super.dispose();
  }

  Future<void> _pickDate({required bool isStart}) async {
    final current = isStart ? _startAt : _endAt;
    final picked = await showDatePicker(
      context: context,
      initialDate: current,
      firstDate: DateTime(2020),
      lastDate: DateTime(2100),
    );
    if (picked == null || !mounted) return;
    setState(() {
      if (isStart) {
        _startAt = DateTime(
          picked.year,
          picked.month,
          picked.day,
          _startAt.hour,
          _startAt.minute,
        );
        if (_endAt.isBefore(_startAt)) {
          _endAt = _startAt.add(const Duration(hours: 1));
        }
      } else {
        _endAt = DateTime(
          picked.year,
          picked.month,
          picked.day,
          _endAt.hour,
          _endAt.minute,
        );
      }
    });
  }

  Future<void> _pickTime({required bool isStart}) async {
    final current = isStart ? _startAt : _endAt;
    final picked = await showTimePicker(
      context: context,
      initialTime: TimeOfDay.fromDateTime(current),
    );
    if (picked == null || !mounted) return;
    setState(() {
      final base = isStart ? _startAt : _endAt;
      final next = DateTime(
        base.year,
        base.month,
        base.day,
        picked.hour,
        picked.minute,
      );
      if (isStart) {
        _startAt = next;
        if (_endAt.isBefore(_startAt)) {
          _endAt = _startAt.add(const Duration(hours: 1));
        }
      } else {
        _endAt = next;
      }
    });
  }

  Future<void> _save() async {
    if (_saving) return;
    final title = _titleController.text.trim();
    if (title.isEmpty) {
      setState(() => _titleError = '请输入日程标题');
      return;
    }
    var start = _startAt;
    var end = _endAt;
    if (_allDay) {
      start = DateTime(start.year, start.month, start.day);
      end = DateTime(end.year, end.month, end.day, 23, 59);
    }
    if (end.isBefore(start)) {
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(const SnackBar(content: Text('结束时间不能早于开始时间')));
      return;
    }
    setState(() {
      _saving = true;
      _titleError = null;
    });
    try {
      final event = widget.event;
      if (event == null) {
        await widget.api.createCalendarEvent(
          title: title,
          description: _descriptionController.text.trim(),
          location: _locationController.text.trim(),
          startAt: start,
          endAt: end,
          allDay: _allDay,
          remindMinutes: _remindMinutes,
        );
      } else {
        await widget.api.updateCalendarEvent(
          event.id,
          title: title,
          description: _descriptionController.text.trim(),
          location: _locationController.text.trim(),
          startAt: start,
          endAt: end,
          allDay: _allDay,
          remindMinutes: _remindMinutes,
        );
      }
      if (!mounted) return;
      Navigator.of(context).pop(true);
    } catch (e) {
      if (!mounted) return;
      setState(() => _saving = false);
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text('保存失败：${AppState.messageOf(e)}')));
    }
  }

  Future<void> _delete() async {
    final event = widget.event;
    if (event == null || _saving) return;
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('删除日程'),
        content: Text('确定删除「${event.title}」吗？'),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(false),
            child: const Text('取消'),
          ),
          FilledButton(
            style: FilledButton.styleFrom(backgroundColor: AppColors.danger),
            onPressed: () => Navigator.of(ctx).pop(true),
            child: const Text('删除'),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;
    setState(() => _saving = true);
    try {
      await widget.api.deleteCalendarEvent(event.id);
      if (!mounted) return;
      Navigator.of(context).pop(true);
    } catch (e) {
      if (!mounted) return;
      setState(() => _saving = false);
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text('删除失败：${AppState.messageOf(e)}')));
    }
  }

  @override
  Widget build(BuildContext context) {
    final dateFormat = DateFormat('yyyy-MM-dd');
    final timeFormat = DateFormat('HH:mm');
    return SafeArea(
      top: false,
      child: ConstrainedBox(
        constraints: BoxConstraints(
          maxHeight: MediaQuery.of(context).size.height * 0.92,
        ),
        child: SingleChildScrollView(
          padding: const EdgeInsets.fromLTRB(18, 0, 18, 18),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  Text(
                    _isEditing ? '编辑日程' : '新建日程',
                    style: const TextStyle(
                      fontSize: 17,
                      fontWeight: FontWeight.w700,
                      color: AppColors.text,
                    ),
                  ),
                  const Spacer(),
                  IconButton(
                    onPressed: _saving
                        ? null
                        : () => Navigator.of(context).pop(false),
                    icon: const Icon(Icons.close_rounded, size: 20),
                  ),
                ],
              ),
              TextField(
                controller: _titleController,
                autofocus: !_isEditing,
                maxLength: 200,
                decoration: InputDecoration(
                  hintText: '日程标题',
                  counterText: '',
                  errorText: _titleError,
                  prefixIcon: const Icon(Icons.edit_outlined, size: 18),
                ),
                onChanged: (_) {
                  if (_titleError != null) setState(() => _titleError = null);
                },
              ),
              const SizedBox(height: 10),
              Container(
                padding: const EdgeInsets.symmetric(
                  horizontal: 12,
                  vertical: 4,
                ),
                decoration: BoxDecoration(
                  color: AppColors.surfaceSubtle,
                  borderRadius: BorderRadius.circular(AppRadius.md),
                  border: Border.all(color: AppColors.borderWeak),
                ),
                child: Column(
                  children: [
                    _DateTimeRow(
                      label: '开始',
                      dateText: dateFormat.format(_startAt),
                      timeText: _allDay ? null : timeFormat.format(_startAt),
                      onPickDate: () => _pickDate(isStart: true),
                      onPickTime: _allDay
                          ? null
                          : () => _pickTime(isStart: true),
                    ),
                    const Divider(height: 1),
                    _DateTimeRow(
                      label: '结束',
                      dateText: dateFormat.format(_endAt),
                      timeText: _allDay ? null : timeFormat.format(_endAt),
                      onPickDate: () => _pickDate(isStart: false),
                      onPickTime: _allDay
                          ? null
                          : () => _pickTime(isStart: false),
                    ),
                    const Divider(height: 1),
                    SwitchListTile(
                      contentPadding: EdgeInsets.zero,
                      dense: true,
                      title: const Text(
                        '全天日程',
                        style: TextStyle(
                          fontSize: 13.5,
                          fontWeight: FontWeight.w500,
                        ),
                      ),
                      value: _allDay,
                      onChanged: (value) => setState(() => _allDay = value),
                    ),
                  ],
                ),
              ),
              const SizedBox(height: 10),
              DropdownButtonFormField<int?>(
                initialValue: _remindMinutes,
                isExpanded: true,
                decoration: const InputDecoration(
                  labelText: '提醒',
                  prefixIcon: Icon(Icons.notifications_none_rounded, size: 18),
                ),
                items: [
                  for (final option in kRemindOptions)
                    DropdownMenuItem<int?>(
                      value: option.$1,
                      child: Text(option.$2),
                    ),
                ],
                onChanged: (value) => setState(() => _remindMinutes = value),
              ),
              const SizedBox(height: 10),
              TextField(
                controller: _locationController,
                maxLength: 200,
                decoration: const InputDecoration(
                  hintText: '地点（可选）',
                  counterText: '',
                  prefixIcon: Icon(Icons.location_on_outlined, size: 18),
                ),
              ),
              const SizedBox(height: 10),
              TextField(
                controller: _descriptionController,
                maxLength: 5000,
                maxLines: 3,
                decoration: const InputDecoration(
                  hintText: '备注（可选）',
                  counterText: '',
                  alignLabelWithHint: true,
                ),
              ),
              const SizedBox(height: 16),
              FilledButton(
                onPressed: _saving ? null : _save,
                child: _saving
                    ? const SizedBox(
                        width: 18,
                        height: 18,
                        child: CircularProgressIndicator(
                          strokeWidth: 2,
                          color: Colors.white,
                        ),
                      )
                    : Text(_isEditing ? '保存修改' : '创建日程'),
              ),
              if (_isEditing) ...[
                const SizedBox(height: 8),
                Center(
                  child: TextButton.icon(
                    onPressed: _saving ? null : _delete,
                    style: TextButton.styleFrom(
                      foregroundColor: AppColors.danger,
                    ),
                    icon: const Icon(Icons.delete_outline_rounded, size: 18),
                    label: const Text('删除日程'),
                  ),
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}

class _DateTimeRow extends StatelessWidget {
  final String label;
  final String dateText;
  final String? timeText;
  final VoidCallback onPickDate;
  final VoidCallback? onPickTime;

  const _DateTimeRow({
    required this.label,
    required this.dateText,
    required this.timeText,
    required this.onPickDate,
    this.onPickTime,
  });

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 4),
      child: Row(
        children: [
          SizedBox(
            width: 42,
            child: Text(
              label,
              style: const TextStyle(
                fontSize: 13,
                color: AppColors.textTertiary,
              ),
            ),
          ),
          Expanded(
            child: InkWell(
              borderRadius: BorderRadius.circular(8),
              onTap: onPickDate,
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 7),
                child: Row(
                  children: [
                    const Icon(
                      Icons.calendar_today_outlined,
                      size: 14,
                      color: AppColors.textTertiary,
                    ),
                    const SizedBox(width: 6),
                    Text(
                      dateText,
                      style: const TextStyle(
                        fontSize: 13.5,
                        color: AppColors.text2,
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
          if (timeText != null && onPickTime != null)
            InkWell(
              borderRadius: BorderRadius.circular(8),
              onTap: onPickTime,
              child: Container(
                padding: const EdgeInsets.symmetric(
                  horizontal: 10,
                  vertical: 6,
                ),
                decoration: BoxDecoration(
                  color: AppColors.accentSoft,
                  borderRadius: BorderRadius.circular(8),
                ),
                child: Text(
                  timeText!,
                  style: const TextStyle(
                    fontSize: 13.5,
                    fontWeight: FontWeight.w600,
                    color: AppColors.accent,
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }
}
