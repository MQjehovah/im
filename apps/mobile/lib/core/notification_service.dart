import 'package:flutter_local_notifications/flutter_local_notifications.dart';

/// 本地通知：前台/后台收到 WS 新消息时提醒（离线厂商推送后续再接）。
class NotificationService {
  final FlutterLocalNotificationsPlugin _plugin = FlutterLocalNotificationsPlugin();
  bool _initialized = false;
  int _nextId = 1;

  Future<void> init() async {
    if (_initialized) return;
    try {
      const android = AndroidInitializationSettings('@mipmap/ic_launcher');
      const ios = DarwinInitializationSettings(
        requestAlertPermission: true,
        requestBadgePermission: true,
        requestSoundPermission: true,
      );
      await _plugin.initialize(
        const InitializationSettings(android: android, iOS: ios),
      );
      _initialized = true;
      await _requestPermission();
    } catch (_) {
      // 通知初始化失败不影响消息收发
      _initialized = false;
    }
  }

  Future<void> _requestPermission() async {
    try {
      await _plugin
          .resolvePlatformSpecificImplementation<AndroidFlutterLocalNotificationsPlugin>()
          ?.requestNotificationsPermission();
      await _plugin
          .resolvePlatformSpecificImplementation<IOSFlutterLocalNotificationsPlugin>()
          ?.requestPermissions(alert: true, badge: true, sound: true);
    } catch (_) {
      // ignore
    }
  }

  Future<void> showMessage({required String title, required String body}) async {
    if (!_initialized) {
      await init();
      if (!_initialized) return;
    }
    try {
      const details = NotificationDetails(
        android: AndroidNotificationDetails(
          'im_messages',
          'IM 消息',
          channelDescription: '收到的新消息提醒',
          importance: Importance.high,
          priority: Priority.high,
        ),
        iOS: DarwinNotificationDetails(),
      );
      final id = _nextId++;
      if (id > 1000000) _nextId = 1;
      await _plugin.show(id, title, body, details);
    } catch (_) {
      // 忽略通知失败
    }
  }
}
