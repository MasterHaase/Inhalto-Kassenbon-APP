// App-Mitteilungen (Erinnerungen) über Firebase Cloud Messaging.
// Die Firebase-Zugangsdaten kommen beim Bauen über --dart-define (siehe ANLEITUNG.md).
// Fehlen sie, läuft die App ganz normal, nur ohne Mitteilungen.
import 'dart:async';
import 'dart:io';

import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter/foundation.dart';

class Push {
  Push._();
  static final Push instanz = Push._();

  static const _apiKeyIos = String.fromEnvironment('FIREBASE_IOS_API_KEY');
  static const _appIdIos = String.fromEnvironment('FIREBASE_IOS_APP_ID');
  static const _apiKeyAndroid = String.fromEnvironment('FIREBASE_ANDROID_API_KEY');
  static const _appIdAndroid = String.fromEnvironment('FIREBASE_ANDROID_APP_ID');
  static const _senderId = String.fromEnvironment('FIREBASE_SENDER_ID');
  static const _projectId = String.fromEnvironment('FIREBASE_PROJECT_ID');

  bool _bereit = false;
  bool get eingerichtet => _bereit;

  /// Wird aufgerufen, wenn jemand auf eine Mitteilung tippt (Pfad in der Web-App, z. B. "/").
  final _geoeffnet = StreamController<String>.broadcast();
  Stream<String> get geoeffnet => _geoeffnet.stream;

  /// Mitteilungen, die ankommen, während die App offen ist.
  final _imVordergrund = StreamController<String>.broadcast();
  Stream<String> get imVordergrund => _imVordergrund.stream;

  Future<void> start() async {
    final ios = Platform.isIOS;
    final apiKey = ios ? _apiKeyIos : _apiKeyAndroid;
    final appId = ios ? _appIdIos : _appIdAndroid;
    if (apiKey.isEmpty || appId.isEmpty || _senderId.isEmpty || _projectId.isEmpty) return;
    try {
      await Firebase.initializeApp(
        options: FirebaseOptions(
          apiKey: apiKey,
          appId: appId,
          messagingSenderId: _senderId,
          projectId: _projectId,
          iosBundleId: ios ? 'de.inhalto.kassenbon' : null,
        ),
      );
      final fm = FirebaseMessaging.instance;
      await fm.setForegroundNotificationPresentationOptions(alert: true, sound: true, badge: true);
      FirebaseMessaging.onMessage.listen((m) {
        final text = m.notification?.body;
        if (text != null && !ios) _imVordergrund.add(text); // iPhone zeigt sie selbst als Banner
      });
      FirebaseMessaging.onMessageOpenedApp.listen((m) => _geoeffnet.add(m.data['url']?.toString() ?? '/'));
      final erste = await fm.getInitialMessage();
      if (erste != null) {
        Future.delayed(const Duration(seconds: 1), () => _geoeffnet.add(erste.data['url']?.toString() ?? '/'));
      }
      fm.onRegistered.listen((t) => _token = t);
      _bereit = true;
    } catch (e) {
      debugPrint('Push nicht verfügbar: $e');
    }
  }

  /// "granted", "denied" oder "default" (wie im Browser)
  Future<String> status() async {
    if (!_bereit) return 'denied';
    final s = await FirebaseMessaging.instance.getNotificationSettings();
    return _alsText(s.authorizationStatus);
  }

  Future<String> erlauben() async {
    if (!_bereit) return 'denied';
    final s = await FirebaseMessaging.instance.requestPermission(alert: true, badge: true, sound: true);
    return _alsText(s.authorizationStatus);
  }

  /// Geräte-Kennung für den Server; null, wenn Mitteilungen nicht gehen.
  String? _token;
  Future<String?> token() async {
    if (!_bereit) return null;
    if (_token != null) return _token;
    try {
      final kommt = FirebaseMessaging.instance.onRegistered.first.timeout(const Duration(seconds: 15));
      await FirebaseMessaging.instance.register();
      return _token = await kommt;
    } catch (e) {
      debugPrint('Push-Token fehlt: $e');
      return null;
    }
  }

  String _alsText(AuthorizationStatus s) {
    switch (s) {
      case AuthorizationStatus.authorized:
      case AuthorizationStatus.provisional:
        return 'granted';
      case AuthorizationStatus.denied:
      case AuthorizationStatus.deniedPermanently:
        return 'denied';
      case AuthorizationStatus.notDetermined:
        return 'default';
    }
  }
}
