# Kassenbon-App in App Store und Google Play

Stand: 02.12.2026. **Noch nichts einreichen oder veröffentlichen, bis Dirk „Go“ gibt.**
Die Web-App unter https://kassenbon.inhalto.de bleibt, wie sie ist, und läuft weiter.

## Was die Store-App ist

Die Store-App zeigt die bestehende Web-App und ergänzt, was nur eine echte App kann:

| Funktion | iPhone | Android |
|---|---|---|
| Knopf „Kamera“ öffnet den Dokumentenscanner des Telefons (Kanten erkennen, mehrere Bons hintereinander) | Apple-Scanner (wie in Notizen) | Google-Scanner |
| Bons über „Teilen“ an die App schicken (Lidl Plus, Penny, Fotos, Mail, PDF) | ✓ | ✓ |
| Erinnerungen als echte App-Mitteilung | ✓ (nach Firebase-Einrichtung) | ✓ (nach Firebase-Einrichtung) |
| Exporte (ZIP, PDF, Excel, CSV) speichern oder weiterschicken | Teilen-Menü | Teilen-Menü |
| Live-Scanner der Web-App | ✓ | ✓ |
| Ohne Internet | Hinweis mit „Erneut versuchen“ | gleich |

Alles andere (Belege, Prüfen, Exporte, Einstellungen, Anmeldung) ist die Web-App selbst.
Jede Verbesserung der Web-App ist sofort auch in der Store-App da, ohne neue Store-Version.

In der App ausgeblendet: „App kaufen“, „Abo und Rechnungen“ und die Kaufseite. Apple und Google
erlauben in Apps keinen Kauf an ihnen vorbei (siehe „Verkauf“ unten).

## Aufbau im Repository

- `mobile/`: die Flutter-App
  - `lib/main.dart`: Fenster mit der Web-App, Scanner, Teilen, Speichern
  - `lib/push.dart`: Mitteilungen über Firebase
  - `assets/bruecke.js`: verbindet die Web-App mit der App (nur in der App aktiv)
  - `ios/ShareExtension/`: Teilen-Ziel fürs iPhone
- `codemagic.yaml`: baut beide Apps in der Cloud (iPhone geht ohne Mac nur so)
- `netlify/lib/push.mts`: schickt Erinnerungen jetzt auch an die Store-App (nur, wenn Firebase eingerichtet ist)

Namen: App-Kennung `de.inhalto.kassenbon`, Teilen-Ziel `de.inhalto.kassenbon.ShareExtension`,
App-Gruppe `group.de.inhalto.kassenbon`. Name auf dem Home-Bildschirm: „Kassenbon“.

## Schritt 1: Apple Developer (einmalig, ca. 15 Minuten)

Auf https://developer.apple.com/account → Certificates, Identifiers & Profiles:

1. **Identifiers → + → App Groups**: `group.de.inhalto.kassenbon`, Beschreibung „Kassenbon“.
2. **Identifiers → + → App IDs → App**: Beschreibung „Kassenbon“, Bundle ID (Explicit) `de.inhalto.kassenbon`.
   Haken bei **App Groups** (Configure → die Gruppe von oben wählen) und **Push Notifications**.
3. Noch eine App ID: `de.inhalto.kassenbon.ShareExtension`, Haken bei **App Groups** (gleiche Gruppe).
4. **Keys → +**: Name „Kassenbon Push“, Haken bei **Apple Push Notifications service (APNs)**.
   Datei `.p8` herunterladen und gut aufheben (geht nur einmal). Key ID notieren.
5. **App Store Connect → Benutzer und Zugriff → Integrationen → App Store Connect API → +**:
   Name „Codemagic“, Zugriff „App Manager“. Datei `.p8` herunterladen, Issuer ID und Key ID notieren.
6. **App Store Connect → Apps → +**: Neue App, Plattform iOS, Name „Inhalto Kassenbon“,
   Sprache Deutsch, Bundle ID `de.inhalto.kassenbon`, SKU `kassenbon`.
   (Nur anlegen. Nicht einreichen.)

## Schritt 2: Firebase für Mitteilungen (einmalig, ca. 15 Minuten)

Ohne diesen Schritt läuft die App trotzdem, nur ohne Mitteilungen (E-Mail-Erinnerungen gehen weiter).

1. https://console.firebase.google.com → Projekt hinzufügen → „Inhalto Kassenbon“ (Google Analytics aus).
2. App hinzufügen → **iOS**: Bundle ID `de.inhalto.kassenbon`. Die Datei `GoogleService-Info.plist` öffnen und
   notieren: `API_KEY`, `GOOGLE_APP_ID`, `GCM_SENDER_ID`, `PROJECT_ID`. (Die Datei selbst wird nicht gebraucht.)
3. App hinzufügen → **Android**: Paketname `de.inhalto.kassenbon`. In `google-services.json` notieren:
   `current_key`, `mobilesdk_app_id`.
4. Projekteinstellungen → **Cloud Messaging** → Apple-App → APNs-Authentifizierungsschlüssel hochladen
   (Datei `.p8` aus Schritt 1.4, Key ID, Team ID).
5. Projekteinstellungen → **Dienstkonten** → „Neuen privaten Schlüssel generieren“ → JSON-Datei.
   In Netlify (Projekt inhalto-kassenbon → Project configuration → Environment variables) als
   `FCM_SERVICE_ACCOUNT` eintragen: den ganzen Dateiinhalt, oder kürzer Base64-kodiert.
   Erst sinnvoll, wenn dieser Pull Request gemergt ist. Meldet Netlify, dass die Variablen zu groß sind
   (Grenze ca. 4 KB für alle zusammen), sag Bescheid: dann legen wir den Schlüssel verschlüsselt in der Datenbank ab.

## Schritt 3: Codemagic (einmalig)

1. https://codemagic.io mit GitHub anmelden, Repository `Inhalto-Kassenbon-APP` hinzufügen, „codemagic.yaml“ wählen.
2. **Team settings → Integrations → Developer Portal**: den API-Schlüssel aus Schritt 1.5 eintragen,
   Name genau `Inhalto App Store Connect`.
3. **Code signing identities → Android keystores**: Upload-Schlüssel hochladen, Name `inhalto_upload_key`.
   Neu erzeugen (am PC, einmalig, danach sicher aufbewahren, nie verlieren):
   `keytool -genkey -v -keystore inhalto-upload.jks -keyalg RSA -keysize 2048 -validity 10000 -alias upload`
4. **Environment variables**, Gruppe `firebase` (nur wenn Schritt 2 gemacht):
   `FIREBASE_PROJECT_ID`, `FIREBASE_SENDER_ID`, `FIREBASE_IOS_API_KEY`, `FIREBASE_IOS_APP_ID`,
   `FIREBASE_ANDROID_API_KEY`, `FIREBASE_ANDROID_APP_ID`.
5. Build von Hand starten: Workflow „iPhone (App Store)“ bzw. „Android (Google Play)“.
   Ergebnis: `.ipa` (iPhone) bzw. `.aab` und `.apk` (Android) zum Herunterladen.
   Die `.apk` lässt sich direkt auf ein Android-Handy laden und ausprobieren.

Android geht auch am eigenen PC: im Ordner `mobile` `flutter build apk` (zum Ausprobieren) bzw.
`flutter build appbundle` (für Google Play, braucht `android/key.properties` mit dem Upload-Schlüssel).

## Schritt 4: Testen (vor dem Go)

- **Android**: die `.apk` aus Codemagic aufs Handy laden und installieren.
- **iPhone**: ohne Mac nur über TestFlight. Dafür in `codemagic.yaml` beim Workflow `ios` den Block
  `publishing` einschalten (lädt nur zu TestFlight hoch, nichts wird öffentlich). Das machen wir gemeinsam,
  sobald Dirk sagt, dass getestet werden soll.

Prüfliste: Anmelden (bleibt 90 Tage angemeldet), Kamera-Knopf öffnet den Scanner, Lidl-Plus-Bon über Teilen
übernehmen, PDF über Teilen, Export „Monat komplett“ speichern, Erinnerung mit Mitteilung testen, Flugmodus.

## Schritt 5: Einreichen (erst nach Go)

Braucht noch: Screenshots (iPhone 6,9" und 6,5", Android-Telefon), Datenschutz-URL
(`https://kassenbon.inhalto.de/datenschutz.html`), Support-URL, Angaben zum Datenschutz („App Privacy“:
E-Mail, Fotos/Dokumente, mit Nutzer verknüpft, kein Tracking), Altersfreigabe 4+, Kategorie „Finanzen“
oder „Business“, und für Apples Prüfer einen **Demo-Zugang** (eigene Firma mit Beispielbelegen).

## Verkauf (wichtig)

Apple verlangt für digitale Abos normalerweise den Kauf in der App (In-App-Kauf, Apple behält 15 % im
Small Business Program). Ausnahme nach Regel 3.1.3(c): Die App wird **nur an Firmen** für ihre Mitarbeiter
verkauft. Das passt zur Kassenbon-App (Kunden sind Betriebe). Andere Entwickler berichten aber, dass Apple
reine „nur anmelden“-Apps trotzdem ablehnt, wenn das Abo nur auf der Webseite zu kaufen ist.

Vorgehen beim Einreichen: In der App kein Hinweis auf Preise oder Kauf (ist so gebaut). In der Notiz für
den Prüfer erklären: „Business-Software für Gastronomie- und Hotelbetriebe, wird ausschließlich an Firmen
verkauft (Regel 3.1.3(c)); die App ist kostenlos und enthält keine Kaufmöglichkeit.“ Lehnt Apple ab, bauen wir
einen In-App-Kauf für das Jahresabo ein (nur iPhone). Google Play erlaubt Apps ohne Kauf in der App.
