import 'package:flutter/material.dart';

import '../core/models.dart';
import '../theme/app_theme.dart';

/// 在线状态点：附带在线/忙碌/离开/勿扰/离线五态颜色。
class PresenceDot extends StatelessWidget {
  final PresenceEntry presence;
  final double size;
  final bool ring;

  const PresenceDot({super.key, required this.presence, this.size = 10, this.ring = true});

  Color get _color {
    if (!presence.online) return AppColors.textQuaternary;
    return switch (presence.status) {
      'online' => AppColors.online,
      'busy' => const Color(0xFFDC2626),
      'away' => const Color(0xFFEAB308),
      'dnd' => const Color(0xFF7C3AED),
      _ => AppColors.textQuaternary,
    };
  }

  @override
  Widget build(BuildContext context) {
    return Container(
      width: size,
      height: size,
      decoration: BoxDecoration(
        color: _color,
        shape: BoxShape.circle,
        border: ring ? Border.all(color: Colors.white, width: size >= 12 ? 2 : 1.5) : null,
      ),
    );
  }
}

class AvatarWithPresence extends StatelessWidget {
  final Widget avatar;
  final PresenceEntry presence;
  final double dotSize;

  const AvatarWithPresence({
    super.key,
    required this.avatar,
    required this.presence,
    this.dotSize = 11,
  });

  @override
  Widget build(BuildContext context) {
    return Stack(
      clipBehavior: Clip.none,
      children: [
        avatar,
        Positioned(
          right: -1,
          bottom: -1,
          child: PresenceDot(presence: presence, size: dotSize),
        ),
      ],
    );
  }
}
