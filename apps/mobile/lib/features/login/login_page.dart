import 'dart:async';

import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/material.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../app.dart';
import '../../core/config.dart';
import '../../core/local_login_web.dart';
import '../../state/app_state.dart';
import '../../theme/app_theme.dart';

/// Rosiwit Talk 登录页：Web 端在当前页面完成账号密码 / 钉钉扫码登录；
/// 原生端保留系统浏览器 SSO 登录入口。
class LoginPage extends StatefulWidget {
  const LoginPage({super.key});

  @override
  State<LoginPage> createState() => _LoginPageState();
}

class _LoginPageState extends State<LoginPage> {
  final TextEditingController _usernameController = TextEditingController();
  final TextEditingController _passwordController = TextEditingController();

  bool _showPassword = false;
  bool _qrMode = false;
  bool _passwordBusy = false;
  String? _error;

  bool _dingtalkEnabled = false;
  String _ssoOrigin = '';
  String _issuer = AppConfig.normalizedIssuer;

  Object? _qrView;
  bool _qrLoading = false;
  String? _qrError;
  bool _qrCompleting = false;
  StreamSubscription<Map<String, String>>? _qrSubscription;

  @override
  void initState() {
    super.initState();
    if (kIsWeb) {
      _qrSubscription = ssoQrCallbackStream().listen(_onQrMessage);
      WidgetsBinding.instance.addPostFrameCallback((_) => _loadLocalLoginConfig());
    }
  }

  @override
  void dispose() {
    _qrSubscription?.cancel();
    _usernameController.dispose();
    _passwordController.dispose();
    super.dispose();
  }

  Future<void> _loadLocalLoginConfig() async {
    if (!mounted) return;
    final app = AppScope.of(context);
    try {
      final config = await app.api.getLocalLoginConfig();
      if (!mounted) return;
      final issuer = (config['ssoIssuer'] as String?)?.trim() ?? '';
      setState(() {
        _dingtalkEnabled = config['dingtalkEnabled'] == true;
        _ssoOrigin = (config['ssoOrigin'] as String?)?.trim() ?? '';
        if (issuer.isNotEmpty) _issuer = issuer.replaceAll(RegExp(r'/+$'), '');
      });
    } catch (_) {
      if (!mounted) return;
      setState(() => _dingtalkEnabled = false);
    }
  }

  void _onQrMessage(Map<String, String> message) {
    if (!mounted || !kIsWeb || _qrCompleting) return;
    final origin = message['origin'] ?? '';
    if (_ssoOrigin.isNotEmpty && origin != _ssoOrigin) {
      return;
    }
    final code = message['code'] ?? '';
    final state = message['state'] ?? '';
    if (code.isEmpty || state.isEmpty) return;
    unawaited(_completeQrLogin(code, state));
  }

  Future<void> _completeQrLogin(String code, String state) async {
    if (!mounted || _qrCompleting) return;
    final app = AppScope.of(context);
    if (app.loggingIn) return;
    setState(() {
      _qrCompleting = true;
      _qrError = null;
      _error = null;
    });
    try {
      await app.loginLocalDingTalk(code, state);
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _qrCompleting = false;
        _qrError = AppState.messageOf(e);
      });
    }
  }

  Future<void> _startQrLogin() async {
    if (!mounted || _qrLoading) return;
    final app = AppScope.of(context);
    setState(() {
      _qrLoading = true;
      _qrError = null;
      _qrView = null;
      _qrCompleting = false;
    });
    try {
      final url = await app.api.startLocalDingTalk();
      if (!mounted) return;
      setState(() {
        _qrView = buildSsoQrView(url);
        _qrLoading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _qrLoading = false;
        _qrError = AppState.messageOf(e);
      });
    }
  }

  void _switchMode({required bool qr}) {
    if (_qrMode == qr) return;
    setState(() {
      _qrMode = qr;
      _error = null;
    });
    if (qr && _qrView == null && !_qrLoading && !_qrCompleting) {
      unawaited(_startQrLogin());
    }
  }

  Future<void> _loginWithPassword() async {
    if (!mounted || _passwordBusy) return;
    final app = AppScope.of(context);
    if (app.loggingIn) return;
    final username = _usernameController.text.trim();
    final password = _passwordController.text;
    if (username.isEmpty) {
      setState(() => _error = '请输入工号或手机号');
      return;
    }
    if (password.isEmpty) {
      setState(() => _error = '请输入密码');
      return;
    }
    setState(() {
      _error = null;
      _passwordBusy = true;
    });
    try {
      await app.loginLocalWithPassword(username, password);
    } catch (e) {
      if (!mounted) return;
      setState(() => _error = AppState.messageOf(e));
    } finally {
      if (mounted) setState(() => _passwordBusy = false);
    }
  }

  Future<void> _loginWithSso() async {
    if (!mounted) return;
    final app = AppScope.of(context);
    if (app.loggingIn) return;
    setState(() => _error = null);
    try {
      await app.login();
    } catch (e) {
      if (!mounted) return;
      setState(() => _error = AppState.messageOf(e));
    }
  }

  Future<void> _openResetPage() async {
    final uri = Uri.parse('$_issuer/reset');
    var opened = false;
    try {
      opened = await launchUrl(uri, mode: LaunchMode.externalApplication);
    } catch (_) {
      opened = false;
    }
    if (!opened && mounted) {
      setState(() => _error = '无法打开重置密码页面，请稍后重试');
    }
  }

  @override
  Widget build(BuildContext context) {
    final app = AppScope.of(context);
    final errorText = _error ?? app.startupError;
    return Scaffold(
      backgroundColor: AppColors.bgApp,
      body: LayoutBuilder(
        builder: (context, constraints) {
          final wide =
              constraints.maxWidth >= 900 && constraints.maxHeight >= 640;
          if (wide) {
            final height = (constraints.maxHeight - 48).clamp(560.0, 640.0);
            return Center(
              child: Padding(
                padding: const EdgeInsets.all(24),
                child: ConstrainedBox(
                  constraints: const BoxConstraints(maxWidth: 1020),
                  child: SizedBox(
                    height: height,
                    child: DecoratedBox(
                      decoration: BoxDecoration(
                        color: AppColors.surface,
                        borderRadius: BorderRadius.circular(24),
                        border: Border.all(color: AppColors.border),
                        boxShadow: const [
                          BoxShadow(
                            color: Color(0x2E0F172A),
                            blurRadius: 64,
                            offset: Offset(0, 24),
                          ),
                        ],
                      ),
                      child: ClipRRect(
                        borderRadius: BorderRadius.circular(23),
                        child: Row(
                          crossAxisAlignment: CrossAxisAlignment.stretch,
                          children: [
                            const SizedBox(
                              width: 420,
                              child: _BrandPanel(wide: true),
                            ),
                            Expanded(
                              child: Container(
                                color: AppColors.surface,
                                padding: const EdgeInsets.symmetric(
                                  horizontal: 32,
                                  vertical: 24,
                                ),
                                child: Center(
                                  child: SingleChildScrollView(
                                    child: ConstrainedBox(
                                      constraints: const BoxConstraints(maxWidth: 360),
                                      child: _buildCard(app, errorText, showLegal: false),
                                    ),
                                  ),
                                ),
                              ),
                            ),
                          ],
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            );
          }

          return Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              const _BrandPanel(wide: false),
              Expanded(
                child: Container(
                  color: AppColors.surface,
                  child: SingleChildScrollView(
                    padding: EdgeInsets.fromLTRB(
                      22,
                      26,
                      22,
                      24 + MediaQuery.paddingOf(context).bottom,
                    ),
                    child: Center(
                      child: ConstrainedBox(
                        constraints: const BoxConstraints(maxWidth: 380),
                        child: _buildCard(app, errorText, showLegal: true),
                      ),
                    ),
                  ),
                ),
              ),
            ],
          );
        },
      ),
    );
  }

  Widget _buildCard(AppState app, String? errorText, {required bool showLegal}) {
    final hasError = errorText != null && errorText.isNotEmpty;
    final showTabs = kIsWeb && _dingtalkEnabled;
    final passwordBusy = _passwordBusy || (app.loggingIn && !_qrCompleting);
    final passwordDisabled = passwordBusy || app.loggingIn;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      mainAxisSize: MainAxisSize.min,
      children: [
        const Text(
          '登录 Rosiwit Talk',
          style: TextStyle(
            fontSize: 24,
            fontWeight: FontWeight.w700,
            color: AppColors.text,
            letterSpacing: -0.2,
            height: 1.3,
          ),
        ),
        const SizedBox(height: 6),
        Text(
          kIsWeb ? '使用企业账号继续' : '使用企业统一身份认证继续',
          style: const TextStyle(
            fontSize: 13,
            color: AppColors.textTertiary,
          ),
        ),
        const SizedBox(height: 22),
        if (showTabs) ...[
          _ModeTabs(
            qrMode: _qrMode,
            onChanged: (qr) => _switchMode(qr: qr),
          ),
          const SizedBox(height: 18),
        ],
        if (hasError) ...[
          _ErrorBanner(text: errorText),
          const SizedBox(height: 14),
        ],
        if (!kIsWeb)
          _buildNativeLoginButton(app)
        else if (_qrMode && _dingtalkEnabled)
          _buildQrPanel()
        else
          _buildPasswordForm(passwordBusy: passwordBusy, disabled: passwordDisabled),
        const SizedBox(height: 20),
        Text(
          kIsWeb
              ? '登录即表示你已阅读并同意企业统一身份认证与安全规范'
              : '将在系统浏览器中完成企业统一身份认证',
          textAlign: TextAlign.center,
          style: const TextStyle(
            fontSize: 11,
            color: AppColors.textQuaternary,
            height: 1.5,
          ),
        ),
        if (showLegal) ...[
          const SizedBox(height: 16),
          const Text(
            'Rosiwit Talk™ · © 2026 Rosiwit. All rights reserved.',
            textAlign: TextAlign.center,
            style: TextStyle(
              fontSize: 11,
              color: AppColors.textQuaternary,
            ),
          ),
        ],
      ],
    );
  }

  Widget _buildNativeLoginButton(AppState app) {
    return FilledButton.icon(
      onPressed: app.loggingIn ? null : _loginWithSso,
      style: FilledButton.styleFrom(
        minimumSize: const Size.fromHeight(46),
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
      ),
      icon: app.loggingIn
          ? const SizedBox(
              width: 17,
              height: 17,
              child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white),
            )
          : const Icon(Icons.login_rounded, size: 19),
      label: Text(app.loggingIn ? '正在打开登录页面…' : '企业 SSO 登录'),
    );
  }

  Widget _buildPasswordForm({
    required bool passwordBusy,
    required bool disabled,
  }) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        const _FieldLabel('工号或手机号'),
        const SizedBox(height: 6),
        TextField(
          controller: _usernameController,
          enabled: !disabled,
          textInputAction: TextInputAction.next,
          autocorrect: false,
          decoration: _fieldDecoration('请输入工号或手机号'),
          style: const TextStyle(fontSize: 14, color: AppColors.text),
          cursorColor: AppColors.accent,
        ),
        const SizedBox(height: 14),
        const _FieldLabel('密码'),
        const SizedBox(height: 6),
        TextField(
          controller: _passwordController,
          enabled: !disabled,
          obscureText: !_showPassword,
          textInputAction: TextInputAction.done,
          onSubmitted: (_) => _loginWithPassword(),
          autocorrect: false,
          enableSuggestions: false,
          decoration: _fieldDecoration(
            '请输入密码',
            suffixIcon: TextButton(
              onPressed: disabled
                  ? null
                  : () => setState(() => _showPassword = !_showPassword),
              style: TextButton.styleFrom(
                foregroundColor: AppColors.textTertiary,
                padding: const EdgeInsets.symmetric(horizontal: 8),
                minimumSize: const Size(44, 36),
                tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                textStyle: const TextStyle(fontSize: 12, fontWeight: FontWeight.w500),
              ),
              child: Text(_showPassword ? '隐藏' : '显示'),
            ),
          ),
          style: const TextStyle(fontSize: 14, color: AppColors.text),
          cursorColor: AppColors.accent,
        ),
        const SizedBox(height: 4),
        Align(
          alignment: Alignment.centerRight,
          child: TextButton(
            onPressed: _openResetPage,
            style: TextButton.styleFrom(
              foregroundColor: AppColors.accent,
              padding: const EdgeInsets.symmetric(horizontal: 2, vertical: 4),
              minimumSize: const Size(0, 30),
              tapTargetSize: MaterialTapTargetSize.shrinkWrap,
              textStyle: const TextStyle(fontSize: 12, fontWeight: FontWeight.w500),
            ),
            child: const Text('忘记密码？'),
          ),
        ),
        const SizedBox(height: 8),
        FilledButton(
          onPressed: disabled ? null : _loginWithPassword,
          style: FilledButton.styleFrom(
            minimumSize: const Size.fromHeight(46),
            shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
          ),
          child: passwordBusy
              ? const Row(
                  mainAxisAlignment: MainAxisAlignment.center,
                  children: [
                    SizedBox(
                      width: 17,
                      height: 17,
                      child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white),
                    ),
                    SizedBox(width: 10),
                    Text('正在登录…'),
                  ],
                )
              : const Text('登录'),
        ),
      ],
    );
  }

  Widget _buildQrPanel() {
    final busy = _qrLoading || _qrCompleting;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Container(
          height: 400,
          decoration: BoxDecoration(
            color: AppColors.surfaceSubtle,
            borderRadius: BorderRadius.circular(14),
            border: Border.all(color: AppColors.border),
          ),
          clipBehavior: Clip.antiAlias,
          child: _buildQrFrameContent(),
        ),
        const SizedBox(height: 10),
        const Text(
          '打开钉钉扫一扫，在手机上确认登录',
          textAlign: TextAlign.center,
          style: TextStyle(fontSize: 13, color: AppColors.textTertiary),
        ),
        const SizedBox(height: 2),
        Center(
          child: TextButton(
            onPressed: busy ? null : _startQrLogin,
            style: TextButton.styleFrom(
              foregroundColor: AppColors.accent,
              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
              minimumSize: const Size(0, 32),
              textStyle: const TextStyle(fontSize: 12, fontWeight: FontWeight.w500),
            ),
            child: const Text('刷新二维码'),
          ),
        ),
      ],
    );
  }

  Widget _buildQrFrameContent() {
    if (_qrLoading) {
      return const _QrState(
        icon: null,
        text: '正在生成二维码…',
      );
    }
    if (_qrError != null) {
      return _QrState(
        icon: Icons.error_outline_rounded,
        text: _qrError!,
        error: true,
        action: TextButton(
          onPressed: _startQrLogin,
          child: const Text('重新加载'),
        ),
      );
    }
    if (_qrCompleting) {
      return const _QrState(icon: null, text: '扫码成功，正在登录…');
    }
    final view = _qrView;
    if (view is Widget) {
      return SizedBox.expand(child: view);
    }
    return const _QrState(icon: null, text: '正在准备钉钉扫码…');
  }

  InputDecoration _fieldDecoration(String hint, {Widget? suffixIcon}) {
    OutlineInputBorder border(Color color, [double width = 1]) => OutlineInputBorder(
          borderRadius: BorderRadius.circular(10),
          borderSide: BorderSide(color: color, width: width),
        );
    return InputDecoration(
      hintText: hint,
      hintStyle: const TextStyle(color: AppColors.textQuaternary, fontSize: 14),
      filled: true,
      fillColor: AppColors.surface,
      isDense: true,
      contentPadding: const EdgeInsets.symmetric(horizontal: 12, vertical: 14),
      suffixIcon: suffixIcon,
      suffixIconConstraints: const BoxConstraints(minWidth: 44, minHeight: 36),
      enabledBorder: border(AppColors.border),
      disabledBorder: border(AppColors.borderWeak),
      focusedBorder: border(AppColors.accent, 1.3),
    );
  }
}

class _FieldLabel extends StatelessWidget {
  final String text;

  const _FieldLabel(this.text);

  @override
  Widget build(BuildContext context) {
    return Text(
      text,
      style: const TextStyle(
        fontSize: 13,
        fontWeight: FontWeight.w500,
        color: AppColors.textSecondary,
      ),
    );
  }
}

class _ErrorBanner extends StatelessWidget {
  final String text;

  const _ErrorBanner({required this.text});

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
      decoration: BoxDecoration(
        color: AppColors.dangerSoft,
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: AppColors.dangerBorder),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          const Padding(
            padding: EdgeInsets.only(top: 1),
            child: Icon(Icons.error_outline_rounded, size: 16, color: AppColors.danger),
          ),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              text,
              style: const TextStyle(
                color: AppColors.danger,
                fontSize: 12.5,
                height: 1.45,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _ModeTabs extends StatelessWidget {
  final bool qrMode;
  final ValueChanged<bool> onChanged;

  const _ModeTabs({required this.qrMode, required this.onChanged});

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.all(4),
      decoration: BoxDecoration(
        color: AppColors.inputFill,
        borderRadius: BorderRadius.circular(12),
      ),
      child: Row(
        children: [
          Expanded(child: _tab('账号密码', !qrMode, () => onChanged(false))),
          Expanded(child: _tab('钉钉扫码', qrMode, () => onChanged(true))),
        ],
      ),
    );
  }

  Widget _tab(String label, bool active, VoidCallback onTap) {
    return MouseRegion(
      cursor: SystemMouseCursors.click,
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: onTap,
        child: Container(
          height: 34,
          alignment: Alignment.center,
          decoration: active
              ? BoxDecoration(
                  color: AppColors.surface,
                  borderRadius: BorderRadius.circular(9),
                  boxShadow: const [
                    BoxShadow(
                      color: Color(0x0F0F172A),
                      blurRadius: 2,
                      offset: Offset(0, 1),
                    ),
                  ],
                )
              : null,
          child: Text(
            label,
            style: TextStyle(
              fontSize: 13,
              fontWeight: active ? FontWeight.w600 : FontWeight.w500,
              color: active ? AppColors.text : AppColors.textTertiary,
            ),
          ),
        ),
      ),
    );
  }
}

class _QrState extends StatelessWidget {
  final IconData? icon;
  final String text;
  final bool error;
  final Widget? action;

  const _QrState({
    required this.icon,
    required this.text,
    this.error = false,
    this.action,
  });

  @override
  Widget build(BuildContext context) {
    return Center(
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 20),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            if (icon == null)
              const SizedBox(
                width: 24,
                height: 24,
                child: CircularProgressIndicator(strokeWidth: 2.2),
              )
            else
              Icon(icon, size: 22, color: error ? AppColors.danger : AppColors.textTertiary),
            const SizedBox(height: 10),
            Text(
              text,
              textAlign: TextAlign.center,
              style: TextStyle(
                fontSize: 13,
                height: 1.45,
                color: error ? AppColors.danger : AppColors.textTertiary,
              ),
            ),
            if (action != null) ...[
              const SizedBox(height: 6),
              action!,
            ],
          ],
        ),
      ),
    );
  }
}

class _BrandPanel extends StatelessWidget {
  final bool wide;

  const _BrandPanel({required this.wide});

  @override
  Widget build(BuildContext context) {
    final content = Column(
      crossAxisAlignment: wide ? CrossAxisAlignment.start : CrossAxisAlignment.center,
      mainAxisSize: wide ? MainAxisSize.max : MainAxisSize.min,
      children: [
        if (wide) const Spacer(),
        _BrandLogo(size: wide ? 76 : 62),
        SizedBox(height: wide ? 22 : 14),
        Row(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              'rosiwit',
              style: TextStyle(
                fontSize: wide ? 46 : 34,
                fontWeight: FontWeight.w700,
                color: Colors.white,
                height: 1.05,
                letterSpacing: -1.4,
              ),
            ),
            const SizedBox(width: 7),
            Text(
              'talk',
              style: TextStyle(
                fontSize: wide ? 46 : 34,
                fontWeight: FontWeight.w300,
                color: const Color(0xFF93C5FD),
                height: 1.05,
                letterSpacing: -1.2,
              ),
            ),
            Padding(
              padding: const EdgeInsets.only(left: 2, top: 3),
              child: Text(
                '™',
                style: TextStyle(
                  fontSize: wide ? 13 : 10,
                  fontWeight: FontWeight.w500,
                  color: Colors.white.withValues(alpha: 0.65),
                ),
              ),
            ),
          ],
        ),
        SizedBox(height: wide ? 18 : 10),
        Text(
          '沟通更简单，工作更智能。',
          textAlign: wide ? TextAlign.left : TextAlign.center,
          style: TextStyle(
            fontSize: wide ? 18 : 14,
            height: wide ? 1.55 : 1.5,
            letterSpacing: 0.5,
            color: Colors.white.withValues(alpha: 0.78),
          ),
        ),
        if (wide) const Spacer(),
        if (wide)
          Text(
            'Rosiwit Talk™ · © 2026 Rosiwit. All rights reserved.',
            style: TextStyle(
              fontSize: 11,
              height: 1.45,
              color: Colors.white.withValues(alpha: 0.42),
            ),
          ),
      ],
    );

    return DecoratedBox(
      decoration: const BoxDecoration(
        gradient: LinearGradient(
          begin: Alignment.topLeft,
          end: Alignment.bottomRight,
          colors: [Color(0xFF0B1428), Color(0xFF102A57), Color(0xFF0B1428)],
        ),
      ),
      child: ClipRect(
        child: Stack(
          children: [
            Positioned(
              left: -90,
              top: -100,
              child: Container(
                width: 300,
                height: 300,
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  color: const Color(0xFF4497F6).withValues(alpha: 0.14),
                ),
              ),
            ),
            if (wide)
              Positioned(
                right: -120,
                bottom: -150,
                child: Container(
                  width: 380,
                  height: 380,
                  decoration: BoxDecoration(
                    shape: BoxShape.circle,
                    border: Border.all(color: Colors.white.withValues(alpha: 0.08)),
                  ),
                ),
              ),
            Padding(
              padding: wide
                  ? const EdgeInsets.fromLTRB(42, 44, 42, 32)
                  : EdgeInsets.fromLTRB(
                      24,
                      24 + MediaQuery.paddingOf(context).top,
                      24,
                      26,
                    ),
              child: SizedBox(width: double.infinity, child: content),
            ),
          ],
        ),
      ),
    );
  }
}

class _BrandLogo extends StatelessWidget {
  final double size;

  const _BrandLogo({required this.size});

  @override
  Widget build(BuildContext context) {
    return Container(
      width: size,
      height: size,
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(size * 0.24),
        gradient: const LinearGradient(
          begin: Alignment.topLeft,
          end: Alignment.bottomRight,
          colors: [Color(0xFF4497F6), Color(0xFF275CF6)],
        ),
        boxShadow: [
          BoxShadow(
            color: const Color(0xFF275CF6).withValues(alpha: 0.32),
            blurRadius: size * 0.32,
            offset: Offset(0, size * 0.12),
          ),
        ],
      ),
      child: Stack(
        alignment: Alignment.center,
        children: [
          Icon(
            Icons.chat_bubble_rounded,
            color: Colors.white,
            size: size * 0.54,
          ),
          Padding(
            padding: EdgeInsets.only(left: size * 0.01, top: size * 0.015),
            child: Icon(
              Icons.auto_awesome_rounded,
              color: const Color(0xFF2563EB),
              size: size * 0.26,
            ),
          ),
        ],
      ),
    );
  }
}
