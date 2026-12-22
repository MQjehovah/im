import 'package:flutter/material.dart';

import '../../app.dart';
import '../../core/call_utils.dart';
import '../../core/models.dart';
import 'call_controller.dart';
import 'call_session.dart';

/// 全屏通话/会议页（由 app.dart 在通话激活时自动压栈、结束时自动弹出）。
///
/// - 1 对 1：远端大窗 + 本地小窗；
/// - 会议：宫格（手机两列）+ 主持人成员面板（全员静音 / 静音成员 / 移出）；
/// - 屏幕共享：共享画面为主舞台 + 底部成员胶片条（手机端只观看，不发起共享）。
class _ReconnectBanner extends StatelessWidget {
  const _ReconnectBanner();

  @override
  Widget build(BuildContext context) {
    return Container(
      margin: const EdgeInsets.fromLTRB(12, 0, 12, 6),
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
      decoration: BoxDecoration(
        color: const Color(0x33F59E0B),
        borderRadius: BorderRadius.circular(8),
        border: Border.all(color: const Color(0x66F59E0B)),
      ),
      child: const Row(
        children: [
          SizedBox(width: 13, height: 13, child: CircularProgressIndicator(strokeWidth: 2, color: Color(0xFFFBBF24))),
          SizedBox(width: 8),
          Text('网络波动，正在重连…', style: TextStyle(color: Color(0xFFFDE68A), fontSize: 12)),
        ],
      ),
    );
  }
}

class CallPage extends StatelessWidget {
  const CallPage({super.key});

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context);
    final call = state.call;
    final callInfo = call.call;
    if (callInfo == null) {
      return const Scaffold(
        backgroundColor: Color(0xFF0B1220),
        body: SizedBox.shrink(),
      );
    }
    return PopScope(
      canPop: false,
      onPopInvokedWithResult: (didPop, result) {
        if (didPop) return;
        // 返回键等同挂断/离开，避免把通话留在后台
        call.hangUp();
      },
      child: Scaffold(
        backgroundColor: const Color(0xFF0B1220),
        body: SafeArea(
          child: Column(
            children: [
              _buildTopBar(context, call, callInfo),
              if (call.reconnecting) const _ReconnectBanner(),
              if ((call.error ?? '').isNotEmpty) _buildAlert(call.error!),
              Expanded(child: _buildStage(context, call, callInfo)),
              _buildControls(context, call, callInfo),
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildTopBar(BuildContext context, CallController call, CallInfo info) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 8, 8, 6),
      child: Row(
        children: [
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  call.titleText,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(
                    color: Color(0xFFF3F7FD),
                    fontSize: 17,
                    fontWeight: FontWeight.w700,
                  ),
                ),
                const SizedBox(height: 2),
                Text(
                  call.subtitle,
                  style: const TextStyle(color: Color(0xFF93A4BE), fontSize: 12),
                ),
              ],
            ),
          ),
          if (call.showQuality)
            Tooltip(
              message: call.qualityHint,
              child: Container(
                margin: const EdgeInsets.only(right: 4),
                padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                decoration: BoxDecoration(
                  color: call.quality == 'poor'
                      ? const Color(0x33F59E0B)
                      : const Color(0x2622C55E),
                  borderRadius: BorderRadius.circular(12),
                ),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Icon(Icons.signal_cellular_alt_rounded,
                        size: 13,
                        color: call.quality == 'poor'
                            ? const Color(0xFFFBBF24)
                            : const Color(0xFF86EFAC)),
                    const SizedBox(width: 4),
                    Text(call.qualityText,
                        style: TextStyle(
                          fontSize: 11,
                          fontWeight: FontWeight.w600,
                          color: call.quality == 'poor'
                              ? const Color(0xFFFBBF24)
                              : const Color(0xFF86EFAC),
                        )),
                  ],
                ),
              ),
            ),
          if (info.isMeeting)
            IconButton(
              tooltip: '复制会议链接',
              onPressed: call.copyMeetingLink,
              icon: const Icon(Icons.link_rounded, color: Color(0xFFDBE6F6)),
            ),
        ],
      ),
    );
  }

  Widget _buildAlert(String message) {
    return Container(
      margin: const EdgeInsets.fromLTRB(12, 0, 12, 6),
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
      decoration: BoxDecoration(
        color: const Color(0x24F87171),
        borderRadius: BorderRadius.circular(8),
        border: Border.all(color: const Color(0x59F87171)),
      ),
      child: Row(
        children: [
          const Icon(Icons.warning_amber_rounded, size: 16, color: Color(0xFFFECACA)),
          const SizedBox(width: 6),
          Expanded(
            child: Text(message, style: const TextStyle(color: Color(0xFFFECACA), fontSize: 12)),
          ),
        ],
      ),
    );
  }

  Widget _buildStage(BuildContext context, CallController call, CallInfo info) {
    final share = call.shareParticipant;
    if (share != null && share.screenTrack != null) {
      return Padding(
        padding: const EdgeInsets.fromLTRB(10, 0, 10, 0),
        child: Column(
          children: [
            Expanded(
              child: ClipRRect(
                borderRadius: BorderRadius.circular(12),
                child: Container(
                  color: const Color(0xFF05080F),
                  width: double.infinity,
                  child: call.buildVideo(share.screenTrack!, fit: BoxFit.contain),
                ),
              ),
            ),
            const SizedBox(height: 8),
            SizedBox(
              height: 96,
              child: ListView.separated(
                scrollDirection: Axis.horizontal,
                itemCount: call.participants.length,
                separatorBuilder: (_, _) => const SizedBox(width: 8),
                itemBuilder: (context, index) => SizedBox(
                  width: 140,
                  height: 96,
                  child: _buildTile(context, call, call.participants[index], compact: true),
                ),
              ),
            ),
          ],
        ),
      );
    }

    if (info.isDirect) {
      final local = call.localParticipant;
      final remote = call.remoteParticipant;
      return Padding(
        padding: const EdgeInsets.fromLTRB(10, 0, 10, 0),
        child: Stack(
          children: [
            Positioned.fill(
              child: remote != null
                  ? _buildTile(context, call, remote)
                  : _buildWaiting(call, call.peerLabel),
            ),
            if (local != null)
              Positioned(
                right: 12,
                bottom: 12,
                width: 112,
                height: 150,
                child: _buildTile(context, call, local, compact: true),
              ),
          ],
        ),
      );
    }

    // 会议：连接中显示转圈；连接后两列宫格（100 人也只是头像瓦片，可滚动）
    if (call.participants.where((item) => !item.isLocal).isEmpty && call.phase != 'connected') {
      return _buildWaiting(call, '正在连接…');
    }
    final participants = call.participants;
    final columns = MediaQuery.of(context).size.width >= 600 ? 3 : 2;
    return Padding(
      padding: const EdgeInsets.fromLTRB(10, 0, 10, 0),
      child: GridView.builder(
        padding: EdgeInsets.zero,
        gridDelegate: SliverGridDelegateWithFixedCrossAxisCount(
          crossAxisCount: columns,
          mainAxisSpacing: 8,
          crossAxisSpacing: 8,
          childAspectRatio: 0.86,
        ),
        itemCount: participants.length,
        itemBuilder: (context, index) =>
            _buildTile(context, call, participants[index], compact: true),
      ),
    );
  }

  Widget _buildWaiting(CallController call, String label) {
    final waiting = call.phase == 'outgoing'
        ? '等待对方接听…'
        : call.phase == 'connecting'
            ? '正在连接…'
            : label == '正在连接…'
                ? '正在连接…'
                : '对方已加入';
    return Center(
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (call.phase == 'connecting' || label == '正在连接…')
            const Padding(
              padding: EdgeInsets.only(bottom: 16),
              child: SizedBox(
                width: 28,
                height: 28,
                child: CircularProgressIndicator(strokeWidth: 3, color: Color(0xFF60A5FA)),
              ),
            ),
          CircleAvatar(
            radius: 44,
            backgroundColor: const Color(0xFF243856),
            child: Text(
              nameInitial(label),
              style: const TextStyle(
                color: Color(0xFFEEF3FB),
                fontSize: 34,
                fontWeight: FontWeight.w600,
              ),
            ),
          ),
          const SizedBox(height: 14),
          Text(
            label,
            textAlign: TextAlign.center,
            style: const TextStyle(
              color: Color(0xFFF1F6FD),
              fontSize: 20,
              fontWeight: FontWeight.w600,
            ),
          ),
          const SizedBox(height: 6),
          Text(waiting, style: const TextStyle(color: Color(0xFF93A4BE), fontSize: 13)),
        ],
      ),
    );
  }

  Widget _buildTile(BuildContext context, CallController call, CallParticipantView participant,
      {bool compact = false}) {
    final hasCamera = participant.cameraOn && participant.cameraTrack != null;
    final speaking = participant.isSpeaking && !participant.isLocal;
    return Container(
      clipBehavior: Clip.antiAlias,
      decoration: BoxDecoration(
        color: const Color(0xFF151D2E),
        borderRadius: BorderRadius.circular(12),
        border: Border.all(
          color: speaking ? const Color(0xFF34D399) : Colors.transparent,
          width: 2,
        ),
      ),
      child: Stack(
        fit: StackFit.expand,
        children: [
          if (hasCamera)
            call.buildVideo(participant.cameraTrack!, mirror: participant.isLocal, fit: BoxFit.cover)
          else
            Center(
              child: CircleAvatar(
                radius: compact ? 22 : 34,
                backgroundColor: const Color(0xFF243856),
                child: Text(
                  nameInitial(participant.name),
                  style: TextStyle(
                    color: const Color(0xFFE5EDF9),
                    fontSize: compact ? 16 : 24,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
            ),
          Positioned(
            left: 6,
            right: 6,
            bottom: 6,
            child: Row(
              children: [
                Flexible(
                  child: Container(
                    padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 3),
                    decoration: BoxDecoration(
                      color: const Color(0xB3080D18),
                      borderRadius: BorderRadius.circular(6),
                    ),
                    child: Text(
                      '${participant.name}${participant.isLocal ? '（我）' : ''}',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(color: Color(0xFFEEF3FB), fontSize: 11),
                    ),
                  ),
                ),
                if (participant.role == 'host') ...[
                  const SizedBox(width: 4),
                  Container(
                    padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 1),
                    decoration: BoxDecoration(
                      color: const Color(0x33FACC15),
                      borderRadius: BorderRadius.circular(4),
                    ),
                    child: const Text(
                      '主持人',
                      style: TextStyle(color: Color(0xFFFACC15), fontSize: 9),
                    ),
                  ),
                ],
                if (!participant.micOn) ...[
                  const SizedBox(width: 4),
                  const Icon(Icons.mic_off_rounded, size: 13, color: Color(0xFFFCA5A5)),
                ],
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildControls(BuildContext context, CallController call, CallInfo info) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(10, 8, 10, 10),
      child: Row(
        mainAxisAlignment: MainAxisAlignment.spaceEvenly,
        children: [
          _roundButton(
            icon: call.micOn ? Icons.mic_rounded : Icons.mic_off_rounded,
            label: call.micOn ? '麦克风' : '已静音',
            off: !call.micOn,
            onTap: call.toggleMic,
          ),
          _roundButton(
            icon: call.cameraOn ? Icons.videocam_rounded : Icons.videocam_off_rounded,
            label: call.cameraOn ? '摄像头' : '已关闭',
            off: !call.cameraOn,
            onTap: call.toggleCamera,
          ),
          if (info.isMeeting)
            _roundButton(
              icon: Icons.people_alt_rounded,
              label: '${call.participantCount} 人',
              onTap: () => _showMembersSheet(context),
            ),
          _hangupButton(call, info),
        ],
      ),
    );
  }

  Widget _roundButton({
    required IconData icon,
    required String label,
    required VoidCallback onTap,
    bool off = false,
  }) {
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: onTap,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Container(
            width: 54,
            height: 46,
            decoration: BoxDecoration(
              color: off ? const Color(0x2EF87171) : const Color(0x14FFFFFF),
              borderRadius: BorderRadius.circular(12),
            ),
            child: Icon(icon, color: off ? const Color(0xFFFCA5A5) : const Color(0xFFDBE6F6)),
          ),
          const SizedBox(height: 4),
          Text(label, style: const TextStyle(color: Color(0xFFCBD8EA), fontSize: 11)),
        ],
      ),
    );
  }

  Widget _hangupButton(CallController call, CallInfo info) {
    final outgoing = call.phase == 'outgoing';
    final label = outgoing
        ? '取消'
        : info.isMeeting
            ? (call.isHost ? '结束会议' : '离开会议')
            : '挂断';
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: outgoing ? call.cancelCall : call.hangUp,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Container(
            height: 46,
            padding: const EdgeInsets.symmetric(horizontal: 18),
            decoration: BoxDecoration(
              color: const Color(0xFFDC2626),
              borderRadius: BorderRadius.circular(23),
            ),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                const Icon(Icons.call_end_rounded, color: Colors.white, size: 20),
                const SizedBox(width: 6),
                Text(
                  label,
                  style: const TextStyle(color: Colors.white, fontSize: 13, fontWeight: FontWeight.w600),
                ),
              ],
            ),
          ),
          const SizedBox(height: 4),
          const Text(' ', style: TextStyle(fontSize: 11)),
        ],
      ),
    );
  }

  void _showMembersSheet(BuildContext context) {
    showModalBottomSheet<void>(
      context: context,
      backgroundColor: const Color(0xFF101827),
      isScrollControlled: true,
      showDragHandle: true,
      builder: (sheetContext) {
        final state = AppScope.of(sheetContext);
        final call = state.call;
        if (call.call == null) return const SizedBox.shrink();
        final participants = call.participants;
        return SafeArea(
          child: SizedBox(
            height: MediaQuery.of(sheetContext).size.height * 0.62,
            child: Column(
              children: [
                Padding(
                  padding: const EdgeInsets.fromLTRB(16, 0, 8, 6),
                  child: Row(
                    children: [
                      Expanded(
                        child: Text(
                          '参会成员（${participants.length}）',
                          style: const TextStyle(
                            color: Color(0xFFF1F6FD),
                            fontSize: 15,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                      ),
                      if (call.isHost && call.isMeeting)
                        TextButton(
                          onPressed: call.muteAll,
                          child: const Text('全员静音', style: TextStyle(color: Color(0xFF93C5FD))),
                        ),
                    ],
                  ),
                ),
                const Divider(height: 1, color: Color(0x14FFFFFF)),
                Expanded(
                  child: ListView.builder(
                    padding: const EdgeInsets.symmetric(vertical: 4),
                    itemCount: participants.length,
                    itemBuilder: (context, index) {
                      final participant = participants[index];
                      final canManage = call.isHost && call.isMeeting && !participant.isLocal;
                      return ListTile(
                        dense: true,
                        leading: CircleAvatar(
                          radius: 16,
                          backgroundColor: const Color(0xFF243856),
                          child: Text(
                            nameInitial(participant.name),
                            style: const TextStyle(color: Color(0xFFE5EDF9), fontSize: 13),
                          ),
                        ),
                        title: Text(
                          '${participant.name}${participant.isLocal ? '（我）' : ''}',
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: const TextStyle(color: Color(0xFFEEF3FB), fontSize: 13),
                        ),
                        subtitle: Text(
                          '${participant.role == 'host' ? '主持人' : '成员'} · ${participant.micOn ? '已开麦' : '静音'}',
                          style: const TextStyle(color: Color(0xFF8A9BB4), fontSize: 11),
                        ),
                        trailing: canManage
                            ? Row(
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  TextButton(
                                    onPressed: () => call.muteParticipant(participant.identity),
                                    child: const Text('静音', style: TextStyle(fontSize: 12)),
                                  ),
                                  TextButton(
                                    onPressed: () => call.removeParticipant(participant.identity),
                                    child: const Text(
                                      '移出',
                                      style: TextStyle(fontSize: 12, color: Color(0xFFFCA5A5)),
                                    ),
                                  ),
                                ],
                              )
                            : null,
                      );
                    },
                  ),
                ),
              ],
            ),
          ),
        );
      },
    );
  }
}
