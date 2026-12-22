import 'dart:async';

import 'package:flutter/material.dart';

import '../../app.dart';
import '../../state/app_state.dart';
import '../../theme/app_theme.dart';

class SettingsPage extends StatefulWidget {
  const SettingsPage({super.key});

  @override
  State<SettingsPage> createState() => _SettingsPageState();
}

class _SettingsPageState extends State<SettingsPage> {
  AppState? _app;
  bool _loaded = false;
  bool _savingStatus = false;
  bool _dirty = false;

  String _status = 'online';
  final TextEditingController _customStatus = TextEditingController();
  final TextEditingController _customEmoji = TextEditingController();
  String _expiry = 'never';
  String? _statusMessage;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _app = AppScope.of(context);
    if (!_loaded) {
      _loaded = true;
      WidgetsBinding.instance.addPostFrameCallback((_) => _load());
    }
  }

  Future<void> _load() async {
    final app = _app;
    if (app == null) return;
    final selfId = app.me?.id;
    if (selfId != null) await app.loadPresenceFor([selfId]);
    if (!mounted) return;
    _syncFromPresence();
  }

  void _syncFromPresence() {
    final app = _app;
    final selfId = app?.me?.id;
    if (app == null || selfId == null || _dirty) return;
    final p = app.presenceOf(selfId);
    setState(() {
      _status = p.online && p.status != 'offline' ? p.status : 'online';
      _customStatus.text = p.customStatus ?? '';
      _customEmoji.text = p.customEmoji ?? '';
    });
  }

  @override
  void dispose() {
    _customStatus.dispose();
    _customEmoji.dispose();
    super.dispose();
  }

  int? _ttlSeconds() {
    final now = DateTime.now();
    return switch (_expiry) {
      '1h' => 3600,
      '4h' => 14400,
      '8h' => 28800,
      '7d' => 604800,
      'today' => () {
          final next = DateTime(now.year, now.month, now.day + 1);
          final secs = next.difference(now).inSeconds;
          return secs < 60 ? 60 : secs;
        }(),
      _ => null,
    };
  }

  Future<void> _saveStatus() async {
    final app = _app;
    if (app == null || _savingStatus) return;
    setState(() {
      _savingStatus = true;
      _statusMessage = null;
    });
    final clear = _expiry == 'clear';
    final ok = await app.updateMyPresence(
      status: _status,
      customStatus: clear ? null : (_customStatus.text.trim().isEmpty ? null : _customStatus.text.trim()),
      customEmoji: clear ? null : (_customEmoji.text.trim().isEmpty ? null : _customEmoji.text.trim()),
      ttlSeconds: clear ? null : _ttlSeconds(),
      clearTtl: clear || _expiry == 'never',
    );
    if (!mounted) return;
    setState(() {
      _savingStatus = false;
      _dirty = false;
      _statusMessage = ok ? '状态已更新' : '保存失败，请稍后重试';
      if (ok && clear) {
        _customStatus.clear();
        _customEmoji.clear();
        _expiry = 'never';
      }
    });
    if (ok) {
      unawaited(Future<void>.delayed(const Duration(milliseconds: 120), () {
        if (mounted) setState(() => _statusMessage = null);
      }));
    }
  }

  Future<void> _pickTime(String current, ValueChanged<String> onPicked) async {
    final parts = current.split(':');
    final initial = TimeOfDay(
      hour: int.tryParse(parts.isNotEmpty ? parts[0] : '') ?? 22,
      minute: int.tryParse(parts.length > 1 ? parts[1] : '') ?? 0,
    );
    final picked = await showTimePicker(context: context, initialTime: initial);
    if (picked == null) return;
    onPicked('${picked.hour.toString().padLeft(2, '0')}:${picked.minute.toString().padLeft(2, '0')}');
  }

  @override
  Widget build(BuildContext context) {
    final app = AppScope.of(context);
    final settings = app.notificationSettings;
    final selfId = app.me?.id;
    final presence = selfId == null ? null : app.presenceOf(selfId);
    return Scaffold(
      appBar: AppBar(title: const Text('设置')),
      body: ListView(
        padding: const EdgeInsets.fromLTRB(14, 12, 14, 28),
        children: [
          _SectionTitle(title: '个人状态'),
          Container(
            padding: const EdgeInsets.all(14),
            decoration: BoxDecoration(
              color: AppColors.surface,
              borderRadius: BorderRadius.circular(AppRadius.lg),
              border: Border.all(color: AppColors.borderWeak),
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                if (presence != null)
                  Container(
                    width: double.infinity,
                    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
                    decoration: BoxDecoration(
                      color: AppColors.surfaceSubtle,
                      borderRadius: BorderRadius.circular(AppRadius.md),
                    ),
                    child: Text(
                      '当前展示：${presence.summary}${presence.online ? '' : '（离线）'}',
                      style: const TextStyle(fontSize: 12.5, color: AppColors.textSecondary),
                    ),
                  ),
                const SizedBox(height: 12),
                const Text(
                  '在线状态',
                  style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600, color: AppColors.textSecondary),
                ),
                const SizedBox(height: 8),
                Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  children: [
                    for (final item in const [
                      ('online', '在线', Icons.circle),
                      ('busy', '忙碌', Icons.do_not_disturb_on_rounded),
                      ('away', '离开', Icons.schedule_rounded),
                      ('dnd', '勿扰', Icons.bedtime_rounded),
                    ])
                      ChoiceChip(
                        label: Text(item.$2),
                        avatar: Icon(
                          item.$3,
                          size: 14,
                          color: _status == item.$1 ? AppColors.accent : _statusColor(item.$1),
                        ),
                        selected: _status == item.$1,
                        showCheckmark: false,
                        selectedColor: AppColors.accentSoft,
                        labelStyle: TextStyle(
                          fontSize: 13,
                          color: _status == item.$1 ? AppColors.accent : AppColors.textSecondary,
                          fontWeight: _status == item.$1 ? FontWeight.w600 : FontWeight.w500,
                        ),
                        side: BorderSide(
                          color: _status == item.$1 ? AppColors.accentBorder : AppColors.borderWeak,
                        ),
                        onSelected: (_) {
                          setState(() {
                            _status = item.$1;
                            _dirty = true;
                          });
                        },
                      ),
                  ],
                ),
                const SizedBox(height: 14),
                Row(
                  children: [
                    SizedBox(
                      width: 72,
                      child: TextField(
                        controller: _customEmoji,
                        maxLength: 16,
                        onChanged: (_) => _dirty = true,
                        decoration: const InputDecoration(
                          hintText: '📅',
                          counterText: '',
                          isDense: true,
                          contentPadding: EdgeInsets.symmetric(horizontal: 10, vertical: 10),
                        ),
                      ),
                    ),
                    const SizedBox(width: 8),
                    Expanded(
                      child: TextField(
                        controller: _customStatus,
                        maxLength: 60,
                        onChanged: (_) => _dirty = true,
                        decoration: const InputDecoration(
                          hintText: '自定义状态，如：在开会',
                          counterText: '',
                          isDense: true,
                          contentPadding: EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                        ),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 8),
                Row(
                  children: [
                    const Text(
                      '有效期',
                      style: TextStyle(fontSize: 12.5, color: AppColors.textSecondary),
                    ),
                    const SizedBox(width: 10),
                    Expanded(
                      child: DropdownButtonFormField<String>(
                        initialValue: _expiry,
                        isExpanded: true,
                        decoration: const InputDecoration(
                          isDense: true,
                          contentPadding: EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                        ),
                        items: const [
                          DropdownMenuItem(value: 'never', child: Text('不过期')),
                          DropdownMenuItem(value: '1h', child: Text('1 小时')),
                          DropdownMenuItem(value: '4h', child: Text('4 小时')),
                          DropdownMenuItem(value: '8h', child: Text('8 小时')),
                          DropdownMenuItem(value: 'today', child: Text('今天')),
                          DropdownMenuItem(value: '7d', child: Text('7 天')),
                          DropdownMenuItem(value: 'clear', child: Text('清除自定义状态')),
                        ],
                        onChanged: (value) {
                          if (value == null) return;
                          setState(() {
                            _expiry = value;
                            _dirty = true;
                          });
                        },
                      ),
                    ),
                  ],
                ),
                if (_expiry == 'clear')
                  const Padding(
                    padding: EdgeInsets.only(top: 8),
                    child: Text(
                      '保存后将清除自定义文字与表情，保留手动状态选择',
                      style: TextStyle(fontSize: 11.5, color: AppColors.textTertiary),
                    ),
                  ),
                const SizedBox(height: 12),
                Row(
                  children: [
                    if (_statusMessage != null)
                      Expanded(
                        child: Text(
                          _statusMessage!,
                          style: TextStyle(
                            fontSize: 12.5,
                            color: _statusMessage!.contains('失败')
                                ? AppColors.danger
                                : AppColors.success,
                          ),
                        ),
                      )
                    else
                      const Spacer(),
                    FilledButton(
                      onPressed: _savingStatus ? null : _saveStatus,
                      style: FilledButton.styleFrom(
                        minimumSize: const Size(112, 40),
                        padding: const EdgeInsets.symmetric(horizontal: 18),
                      ),
                      child: Text(_savingStatus ? '保存中…' : '保存状态'),
                    ),
                  ],
                ),
              ],
            ),
          ),
          const SizedBox(height: 18),
          _SectionTitle(title: '消息通知'),
          _SettingsCard(
            children: [
              _SwitchRow(
                title: '消息提示音',
                subtitle: '收到新消息时播放提示音',
                value: settings.soundEnabled,
                onChanged: (v) => app.updateNotificationSettings({'soundEnabled': v}),
              ),
              const Divider(height: 1, indent: 14),
              _SwitchRow(
                title: '仅提醒 @ 我与单聊',
                subtitle: '群聊中只有被 @ 时才提醒',
                value: settings.mentionOnly,
                onChanged: (v) => app.updateNotificationSettings({'mentionOnly': v}),
              ),
              const Divider(height: 1, indent: 14),
              _SwitchRow(
                title: '通知显示消息预览',
                subtitle: '关闭后通知中只显示「你收到一条新消息」',
                value: settings.previewEnabled,
                onChanged: (v) => app.updateNotificationSettings({'previewEnabled': v}),
              ),
            ],
          ),
          const SizedBox(height: 18),
          _SectionTitle(title: '免打扰'),
          _SettingsCard(
            children: [
              _SwitchRow(
                title: '启用免打扰时段',
                subtitle: '支持跨零点，例如 22:00 至次日 08:00；起止相同表示不生效',
                value: settings.dndEnabled,
                onChanged: (v) => app.updateNotificationSettings({'dndEnabled': v}),
              ),
              const Divider(height: 1, indent: 14),
              Padding(
                padding: const EdgeInsets.fromLTRB(14, 10, 14, 10),
                child: Row(
                  children: [
                    Expanded(
                      child: OutlinedButton(
                        onPressed: settings.dndEnabled
                            ? () => _pickTime(settings.dndStart, (v) {
                                  app.updateNotificationSettings({'dndStart': v});
                                })
                            : null,
                        child: Text('开始 ${settings.dndStart}'),
                      ),
                    ),
                    const Padding(
                      padding: EdgeInsets.symmetric(horizontal: 8),
                      child: Text('至', style: TextStyle(color: AppColors.textTertiary)),
                    ),
                    Expanded(
                      child: OutlinedButton(
                        onPressed: settings.dndEnabled
                            ? () => _pickTime(settings.dndEnd, (v) {
                                  app.updateNotificationSettings({'dndEnd': v});
                                })
                            : null,
                        child: Text('结束 ${settings.dndEnd}'),
                      ),
                    ),
                  ],
                ),
              ),
              const Divider(height: 1, indent: 14),
              _SwitchRow(
                title: '免打扰期间 @ 我仍提醒',
                subtitle: '关闭后免打扰时段内所有消息都静默',
                value: settings.dndAllowMentions,
                onChanged: (v) => app.updateNotificationSettings({'dndAllowMentions': v}),
              ),
            ],
          ),
          const SizedBox(height: 12),
          const Text(
            '通知设置会同步到你的其他设备（Web / 桌面端）。',
            style: TextStyle(fontSize: 11.5, color: AppColors.textQuaternary),
          ),
        ],
      ),
    );
  }

  Color _statusColor(String status) => switch (status) {
        'online' => AppColors.online,
        'busy' => AppColors.danger,
        'away' => const Color(0xFFEAB308),
        'dnd' => const Color(0xFF7C3AED),
        _ => AppColors.textQuaternary,
      };
}

class _SectionTitle extends StatelessWidget {
  final String title;
  const _SectionTitle({required this.title});

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.only(left: 4, bottom: 8),
      child: Text(
        title,
        style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: AppColors.textSecondary),
      ),
    );
  }
}

class _SettingsCard extends StatelessWidget {
  final List<Widget> children;
  const _SettingsCard({required this.children});

  @override
  Widget build(BuildContext context) {
    return Container(
      decoration: BoxDecoration(
        color: AppColors.surface,
        borderRadius: BorderRadius.circular(AppRadius.lg),
        border: Border.all(color: AppColors.borderWeak),
      ),
      child: Column(children: children),
    );
  }
}

class _SwitchRow extends StatelessWidget {
  final String title;
  final String? subtitle;
  final bool value;
  final ValueChanged<bool> onChanged;

  const _SwitchRow({
    required this.title,
    this.subtitle,
    required this.value,
    required this.onChanged,
  });

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(14, 10, 8, 10),
      child: Row(
        children: [
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  title,
                  style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w500, color: AppColors.text),
                ),
                if (subtitle != null) ...[
                  const SizedBox(height: 2),
                  Text(
                    subtitle!,
                    style: const TextStyle(fontSize: 11.5, height: 1.4, color: AppColors.textTertiary),
                  ),
                ],
              ],
            ),
          ),
          Switch(value: value, onChanged: onChanged),
        ],
      ),
    );
  }
}
