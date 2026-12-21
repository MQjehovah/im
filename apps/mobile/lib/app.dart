import 'package:flutter/material.dart';

import 'core/app_messenger.dart';
import 'features/call/call_page.dart';
import 'features/call/incoming_call_overlay.dart';
import 'features/home/home_page.dart';
import 'features/login/login_page.dart';
import 'state/app_state.dart';

/// 全局导航与 SnackBar 入口：来电弹层、通话页压栈、非 Widget 层提示都靠它们
final GlobalKey<NavigatorState> appNavigatorKey = GlobalKey<NavigatorState>();

class ImApp extends StatefulWidget {
  const ImApp({super.key});

  @override
  State<ImApp> createState() => _ImAppState();
}

class _ImAppState extends State<ImApp> {
  late final AppState _app;
  OverlayEntry? _incomingEntry;
  bool _callRouteOpen = false;
  bool _callRoutePushing = false;

  @override
  void initState() {
    super.initState();
    _app = AppState();
    _app.call.addListener(_onCallStateChanged);
    _app.init();
  }

  @override
  void dispose() {
    _app.call.removeListener(_onCallStateChanged);
    _removeIncomingOverlay();
    _app.dispose();
    super.dispose();
  }

  void _removeIncomingOverlay() {
    _incomingEntry?.remove();
    _incomingEntry = null;
  }

  /// 通话状态驱动全局导航：
  /// - 有来电：在 Navigator Overlay 上挂全屏来电层（独立于当前页面路由）；
  /// - 通话激活：自动压入全屏 CallPage；通话结束/离开：自动弹出。
  void _onCallStateChanged() {
    if (!mounted) return;
    final call = _app.call;

    if (call.incoming != null) {
      if (_incomingEntry == null) {
        final overlay = appNavigatorKey.currentState?.overlay;
        if (overlay != null) {
          _incomingEntry = OverlayEntry(builder: (_) => const IncomingCallOverlay());
          overlay.insert(_incomingEntry!);
        }
      }
    } else {
      _removeIncomingOverlay();
    }

    if (call.isActive) {
      if (_callRouteOpen || _callRoutePushing) return;
      _callRoutePushing = true;
      WidgetsBinding.instance.addPostFrameCallback((_) async {
        _callRoutePushing = false;
        if (!mounted || !_app.call.isActive || _callRouteOpen) return;
        final navigator = appNavigatorKey.currentState;
        if (navigator == null) return;
        _callRouteOpen = true;
        await navigator.push(
          MaterialPageRoute<void>(
            fullscreenDialog: true,
            builder: (_) => const CallPage(),
          ),
        );
        _callRouteOpen = false;
        if (mounted && _app.call.isActive) {
          _onCallStateChanged();
        }
      });
    } else if (_callRouteOpen) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted || _app.call.isActive || !_callRouteOpen) return;
        final navigator = appNavigatorKey.currentState;
        if (navigator != null && navigator.canPop()) {
          navigator.pop();
        }
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    return AppScope(
      notifier: _app,
      child: MaterialApp(
        title: '公司 IM',
        debugShowCheckedModeBanner: false,
        navigatorKey: appNavigatorKey,
        scaffoldMessengerKey: appMessengerKey,
        theme: ThemeData(
          useMaterial3: true,
          colorScheme: ColorScheme.fromSeed(
            seedColor: const Color(0xFF2563EB),
            brightness: Brightness.light,
          ),
          scaffoldBackgroundColor: const Color(0xFFF5F7FB),
          appBarTheme: const AppBarTheme(
            backgroundColor: Colors.white,
            surfaceTintColor: Colors.transparent,
            centerTitle: false,
            elevation: 0,
            scrolledUnderElevation: 1,
          ),
          inputDecorationTheme: InputDecorationTheme(
            filled: true,
            fillColor: const Color(0xFFF1F4F9),
            contentPadding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
            border: OutlineInputBorder(
              borderRadius: BorderRadius.circular(12),
              borderSide: BorderSide.none,
            ),
          ),
        ),
        home: const _RootGate(),
      ),
    );
  }
}

class AppScope extends InheritedNotifier<AppState> {
  const AppScope({super.key, required AppState super.notifier, required super.child});

  static AppState of(BuildContext context) {
    final scope = context.dependOnInheritedWidgetOfExactType<AppScope>();
    assert(scope != null, 'AppScope not found in widget tree');
    return scope!.notifier!;
  }
}

class _RootGate extends StatelessWidget {
  const _RootGate();

  @override
  Widget build(BuildContext context) {
    final state = AppScope.of(context);
    if (state.booting) {
      return const Scaffold(
        body: Center(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              SizedBox(width: 28, height: 28, child: CircularProgressIndicator(strokeWidth: 3)),
              SizedBox(height: 14),
              Text('正在恢复登录状态…', style: TextStyle(color: Color(0xFF6B7280))),
            ],
          ),
        ),
      );
    }
    if (state.me == null) {
      return const LoginPage();
    }
    return const HomePage();
  }
}
