// Inhalto Kassenbon-App für App Store und Google Play.
// Zeigt die bestehende Web-App (kassenbon.inhalto.de) und ergänzt, was nur eine echte App kann:
// Dokumentenscanner des Telefons, Bons über „Teilen“ empfangen (z. B. aus Lidl Plus), Mitteilungen,
// Exporte über das Teilen-Menü speichern.
import 'dart:async';
import 'dart:collection';
import 'dart:convert';
import 'dart:io';

import 'package:cunning_document_scanner/cunning_document_scanner.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter/services.dart';
import 'package:flutter_inappwebview/flutter_inappwebview.dart';
import 'package:path_provider/path_provider.dart';
import 'package:permission_handler/permission_handler.dart';
import 'package:receive_sharing_intent/receive_sharing_intent.dart';
import 'package:share_plus/share_plus.dart';
import 'package:url_launcher/url_launcher.dart';

import 'push.dart';

/// Adresse der Web-App. Für Tests anders setzen: --dart-define=APP_URL=https://…
const appUrl = String.fromEnvironment('APP_URL', defaultValue: 'https://kassenbon.inhalto.de/');
const gruen = Color(0xFF2E7D32);

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  unawaited(Push.instanz.start());
  runApp(const KassenbonApp());
}

class KassenbonApp extends StatelessWidget {
  const KassenbonApp({super.key});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'Inhalto Kassenbon',
      debugShowCheckedModeBanner: false,
      theme: ThemeData(colorSchemeSeed: gruen, useMaterial3: true),
      home: const WebSeite(),
    );
  }
}

/// Eine Datei, die in die Web-App übernommen werden soll (aus dem Scanner oder vom Teilen-Menü)
class Eingang {
  Eingang(this.pfad, this.name, this.typ);
  final String pfad;
  final String name;
  final String typ;
}

class WebSeite extends StatefulWidget {
  const WebSeite({super.key});

  @override
  State<WebSeite> createState() => _WebSeiteState();
}

class _WebSeiteState extends State<WebSeite> with WidgetsBindingObserver {
  final _host = Uri.parse(appUrl).host;
  InAppWebViewController? _web;
  String? _bruecke;
  bool _laedt = true;
  String? _fehler;
  final List<Eingang> _warteschlange = [];
  final Map<String, IOSink> _speichern = {};
  final Map<String, File> _speicherDateien = {};
  final List<StreamSubscription> _abos = [];

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    rootBundle.loadString('assets/bruecke.js').then((s) => setState(() => _bruecke = s));

    // Bons, die über „Teilen“ kommen (App läuft schon / App wird dafür gestartet)
    _abos.add(ReceiveSharingIntent.instance.getMediaStream().listen(_geteilt, onError: (_) {}));
    ReceiveSharingIntent.instance.getInitialMedia().then((l) {
      _geteilt(l);
      ReceiveSharingIntent.instance.reset();
    });

    _abos.add(Push.instanz.geoeffnet.listen((pfad) => _oeffne(pfad)));
    _abos.add(Push.instanz.imVordergrund.listen(_hinweis));
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    for (final a in _abos) {
      a.cancel();
    }
    super.dispose();
  }

  // ---------- Dateien in die Web-App geben ----------

  String _typ(String name, [String? mime]) {
    if (mime != null && mime.isNotEmpty && mime != 'application/octet-stream') return mime;
    final e = name.split('.').last.toLowerCase();
    return const {
          'pdf': 'application/pdf',
          'jpg': 'image/jpeg',
          'jpeg': 'image/jpeg',
          'png': 'image/png',
          'heic': 'image/heic',
          'webp': 'image/webp',
        }[e] ??
        'application/octet-stream';
  }

  void _geteilt(List<SharedMediaFile> liste) {
    final neu = liste
        .where((f) => f.type == SharedMediaType.image || f.type == SharedMediaType.file)
        .map((f) {
          final name = f.path.split('/').last;
          return Eingang(f.path, name, _typ(name, f.mimeType));
        })
        .where((e) => e.typ.startsWith('image/') || e.typ == 'application/pdf')
        .toList();
    if (neu.isEmpty) return;
    _warteschlange.addAll(neu);
    _hinweis(neu.length == 1 ? '1 Beleg wird übernommen …' : '${neu.length} Belege werden übernommen …');
    _abholenLassen();
  }

  Future<void> _abholenLassen() async {
    if (_warteschlange.isEmpty || _web == null) return;
    final url = await _web!.getUrl();
    final p = url?.path ?? '';
    if (url?.host != _host || !(p == '/' || p.endsWith('index.html'))) {
      // Belege kommen auf der Startseite an
      await _web!.loadUrl(urlRequest: URLRequest(url: WebUri(appUrl)));
      return; // onLoadStop ruft uns erneut auf
    }
    await _web!.evaluateJavascript(source: 'window.__inhaltoAbholen && window.__inhaltoAbholen();');
  }

  Future<List<Map<String, String>>> _holeDateien() async {
    final liste = List<Eingang>.from(_warteschlange);
    _warteschlange.clear();
    final out = <Map<String, String>>[];
    for (final e in liste) {
      try {
        final bytes = await File(e.pfad).readAsBytes();
        out.add({'name': e.name, 'type': e.typ, 'b64': base64Encode(bytes)});
      } catch (_) {
        _hinweis('Datei konnte nicht gelesen werden: ${e.name}');
      }
    }
    return out;
  }

  // ---------- Dokumentenscanner ----------

  Future<void> _scannen() async {
    try {
      final r = await CunningDocumentScanner.scanDocuments(
        noOfPages: 50,
        iosScannerOptions: IosScannerOptions(imageFormat: IosImageFormat.jpg, jpgCompressionQuality: 0.85),
      );
      if (r == null || r.images.isEmpty) return;
      final zeit = DateTime.now().toIso8601String().replaceAll(RegExp(r'[^0-9]'), '').substring(0, 14);
      final dir = await getTemporaryDirectory();
      var i = 0;
      for (final pfad in r.images) {
        i++;
        final ext = pfad.toLowerCase().endsWith('.png') ? 'png' : 'jpg';
        final name = 'Scan_${zeit}_$i.$ext';
        // eigene Kopie, der Scanner räumt seine Dateien selbst auf
        final ziel = await File(pfad).copy('${dir.path}/$name');
        _warteschlange.add(Eingang(ziel.path, name, _typ(name)));
      }
      _hinweis(i == 1 ? '1 Bon gescannt, wird ausgelesen …' : '$i Bons gescannt, werden ausgelesen …');
      await _abholenLassen();
    } on CunningDocumentScannerException catch (e) {
      _hinweis(e.code == 'permission_denied'
          ? 'Kein Zugriff auf die Kamera. Bitte in den Einstellungen erlauben.'
          : 'Scannen hat nicht geklappt.');
    } catch (_) {
      _hinweis('Scannen hat nicht geklappt.');
    }
  }

  // ---------- Exporte speichern / teilen ----------

  Future<void> _speichernStart(String id, String name) async {
    final dir = Directory('${(await getTemporaryDirectory()).path}/exporte');
    await dir.create(recursive: true);
    final sauber = name.replaceAll(RegExp(r'[\\/:*?"<>|]'), '_');
    final f = File('${dir.path}/$sauber');
    _speicherDateien[id] = f;
    _speichern[id] = f.openWrite();
  }

  Future<void> _speichernEnde(String id) async {
    final sink = _speichern.remove(id);
    final f = _speicherDateien.remove(id);
    if (sink == null || f == null) return;
    await sink.close();
    if (!mounted) return;
    final groesse = MediaQuery.of(context).size;
    await SharePlus.instance.share(ShareParams(
      files: [XFile(f.path)],
      sharePositionOrigin: Rect.fromLTWH(groesse.width / 2 - 1, groesse.height / 2 - 1, 2, 2),
    ));
  }

  // ---------- Allgemein ----------

  void _hinweis(String text) {
    if (!mounted) return;
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(SnackBar(content: Text(text), duration: const Duration(seconds: 3)));
  }

  void _oeffne(String pfad) {
    final ziel = Uri.parse(appUrl).resolve(pfad.startsWith('/') ? pfad : '/');
    if (ziel.host != _host) return;
    _web?.loadUrl(urlRequest: URLRequest(url: WebUri(ziel.toString())));
  }

  bool _gesperrt(Uri u) {
    // Kauf und Abo laufen nur über die Webseite, nicht in der App (Regeln von Apple und Google)
    final p = u.path.toLowerCase();
    return p.endsWith('/kaufen.html') ||
        p.startsWith('/api/kauf') ||
        u.host.endsWith('stripe.com') ||
        u.host.endsWith('stripe.network');
  }

  void _handler(InAppWebViewController c) {
    c.addJavaScriptHandler(handlerName: 'scannen', callback: (_) {
      _scannen();
      return true;
    });
    c.addJavaScriptHandler(handlerName: 'holeDateien', callback: (_) => _holeDateien());
    c.addJavaScriptHandler(
        handlerName: 'speichernStart',
        callback: (a) async {
          await _speichernStart(a[0].toString(), a[1].toString());
          return true;
        });
    c.addJavaScriptHandler(
        handlerName: 'speichernTeil',
        callback: (a) {
          _speichern[a[0].toString()]?.add(base64Decode(a[1].toString()));
          return true;
        });
    c.addJavaScriptHandler(
        handlerName: 'speichernEnde',
        callback: (a) async {
          await _speichernEnde(a[0].toString());
          return true;
        });
    c.addJavaScriptHandler(handlerName: 'pushStatus', callback: (_) => Push.instanz.status());
    c.addJavaScriptHandler(handlerName: 'pushErlauben', callback: (_) => Push.instanz.erlauben());
    c.addJavaScriptHandler(handlerName: 'pushToken', callback: (_) => Push.instanz.token());
  }

  @override
  Widget build(BuildContext context) {
    final bruecke = _bruecke;
    return PopScope(
      canPop: false,
      onPopInvokedWithResult: (didPop, _) async {
        if (didPop) return;
        if (_web != null && await _web!.canGoBack()) {
          await _web!.goBack();
        } else {
          await SystemNavigator.pop();
        }
      },
      child: Scaffold(
        backgroundColor: Colors.white,
        body: SafeArea(
          bottom: false,
          child: bruecke == null
              ? const SizedBox()
              : Stack(children: [
                  InAppWebView(
                    initialUrlRequest: URLRequest(url: WebUri(appUrl)),
                    initialUserScripts: UnmodifiableListView([
                      UserScript(
                        source: bruecke,
                        injectionTime: UserScriptInjectionTime.AT_DOCUMENT_START,
                        forMainFrameOnly: true,
                      ),
                    ]),
                    initialSettings: InAppWebViewSettings(
                      javaScriptEnabled: true,
                      useShouldOverrideUrlLoading: true,
                      useOnDownloadStart: true,
                      mediaPlaybackRequiresUserGesture: false,
                      allowsInlineMediaPlayback: true,
                      allowsBackForwardNavigationGestures: true,
                      applicationNameForUserAgent: 'InhaltoApp/1.0',
                      supportZoom: false,
                      useHybridComposition: true,
                      transparentBackground: false,
                      disableContextMenu: false,
                      isInspectable: false,
                    ),
                    onWebViewCreated: (c) {
                      _web = c;
                      _handler(c);
                    },
                    onLoadStart: (c, u) => setState(() {
                      _laedt = true;
                      _fehler = null;
                    }),
                    onLoadStop: (c, u) {
                      setState(() => _laedt = false);
                      _abholenLassen();
                    },
                    onReceivedError: (c, req, err) {
                      if (req.isForMainFrame != false) {
                        setState(() {
                          _laedt = false;
                          _fehler = 'Keine Verbindung zur Kassenbon-App.\nBitte Internet prüfen.';
                        });
                      }
                    },
                    shouldOverrideUrlLoading: (c, aktion) async {
                      final u = aktion.request.url;
                      if (u == null) return NavigationActionPolicy.ALLOW;
                      if (_gesperrt(u)) {
                        _hinweis('Diese Seite ist in der App nicht verfügbar.');
                        return NavigationActionPolicy.CANCEL;
                      }
                      if (u.scheme == 'about' || u.scheme == 'blob' || u.scheme == 'data') {
                        return NavigationActionPolicy.ALLOW;
                      }
                      if ((u.scheme == 'https' || u.scheme == 'http') && u.host == _host) {
                        return NavigationActionPolicy.ALLOW;
                      }
                      // Alles andere (E-Mail-Links, fremde Seiten) im passenden Programm öffnen
                      await launchUrl(u, mode: LaunchMode.externalApplication);
                      return NavigationActionPolicy.CANCEL;
                    },
                    onDownloadStartRequest: (c, req) {
                      final u = req.url;
                      if (u.host == _host) {
                        final name = req.suggestedFilename ?? u.pathSegments.lastOrNull ?? 'Datei';
                        c.evaluateJavascript(
                            source: 'window.__inhaltoLaden(${jsonEncode(u.toString())}, ${jsonEncode(name)});');
                      }
                    },
                    onPermissionRequest: (c, anfrage) async {
                      // Live-Scanner der Web-App braucht die Kamera
                      if (Platform.isAndroid && anfrage.resources.contains(PermissionResourceType.CAMERA)) {
                        final ok = await Permission.camera.request();
                        if (!ok.isGranted) {
                          return PermissionResponse(resources: anfrage.resources, action: PermissionResponseAction.DENY);
                        }
                      }
                      final nurKamera =
                          anfrage.resources.every((r) => r == PermissionResourceType.CAMERA || r == PermissionResourceType.CAMERA_AND_MICROPHONE);
                      return PermissionResponse(
                        resources: anfrage.resources,
                        action: nurKamera ? PermissionResponseAction.GRANT : PermissionResponseAction.DENY,
                      );
                    },
                    onRenderProcessGone: (c, d) => c.reload(),
                    onWebContentProcessDidTerminate: (c) => c.reload(),
                  ),
                  if (_laedt) const LinearProgressIndicator(minHeight: 2, color: gruen),
                  if (_fehler != null) _Fehlerseite(text: _fehler!, nochmal: () => _web?.reload()),
                ]),
        ),
      ),
    );
  }
}

class _Fehlerseite extends StatelessWidget {
  const _Fehlerseite({required this.text, required this.nochmal});
  final String text;
  final VoidCallback nochmal;

  @override
  Widget build(BuildContext context) {
    return Container(
      color: Colors.white,
      alignment: Alignment.center,
      padding: const EdgeInsets.all(32),
      child: Column(mainAxisSize: MainAxisSize.min, children: [
        Image.asset('assets/icon.png', width: 88, height: 88),
        const SizedBox(height: 24),
        Text(text, textAlign: TextAlign.center, style: const TextStyle(fontSize: 17)),
        const SizedBox(height: 24),
        FilledButton(onPressed: nochmal, child: const Text('Erneut versuchen')),
      ]),
    );
  }
}
