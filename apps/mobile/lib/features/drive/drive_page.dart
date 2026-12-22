import 'dart:async';
import 'dart:typed_data';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/material.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../app.dart';
import '../../core/models.dart';
import '../../state/app_state.dart';
import '../../theme/app_theme.dart';
import '../../widgets/app_empty.dart';

const int _kDriveMaxFileBytes = 200 * 1024 * 1024;

String _formatDriveTime(DateTime? time) {
  if (time == null) return '';
  return '${time.year}-${time.month.toString().padLeft(2, '0')}-${time.day.toString().padLeft(2, '0')} '
      '${time.hour.toString().padLeft(2, '0')}:${time.minute.toString().padLeft(2, '0')}';
}

/// 工作台「云盘」：个人云盘（IM 后端插件）文件浏览、上传、下载、重命名与回收站。
class DrivePage extends StatefulWidget {
  const DrivePage({super.key});

  @override
  State<DrivePage> createState() => _DrivePageState();
}

class _DrivePageState extends State<DrivePage> {
  AppState? _app;
  bool _loadedOnce = false;
  String? _folderId;
  DriveListing? _listing;
  bool _loading = false;
  String? _error;
  bool _uploading = false;
  String _uploadingName = '';
  String? _busyItemId;
  int _requestSeq = 0;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _app = AppScope.of(context);
    if (!_loadedOnce) {
      _loadedOnce = true;
      WidgetsBinding.instance.addPostFrameCallback(
        (_) => _load(parentId: null),
      );
    }
  }

  Future<void> _load({String? parentId, bool keepFolder = false}) async {
    final app = _app;
    if (app == null) return;
    final target = keepFolder ? _folderId : parentId;
    final seq = ++_requestSeq;
    setState(() {
      _loading = true;
      _error = null;
      if (!keepFolder) _folderId = parentId;
    });
    try {
      final listing = await app.api.listDriveItems(parentId: target);
      if (!mounted || seq != _requestSeq) return;
      setState(() {
        _listing = listing;
        _folderId = target;
        _loading = false;
      });
    } catch (e) {
      if (!mounted || seq != _requestSeq) return;
      setState(() {
        _error = AppState.messageOf(e);
        _loading = false;
      });
    }
  }

  void _toast(String message) {
    if (!mounted) return;
    ScaffoldMessenger.of(
      context,
    ).showSnackBar(SnackBar(content: Text(message)));
  }

  Future<void> _createFolder() async {
    final app = _app;
    if (app == null) return;
    final controller = TextEditingController();
    final name = await showDialog<String>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: const Text('新建文件夹'),
        content: TextField(
          controller: controller,
          autofocus: true,
          maxLength: 120,
          decoration: const InputDecoration(
            hintText: '文件夹名称',
            counterText: '',
            prefixIcon: Icon(Icons.folder_outlined, size: 18),
          ),
          onSubmitted: (value) => Navigator.of(dialogContext).pop(value.trim()),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () =>
                Navigator.of(dialogContext).pop(controller.text.trim()),
            child: const Text('创建'),
          ),
        ],
      ),
    );
    controller.dispose();
    if (name == null || name.isEmpty || !mounted) return;
    try {
      await app.api.createDriveFolder(name, parentId: _folderId);
      await _load(keepFolder: true);
    } catch (e) {
      _toast(AppState.messageOf(e));
    }
  }

  Future<void> _rename(DriveItem item) async {
    final app = _app;
    if (app == null) return;
    final controller = TextEditingController(text: item.name);
    final name = await showDialog<String>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: const Text('重命名'),
        content: TextField(
          controller: controller,
          autofocus: true,
          maxLength: 120,
          decoration: const InputDecoration(
            hintText: '新名称',
            counterText: '',
            prefixIcon: Icon(Icons.drive_file_rename_outline_rounded, size: 18),
          ),
          onSubmitted: (value) => Navigator.of(dialogContext).pop(value.trim()),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () =>
                Navigator.of(dialogContext).pop(controller.text.trim()),
            child: const Text('保存'),
          ),
        ],
      ),
    );
    controller.dispose();
    if (name == null || name.isEmpty || name == item.name || !mounted) return;
    setState(() => _busyItemId = item.id);
    try {
      await app.api.renameDriveItem(item.id, name);
      await _load(keepFolder: true);
    } catch (e) {
      _toast(AppState.messageOf(e));
    } finally {
      if (mounted) setState(() => _busyItemId = null);
    }
  }

  Future<void> _delete(DriveItem item) async {
    final app = _app;
    if (app == null) return;
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('删除'),
        content: Text(
          item.isFolder
              ? '删除文件夹「${item.name}」及其中的所有文件？删除后可在回收站恢复。'
              : '删除文件「${item.name}」？删除后可在回收站恢复。',
        ),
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
    setState(() => _busyItemId = item.id);
    try {
      await app.api.deleteDriveItem(item.id);
      await _load(keepFolder: true);
    } catch (e) {
      _toast(AppState.messageOf(e));
    } finally {
      if (mounted) setState(() => _busyItemId = null);
    }
  }

  Future<void> _upload() async {
    final app = _app;
    if (app == null || _uploading) return;
    FilePickerResult? result;
    try {
      result = await FilePicker.platform.pickFiles(
        allowMultiple: true,
        withData: true,
      );
    } catch (e) {
      _toast('选择文件失败：$e');
      return;
    }
    if (result == null || result.files.isEmpty || !mounted) return;
    var uploadedAny = false;
    for (final file in result.files) {
      final bytes = file.bytes;
      if (bytes == null) {
        _toast('无法读取文件：${file.name}');
        continue;
      }
      if (bytes.length > _kDriveMaxFileBytes) {
        _toast('${file.name} 超过 200MB 大小限制');
        continue;
      }
      setState(() {
        _uploading = true;
        _uploadingName = file.name;
      });
      try {
        await app.api.uploadDriveFile(
          bytes: bytes,
          fileName: file.name,
          parentId: _folderId,
        );
        uploadedAny = true;
      } catch (e) {
        _toast('${file.name} 上传失败：${AppState.messageOf(e)}');
      } finally {
        if (mounted) {
          setState(() {
            _uploading = false;
            _uploadingName = '';
          });
        }
      }
    }
    if (uploadedAny) await _load(keepFolder: true);
  }

  Future<void> _download(DriveItem item) async {
    final app = _app;
    if (app == null || item.isFolder) return;
    if (kIsWeb) {
      try {
        final ok = await launchUrl(
          Uri.parse(app.api.driveDownloadUrl(item.id)),
          mode: LaunchMode.externalApplication,
        );
        if (!ok) _toast('无法开始下载');
      } catch (_) {
        _toast('无法开始下载');
      }
      return;
    }
    setState(() => _busyItemId = item.id);
    try {
      final bytes = await app.api.downloadDriveItem(item.id);
      await FilePicker.platform.saveFile(
        dialogTitle: '保存文件',
        fileName: item.name,
        bytes: Uint8List.fromList(bytes),
      );
    } catch (e) {
      _toast('下载失败：${AppState.messageOf(e)}');
    } finally {
      if (mounted) setState(() => _busyItemId = null);
    }
  }

  Future<void> _openTrash() async {
    await Navigator.of(context).push<void>(
      MaterialPageRoute<void>(builder: (_) => const DriveTrashPage()),
    );
    if (mounted) await _load(keepFolder: true);
  }

  @override
  Widget build(BuildContext context) {
    final listing = _listing;
    final trashCount = listing?.trashCount ?? 0;
    return Scaffold(
      appBar: AppBar(
        title: const Text('云盘'),
        actions: [
          IconButton(
            tooltip: '新建文件夹',
            onPressed: _createFolder,
            icon: const Icon(Icons.create_new_folder_outlined, size: 21),
          ),
          IconButton(
            tooltip: '上传文件（≤200MB）',
            onPressed: _uploading ? null : _upload,
            icon: const Icon(Icons.upload_file_outlined, size: 21),
          ),
          IconButton(
            tooltip: '回收站',
            onPressed: _openTrash,
            icon: Badge(
              isLabelVisible: trashCount > 0,
              label: Text(trashCount > 99 ? '99+' : '$trashCount'),
              child: const Icon(Icons.delete_outline_rounded, size: 21),
            ),
          ),
          const SizedBox(width: 4),
        ],
      ),
      body: Column(
        children: [
          Container(
            color: AppColors.surface,
            padding: const EdgeInsets.fromLTRB(14, 8, 14, 8),
            child: Column(
              children: [
                Row(
                  children: [
                    const Icon(
                      Icons.cloud_outlined,
                      size: 16,
                      color: AppColors.accent,
                    ),
                    const SizedBox(width: 6),
                    Text(
                      listing == null
                          ? '个人云盘'
                          : '已用 ${formatFileSize(listing.usedBytes)} · ${listing.totalItems} 个项目',
                      style: const TextStyle(
                        fontSize: 12,
                        color: AppColors.textSecondary,
                      ),
                    ),
                    const Spacer(),
                    if (_loading)
                      const SizedBox(
                        width: 14,
                        height: 14,
                        child: CircularProgressIndicator(strokeWidth: 2),
                      ),
                  ],
                ),
                const SizedBox(height: 6),
                SizedBox(
                  height: 28,
                  child: ListView(
                    scrollDirection: Axis.horizontal,
                    children: [
                      _Crumb(
                        label: '全部文件',
                        current: _folderId == null,
                        onTap: () => _load(parentId: null),
                      ),
                      for (final crumb
                          in listing?.breadcrumbs ??
                              const <DriveBreadcrumb>[]) ...[
                        const Padding(
                          padding: EdgeInsets.symmetric(horizontal: 2),
                          child: Icon(
                            Icons.chevron_right_rounded,
                            size: 16,
                            color: AppColors.textQuaternary,
                          ),
                        ),
                        _Crumb(
                          label: crumb.name,
                          current: crumb.id == _folderId,
                          onTap: () => _load(parentId: crumb.id),
                        ),
                      ],
                    ],
                  ),
                ),
              ],
            ),
          ),
          if (_uploading)
            Container(
              width: double.infinity,
              color: AppColors.accentSoft,
              padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 7),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      const SizedBox(
                        width: 13,
                        height: 13,
                        child: CircularProgressIndicator(strokeWidth: 2),
                      ),
                      const SizedBox(width: 8),
                      Expanded(
                        child: Text(
                          '正在上传 $_uploadingName…',
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: const TextStyle(
                            fontSize: 12,
                            color: AppColors.accent,
                          ),
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 6),
                  const LinearProgressIndicator(minHeight: 3),
                ],
              ),
            ),
          if (_error != null && listing != null)
            AppErrorBanner(
              message: _error!,
              onRetry: () => _load(keepFolder: true),
            ),
          Expanded(
            child: RefreshIndicator(
              onRefresh: () => _load(keepFolder: true),
              child: _buildBody(listing),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildBody(DriveListing? listing) {
    if (_loading && listing == null) {
      return const Center(child: CircularProgressIndicator(strokeWidth: 2.5));
    }
    if (_error != null && listing == null) {
      return ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        children: [
          AppEmpty(
            icon: Icons.cloud_off_rounded,
            title: '云盘加载失败',
            subtitle: _error,
            action: OutlinedButton(
              onPressed: () => _load(parentId: _folderId),
              child: const Text('重试'),
            ),
          ),
        ],
      );
    }
    final items = listing?.items ?? const <DriveItem>[];
    if (items.isEmpty) {
      return ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        children: [
          const SizedBox(height: 40),
          AppEmpty(
            icon: Icons.folder_open_rounded,
            title: _folderId == null ? '云盘还是空的' : '文件夹是空的',
            subtitle: '上传文件或新建文件夹，随时随地在手机和电脑间访问',
            action: Wrap(
              spacing: 10,
              alignment: WrapAlignment.center,
              children: [
                OutlinedButton.icon(
                  onPressed: _createFolder,
                  icon: const Icon(Icons.create_new_folder_outlined, size: 17),
                  label: const Text('新建文件夹'),
                ),
                FilledButton.icon(
                  onPressed: _uploading ? null : _upload,
                  icon: const Icon(Icons.upload_file_outlined, size: 17),
                  label: const Text('上传文件'),
                ),
              ],
            ),
          ),
        ],
      );
    }
    return ListView.separated(
      physics: const AlwaysScrollableScrollPhysics(),
      padding: const EdgeInsets.only(bottom: 24),
      itemCount: items.length,
      separatorBuilder: (_, _) => const Divider(height: 1, indent: 68),
      itemBuilder: (context, index) {
        final item = items[index];
        final busy = _busyItemId == item.id;
        return _DriveItemTile(
          item: item,
          busy: busy,
          onTap: () {
            if (item.isFolder) {
              _load(parentId: item.id);
            } else {
              unawaited(_download(item));
            }
          },
          onDownload: item.isFolder ? null : () => _download(item),
          onRename: () => _rename(item),
          onDelete: () => _delete(item),
        );
      },
    );
  }
}

class _Crumb extends StatelessWidget {
  final String label;
  final bool current;
  final VoidCallback onTap;

  const _Crumb({
    required this.label,
    required this.current,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    return InkWell(
      borderRadius: BorderRadius.circular(8),
      onTap: current ? null : onTap,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 4),
        child: Text(
          label,
          style: TextStyle(
            fontSize: 12.5,
            fontWeight: current ? FontWeight.w700 : FontWeight.w500,
            color: current ? AppColors.text : AppColors.accent,
          ),
        ),
      ),
    );
  }
}

class _DriveItemTile extends StatelessWidget {
  final DriveItem item;
  final bool busy;
  final VoidCallback onTap;
  final VoidCallback? onDownload;
  final VoidCallback onRename;
  final VoidCallback onDelete;

  const _DriveItemTile({
    required this.item,
    required this.busy,
    required this.onTap,
    this.onDownload,
    required this.onRename,
    required this.onDelete,
  });

  IconData get _icon {
    if (item.isFolder) return Icons.folder_rounded;
    final name = item.name.toLowerCase();
    if (name.endsWith('.pdf')) return Icons.picture_as_pdf_rounded;
    if (name.endsWith('.png') ||
        name.endsWith('.jpg') ||
        name.endsWith('.jpeg') ||
        name.endsWith('.gif') ||
        name.endsWith('.webp')) {
      return Icons.image_outlined;
    }
    if (name.endsWith('.doc') || name.endsWith('.docx')) {
      return Icons.description_outlined;
    }
    if (name.endsWith('.xls') ||
        name.endsWith('.xlsx') ||
        name.endsWith('.csv')) {
      return Icons.table_chart_outlined;
    }
    if (name.endsWith('.ppt') || name.endsWith('.pptx')) {
      return Icons.slideshow_outlined;
    }
    if (name.endsWith('.zip') ||
        name.endsWith('.rar') ||
        name.endsWith('.7z')) {
      return Icons.folder_zip_outlined;
    }
    if (name.endsWith('.mp4') || name.endsWith('.mov')) {
      return Icons.video_file_outlined;
    }
    return Icons.insert_drive_file_outlined;
  }

  Color get _iconColor {
    if (item.isFolder) return const Color(0xFFD97706);
    final name = item.name.toLowerCase();
    if (name.endsWith('.pdf')) return const Color(0xFFDC2626);
    if (name.endsWith('.png') ||
        name.endsWith('.jpg') ||
        name.endsWith('.jpeg') ||
        name.endsWith('.gif') ||
        name.endsWith('.webp')) {
      return const Color(0xFF0D9488);
    }
    return AppColors.accent;
  }

  @override
  Widget build(BuildContext context) {
    final subtitle = item.isFolder
        ? '文件夹'
        : '${formatFileSize(item.size)} · ${_formatDriveTime(item.updatedAt ?? item.createdAt)}';
    return Material(
      color: AppColors.surface,
      child: InkWell(
        onTap: busy ? null : onTap,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(14, 10, 6, 10),
          child: Row(
            children: [
              Container(
                width: 42,
                height: 42,
                decoration: BoxDecoration(
                  color: _iconColor.withValues(alpha: 0.1),
                  borderRadius: BorderRadius.circular(11),
                ),
                child: busy
                    ? const Padding(
                        padding: EdgeInsets.all(12),
                        child: CircularProgressIndicator(strokeWidth: 2),
                      )
                    : Icon(_icon, size: 22, color: _iconColor),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      item.name,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        fontSize: 14.5,
                        fontWeight: FontWeight.w500,
                        color: AppColors.text,
                      ),
                    ),
                    const SizedBox(height: 3),
                    Text(
                      subtitle,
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
              PopupMenuButton<String>(
                enabled: !busy,
                tooltip: '更多操作',
                icon: const Icon(
                  Icons.more_vert_rounded,
                  size: 19,
                  color: AppColors.textTertiary,
                ),
                onSelected: (action) {
                  switch (action) {
                    case 'download':
                      onDownload?.call();
                    case 'rename':
                      onRename();
                    case 'delete':
                      onDelete();
                  }
                },
                itemBuilder: (_) => [
                  if (onDownload != null)
                    const PopupMenuItem(
                      value: 'download',
                      child: Row(
                        children: [
                          Icon(Icons.download_rounded, size: 18),
                          SizedBox(width: 8),
                          Text('下载'),
                        ],
                      ),
                    ),
                  const PopupMenuItem(
                    value: 'rename',
                    child: Row(
                      children: [
                        Icon(Icons.drive_file_rename_outline_rounded, size: 18),
                        SizedBox(width: 8),
                        Text('重命名'),
                      ],
                    ),
                  ),
                  const PopupMenuItem(
                    value: 'delete',
                    child: Row(
                      children: [
                        Icon(
                          Icons.delete_outline_rounded,
                          size: 18,
                          color: AppColors.danger,
                        ),
                        SizedBox(width: 8),
                        Text('删除', style: TextStyle(color: AppColors.danger)),
                      ],
                    ),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// 云盘回收站：恢复或彻底删除。
class DriveTrashPage extends StatefulWidget {
  const DriveTrashPage({super.key});

  @override
  State<DriveTrashPage> createState() => _DriveTrashPageState();
}

class _DriveTrashPageState extends State<DriveTrashPage> {
  AppState? _app;
  bool _loadedOnce = false;
  bool _loading = false;
  String? _error;
  String? _busyId;
  List<DriveItem> _items = [];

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
      final items = await app.api.getDriveTrash();
      if (!mounted) return;
      setState(() {
        _items = items;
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

  void _toast(String message) {
    if (!mounted) return;
    ScaffoldMessenger.of(
      context,
    ).showSnackBar(SnackBar(content: Text(message)));
  }

  Future<void> _restore(DriveItem item) async {
    final app = _app;
    if (app == null || _busyId != null) return;
    setState(() => _busyId = item.id);
    try {
      await app.api.restoreDriveItem(item.id);
      await _load();
    } catch (e) {
      _toast(AppState.messageOf(e));
    } finally {
      if (mounted) setState(() => _busyId = null);
    }
  }

  Future<void> _purge(DriveItem item) async {
    final app = _app;
    if (app == null || _busyId != null) return;
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('彻底删除'),
        content: Text('彻底删除「${item.name}」后无法恢复，确定继续吗？'),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(false),
            child: const Text('取消'),
          ),
          FilledButton(
            style: FilledButton.styleFrom(backgroundColor: AppColors.danger),
            onPressed: () => Navigator.of(ctx).pop(true),
            child: const Text('彻底删除'),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;
    setState(() => _busyId = item.id);
    try {
      await app.api.purgeDriveItem(item.id);
      await _load();
    } catch (e) {
      _toast(AppState.messageOf(e));
    } finally {
      if (mounted) setState(() => _busyId = null);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(
        title: const Text('回收站'),
        actions: [
          IconButton(
            tooltip: '刷新',
            onPressed: _loading ? null : _load,
            icon: const Icon(Icons.refresh_rounded, size: 21),
          ),
          const SizedBox(width: 4),
        ],
      ),
      body: RefreshIndicator(onRefresh: _load, child: _buildBody()),
    );
  }

  Widget _buildBody() {
    if (_loading && _items.isEmpty) {
      return const Center(child: CircularProgressIndicator(strokeWidth: 2.5));
    }
    if (_error != null && _items.isEmpty) {
      return ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        children: [
          AppEmpty(
            icon: Icons.cloud_off_rounded,
            title: '回收站加载失败',
            subtitle: _error,
            action: OutlinedButton(onPressed: _load, child: const Text('重试')),
          ),
        ],
      );
    }
    if (_items.isEmpty) {
      return ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        children: const [
          SizedBox(height: 60),
          AppEmpty(
            icon: Icons.delete_sweep_outlined,
            title: '回收站是空的',
            subtitle: '删除的文件和文件夹会先进入回收站，可随时恢复',
          ),
        ],
      );
    }
    return ListView.separated(
      physics: const AlwaysScrollableScrollPhysics(),
      padding: const EdgeInsets.only(bottom: 24),
      itemCount: _items.length,
      separatorBuilder: (_, _) => const Divider(height: 1, indent: 68),
      itemBuilder: (context, index) {
        final item = _items[index];
        final busy = _busyId == item.id;
        return Padding(
          padding: const EdgeInsets.fromLTRB(14, 8, 8, 8),
          child: Row(
            children: [
              Container(
                width: 42,
                height: 42,
                decoration: BoxDecoration(
                  color: AppColors.surfaceSubtle,
                  borderRadius: BorderRadius.circular(11),
                ),
                child: Icon(
                  item.isFolder
                      ? Icons.folder_rounded
                      : Icons.insert_drive_file_outlined,
                  size: 22,
                  color: AppColors.textTertiary,
                ),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      item.name,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        fontSize: 14,
                        fontWeight: FontWeight.w500,
                        color: AppColors.text,
                      ),
                    ),
                    const SizedBox(height: 3),
                    Text(
                      item.isFolder
                          ? '文件夹 · 删除于 ${_formatDriveTime(item.deletedAt)}'
                          : '${formatFileSize(item.size)} · 删除于 ${_formatDriveTime(item.deletedAt)}',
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
              if (busy)
                const Padding(
                  padding: EdgeInsets.all(12),
                  child: SizedBox(
                    width: 18,
                    height: 18,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  ),
                )
              else ...[
                TextButton(
                  onPressed: () => _restore(item),
                  style: TextButton.styleFrom(
                    minimumSize: const Size(0, 34),
                    padding: const EdgeInsets.symmetric(horizontal: 8),
                  ),
                  child: const Text('恢复', style: TextStyle(fontSize: 12.5)),
                ),
                IconButton(
                  tooltip: '彻底删除',
                  onPressed: () => _purge(item),
                  icon: const Icon(
                    Icons.delete_forever_outlined,
                    size: 19,
                    color: AppColors.danger,
                  ),
                ),
              ],
            ],
          ),
        );
      },
    );
  }
}
