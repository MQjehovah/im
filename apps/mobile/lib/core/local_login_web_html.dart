// ignore_for_file: avoid_web_libraries_in_flutter, deprecated_member_use
import 'dart:async';
import 'dart:convert';
import 'dart:html' as html;
import 'dart:ui_web' as ui_web;

import 'package:flutter/widgets.dart';

/// 隐藏 iframe 访问 SSO bridge 地址，把 sso_sid Cookie 写回浏览器，保持其他系统单点登录
Future<void> syncSsoBridge(String url) async {
  final completer = Completer<void>();
  final iframe = html.IFrameElement()
    ..src = url
    ..style.display = 'none'
    ..setAttribute('aria-hidden', 'true');
  void finish() {
    if (completer.isCompleted) return;
    Future<void>.delayed(const Duration(milliseconds: 120), () {
      iframe.remove();
      if (!completer.isCompleted) completer.complete();
    });
  }

  iframe.onLoad.listen((_) => finish());
  iframe.onError.listen((_) => finish());
  html.document.body?.append(iframe);
  Timer(const Duration(milliseconds: 1500), finish);
  return completer.future;
}

/// 监听 SSO 扫码完成页 postMessage 回来的 JSON 字符串
Stream<Map<String, String>> ssoQrCallbackStream() {
  return html.window.onMessage.where((event) => event.data is String).map((event) {
        try {
          final decoded = jsonDecode(event.data as String);
          if (decoded is! Map) return <String, String>{};
          if (decoded['type'] != 'rosiwit-sso:qr-complete') return <String, String>{};
          return <String, String>{
            'code': decoded['code']?.toString() ?? '',
            'state': decoded['state']?.toString() ?? '',
            'origin': event.origin.toString(),
          };
        } catch (_) {
          return <String, String>{};
        }
      }).where((event) => event['code'] != null && event['code']!.isNotEmpty);
}

/// 创建承载 SSO 钉钉扫码页的 iframe（仅 Web）
Widget buildSsoQrViewImpl(String url) {
  final viewType = 'rosiwit-sso-qr-${DateTime.now().microsecondsSinceEpoch}';
  ui_web.platformViewRegistry.registerViewFactory(viewType, (int viewId) {
    final iframe = html.IFrameElement()
      ..src = url
      ..title = '钉钉扫码登录'
      ..style.border = 'none'
      ..style.width = '100%'
      ..style.height = '100%';
    return iframe;
  });
  return HtmlElementView(viewType: viewType);
}

Object? buildSsoQrView(String url) => buildSsoQrViewImpl(url);
