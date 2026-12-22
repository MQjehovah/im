import 'package:flutter/material.dart';

import '../../../core/models.dart';
import '../../../state/app_state.dart';
import '../../../theme/app_theme.dart';
import '../../drive/drive_page.dart';
import '../workbench_plugin.dart';

/// 工作台「云盘」插件：展示个人云盘用量与最近条目，进入云盘页面管理文件。
class DrivePlugin extends WorkbenchPlugin {
  @override
  String get id => 'core.drive';

  @override
  String get name => '云盘';

  @override
  int get order => 27;

  @override
  Widget build(BuildContext context, WorkbenchContext ctx) {
    return _DriveSection(key: ValueKey('drive-${ctx.refreshTick}'), ctx: ctx);
  }
}

class _DriveSection extends StatefulWidget {
  final WorkbenchContext ctx;

  const _DriveSection({super.key, required this.ctx});

  @override
  State<_DriveSection> createState() => _DriveSectionState();
}

class _DriveSectionState extends State<_DriveSection> {
  bool _loading = true;
  String? _error;
  DriveListing? _listing;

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
      final listing = await widget.ctx.app.api.listDriveItems();
      if (!mounted) return;
      setState(() {
        _listing = listing;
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

  Future<void> _openDrive() async {
    await Navigator.of(
      context,
    ).push<void>(MaterialPageRoute<void>(builder: (_) => const DrivePage()));
    await _load();
  }

  @override
  Widget build(BuildContext context) {
    final listing = _listing;
    final items = listing?.items.take(3).toList() ?? const <DriveItem>[];
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          children: [
            const Padding(
              padding: EdgeInsets.only(left: 4),
              child: Text(
                '云盘',
                style: TextStyle(
                  fontSize: 13,
                  fontWeight: FontWeight.w600,
                  color: AppColors.textSecondary,
                ),
              ),
            ),
            const Spacer(),
            TextButton(
              onPressed: _openDrive,
              style: TextButton.styleFrom(
                minimumSize: const Size(0, 30),
                padding: const EdgeInsets.symmetric(horizontal: 8),
                tapTargetSize: MaterialTapTargetSize.shrinkWrap,
              ),
              child: const Text('打开云盘', style: TextStyle(fontSize: 12.5)),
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
          child: _loading && listing == null
              ? const Padding(
                  padding: EdgeInsets.symmetric(vertical: 18),
                  child: Center(
                    child: CircularProgressIndicator(strokeWidth: 2.5),
                  ),
                )
              : _error != null && listing == null
              ? _InfoRow(
                  icon: Icons.cloud_off_rounded,
                  text: '云盘加载失败：$_error',
                  action: TextButton(onPressed: _load, child: const Text('重试')),
                )
              : Column(
                  children: [
                    InkWell(
                      onTap: _openDrive,
                      child: Padding(
                        padding: const EdgeInsets.fromLTRB(13, 10, 10, 10),
                        child: Row(
                          children: [
                            Container(
                              width: 34,
                              height: 34,
                              decoration: BoxDecoration(
                                color: const Color(
                                  0xFF0284C7,
                                ).withValues(alpha: 0.1),
                                borderRadius: BorderRadius.circular(9),
                              ),
                              child: const Icon(
                                Icons.cloud_outlined,
                                size: 18,
                                color: Color(0xFF0284C7),
                              ),
                            ),
                            const SizedBox(width: 10),
                            Expanded(
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  const Text(
                                    '个人云盘',
                                    style: TextStyle(
                                      fontSize: 13.5,
                                      fontWeight: FontWeight.w600,
                                      color: AppColors.text,
                                    ),
                                  ),
                                  const SizedBox(height: 2),
                                  Text(
                                    listing == null
                                        ? '文件与文件夹'
                                        : '已用 ${formatFileSize(listing.usedBytes)} · ${listing.totalItems} 个项目'
                                              '${listing.trashCount > 0 ? ' · 回收站 ${listing.trashCount}' : ''}',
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
                              size: 18,
                              color: AppColors.textQuaternary,
                            ),
                          ],
                        ),
                      ),
                    ),
                    if (items.isNotEmpty) ...[
                      const Divider(height: 1, indent: 12),
                      for (var i = 0; i < items.length; i++) ...[
                        if (i > 0) const Divider(height: 1, indent: 48),
                        InkWell(
                          onTap: _openDrive,
                          child: Padding(
                            padding: const EdgeInsets.fromLTRB(12, 8, 10, 8),
                            child: Row(
                              children: [
                                Icon(
                                  items[i].isFolder
                                      ? Icons.folder_rounded
                                      : Icons.insert_drive_file_outlined,
                                  size: 19,
                                  color: items[i].isFolder
                                      ? const Color(0xFFD97706)
                                      : AppColors.accent,
                                ),
                                const SizedBox(width: 9),
                                Expanded(
                                  child: Text(
                                    items[i].name,
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: const TextStyle(
                                      fontSize: 13,
                                      color: AppColors.text2,
                                    ),
                                  ),
                                ),
                                Text(
                                  items[i].isFolder
                                      ? '文件夹'
                                      : formatFileSize(items[i].size),
                                  style: const TextStyle(
                                    fontSize: 11,
                                    color: AppColors.textQuaternary,
                                  ),
                                ),
                              ],
                            ),
                          ),
                        ),
                      ],
                    ] else ...[
                      const Divider(height: 1, indent: 12),
                      _InfoRow(
                        icon: Icons.folder_open_rounded,
                        text: '云盘还是空的，去上传第一个文件吧',
                        action: TextButton(
                          onPressed: _openDrive,
                          child: const Text('去上传'),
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
