import 'package:flutter/material.dart';

import '../../app.dart';
import '../../core/call_utils.dart';
import 'call_controller.dart';

/// 全局来电弹层（由 app.dart 插入 Navigator Overlay；独立于当前页面路由）。
/// 依赖 AppScope，所以来电被对方取消/超时时会自动消失（由 app.dart 移除 OverlayEntry）。
class IncomingCallOverlay extends StatelessWidget {
  const IncomingCallOverlay({super.key});

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context);
    final CallController call = state.call;
    final incoming = call.incoming;
    if (incoming == null) return const SizedBox.shrink();
    final caller = incoming.creatorName.trim().isEmpty ? '对方' : incoming.creatorName.trim();
    final modeLabel = callModeLabel(incoming.mode);
    return Material(
      color: const Color(0x94080D18),
      child: SafeArea(
        child: Center(
          child: Container(
            margin: const EdgeInsets.symmetric(horizontal: 28),
            padding: const EdgeInsets.fromLTRB(24, 28, 24, 22),
            decoration: BoxDecoration(
              gradient: const LinearGradient(
                begin: Alignment.topCenter,
                end: Alignment.bottomCenter,
                colors: [Color(0xFF18233A), Color(0xFF0F1729)],
              ),
              borderRadius: BorderRadius.circular(24),
              border: Border.all(color: const Color(0x1AFFFFFF)),
              boxShadow: const [
                BoxShadow(color: Color(0x73000000), blurRadius: 40, offset: Offset(0, 18)),
              ],
            ),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                CircleAvatar(
                  radius: 40,
                  backgroundColor: const Color(0xFF243856),
                  child: Text(
                    nameInitial(caller),
                    style: const TextStyle(
                      color: Color(0xFFEEF3FB),
                      fontSize: 30,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
                const SizedBox(height: 16),
                Text(
                  caller,
                  textAlign: TextAlign.center,
                  style: const TextStyle(
                    color: Color(0xFFEEF3FB),
                    fontSize: 20,
                    fontWeight: FontWeight.w600,
                  ),
                ),
                const SizedBox(height: 6),
                Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Icon(
                      incoming.isVideo ? Icons.videocam_rounded : Icons.call_rounded,
                      size: 15,
                      color: const Color(0xFF9FB0C9),
                    ),
                    const SizedBox(width: 6),
                    Text(
                      '邀请你进行$modeLabel',
                      style: const TextStyle(color: Color(0xFF9FB0C9), fontSize: 13),
                    ),
                  ],
                ),
                const SizedBox(height: 26),
                Row(
                  mainAxisAlignment: MainAxisAlignment.spaceEvenly,
                  children: [
                    _IncomingActionButton(
                      icon: Icons.call_end_rounded,
                      label: '拒绝',
                      color: const Color(0xFFDC2626),
                      onTap: call.rejectCall,
                    ),
                    _IncomingActionButton(
                      icon: incoming.isVideo ? Icons.videocam_rounded : Icons.call_rounded,
                      label: '接听',
                      color: const Color(0xFF16A34A),
                      onTap: call.acceptCall,
                    ),
                  ],
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _IncomingActionButton extends StatelessWidget {
  final IconData icon;
  final String label;
  final Color color;
  final VoidCallback onTap;

  const _IncomingActionButton({
    required this.icon,
    required this.label,
    required this.color,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: onTap,
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Container(
            width: 58,
            height: 58,
            decoration: BoxDecoration(color: color, shape: BoxShape.circle),
            child: Icon(icon, color: Colors.white, size: 24),
          ),
          const SizedBox(height: 8),
          Text(label, style: const TextStyle(color: Color(0xFFC8D4E6), fontSize: 12)),
        ],
      ),
    );
  }
}
