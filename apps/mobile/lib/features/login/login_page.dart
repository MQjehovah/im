import 'package:flutter/material.dart';

import '../../app.dart';
import '../../core/config.dart';
import '../../state/app_state.dart';

class LoginPage extends StatefulWidget {
  const LoginPage({super.key});

  @override
  State<LoginPage> createState() => _LoginPageState();
}

class _LoginPageState extends State<LoginPage> {
  String? _error;

  Future<void> _login() async {
    final state = AppScope.of(context);
    if (state.loggingIn) return;
    setState(() => _error = null);
    try {
      await state.login();
    } catch (e) {
      if (!mounted) return;
      setState(() => _error = AppState.messageOf(e));
    }
  }

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context);
    return Scaffold(
      body: SafeArea(
        child: Center(
          child: SingleChildScrollView(
            padding: const EdgeInsets.symmetric(horizontal: 28, vertical: 32),
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 420),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Container(
                    width: 64,
                    height: 64,
                    alignment: Alignment.center,
                    decoration: BoxDecoration(
                      color: const Color(0xFF2563EB),
                      borderRadius: BorderRadius.circular(18),
                    ),
                    child: const Icon(Icons.chat_bubble_rounded, color: Colors.white, size: 34),
                  ),
                  const SizedBox(height: 20),
                  const Text(
                    '公司 IM',
                    style: TextStyle(fontSize: 28, fontWeight: FontWeight.w800, color: Color(0xFF111827)),
                  ),
                  const SizedBox(height: 8),
                  const Text(
                    '找同事开聊、发文件、收发群消息，随时随地保持协作。',
                    style: TextStyle(fontSize: 14, color: Color(0xFF6B7280), height: 1.5),
                  ),
                  const SizedBox(height: 32),
                  FilledButton.icon(
                    onPressed: state.loggingIn ? null : _login,
                    style: FilledButton.styleFrom(
                      minimumSize: const Size.fromHeight(50),
                      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14)),
                    ),
                    icon: state.loggingIn
                        ? const SizedBox(
                            width: 18,
                            height: 18,
                            child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white),
                          )
                        : const Icon(Icons.verified_user_outlined),
                    label: Text(state.loggingIn ? '正在跳转 SSO 登录…' : '企业 SSO 登录'),
                  ),
                  if (_error != null || state.startupError != null) ...[
                    const SizedBox(height: 14),
                    Container(
                      padding: const EdgeInsets.all(12),
                      decoration: BoxDecoration(
                        color: const Color(0xFFFEF2F2),
                        borderRadius: BorderRadius.circular(10),
                        border: Border.all(color: const Color(0xFFFECACA)),
                      ),
                      child: Text(
                        _error ?? state.startupError!,
                        style: const TextStyle(color: Color(0xFFB91C1C), fontSize: 13),
                      ),
                    ),
                  ],
                  const SizedBox(height: 28),
                  Text(
                    '公司统一身份认证 · 本应用不保存你的密码\n${AppConfig.normalizedApiBase}',
                    textAlign: TextAlign.center,
                    style: const TextStyle(fontSize: 11, color: Color(0xFF9CA3AF), height: 1.6),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}
