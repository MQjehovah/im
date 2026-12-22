import 'package:flutter/material.dart';

class UserAvatar extends StatelessWidget {
  final String name;
  final String seed;
  final double size;
  final bool square;

  const UserAvatar({
    super.key,
    required this.name,
    required this.seed,
    this.size = 44,
    this.square = false,
  });

  @override
  Widget build(BuildContext context) {
    final colors = [
      const Color(0xFF2563EB),
      const Color(0xFF0D9488),
      const Color(0xFFD97706),
      const Color(0xFF7C3AED),
      const Color(0xFFDC2626),
      const Color(0xFF0284C7),
      const Color(0xFF4F46E5),
      const Color(0xFF059669),
    ];
    final hash = seed.codeUnits.fold<int>(0, (acc, c) => (acc * 31 + c) & 0x7fffffff);
    final bg = colors[hash % colors.length];
    final trimmed = name.trim();
    final letter = trimmed.isEmpty ? '?' : trimmed.characters.first;
    return Container(
      width: size,
      height: size,
      alignment: Alignment.center,
      decoration: BoxDecoration(
        color: bg.withValues(alpha: 0.13),
        shape: square ? BoxShape.rectangle : BoxShape.circle,
        borderRadius: square ? BorderRadius.circular(size * 0.3) : null,
        border: Border.all(color: bg.withValues(alpha: 0.16), width: 1),
      ),
      child: Text(
        letter,
        style: TextStyle(
          color: bg,
          fontSize: size * 0.4,
          fontWeight: FontWeight.w700,
        ),
      ),
    );
  }
}
