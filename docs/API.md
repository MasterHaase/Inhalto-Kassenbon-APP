# Schnittstelle (API) der Inhalto Kassenbon-App

Die Web-App und eine spätere Store-App (Flutter) nutzen denselben Server unter `https://kassenbon.inhalto.de/api/…`.
Alle Antworten sind JSON. Fehler kommen als `{"error": "deutscher Text"}` mit passendem HTTP-Status.

## Anmeldung

| Weg | Wer | Wie |
|---|---|---|
| Cookie `kb_session` | Browser (Web-App) | wird beim Anmelden gesetzt (HttpOnly, 90 Tage) |
| `Authorization: Bearer <token>` | Apps und Programme | `token` kommt beim Anmelden mit `"client": "app"` |
| `Authorization: Bearer kb_…` | iPhone-Kurzbefehl | nur `POST /api/upload` und Datei-Upload, siehe README |

Der App-Token ist dieselbe signierte Sitzung wie das Cookie (90 Tage gültig). Er wird ungültig bei Passwortwechsel,
„Auf allen Geräten abmelden“, Zwei-Faktor einschalten oder wenn der Login gesperrt wird. Speichern in der App:
iOS Keychain bzw. Android Keystore (z. B. `flutter_secure_storage`), nie im Klartext.

```
POST /api/session/login     {"name": "<E-Mail>", "password": "…", "client": "app"}
→ 200 {"user","firma","firmaId","rolle","admin","gesperrt","demo","mfa","emailLogin","token"}
→ 200 {"mfa": true, "ticket": "…"}     Zwei-Faktor an: weiter mit login2
→ 401 / 429                            falsch / zu viele Versuche

POST /api/session/login2    {"ticket": "…", "code": "123456", "client": "app"}  → wie oben, mit token
GET  /api/session/me                                                        → Benutzer, Firma, Rolle, demo, gesperrt
POST /api/session/passwort  {"alt","neu","client":"app"}                    → {ok, token}  (neuer Token!)
POST /api/session/ueberall-abmelden                                         → alle Tokens dieses Logins ungültig
```

`gesperrt: true` heißt: Firma gesperrt (z. B. nicht bezahlt) oder Demo abgelaufen. Die App zeigt dann nur einen Hinweis.

## Firmen (Mandanten)

Jeder Login gehört zu genau einer Firma. Der Server bestimmt die Firma immer selbst aus der Sitzung; es gibt keinen
Parameter, mit dem man eine andere Firma ansprechen könnte. Alle Daten (Belege, Bilder, Einstellungen, DATEV-Adressen,
Postfach, Kassenbuch-Schnittstellen, Protokolle) sind je Firma getrennt.

## Daten

```
GET    /api/db/:col?since=<seq>&limit=<n>   Änderungen seit seq (für Synchronisation)
GET    /api/db/:col/:id                      ein Dokument
PUT    /api/db/:col/:id                      anlegen/ersetzen
PATCH  /api/db/:col/:id                      Felder ändern
DELETE /api/db/:col/:id                      löschen
```
Sammlungen: `belege`, `bilder`, `karten`, `einstellungen`, `eingang`, `rechnungen`.

```
POST /api/files                 Datei hochladen (Bild/PDF) → {id}
GET  /_blob/:id                 Datei laden
POST /api/ai                    Bon auslesen (Bilder als Base64)
```

## Konto, Team, Einladungen

```
GET    /api/konto/team                    Team der eigenen Firma
POST   /api/konto/team                    Person anlegen (Inhaber) → Startpasswort
POST   /api/konto/einladungen             {"art":"team","email"?,"rolle"} → {"link"} (Inhaber)
GET    /api/einladung/info                Kopf x-einladung: <Schlüssel aus dem Link>
POST   /api/einladung/annehmen            {"token","firma","name","email","passwort","agb","client":"app"?}
```
Einladungslinks haben die Form `https://kassenbon.inhalto.de/einladung.html#<Schlüssel>`. Eine App kann den Link
als Universal Link / App Link abfangen und den Schlüssel selbst an `/api/einladung/annehmen` schicken.

Nur Betreiber: `/api/konto/kunden`, `/api/konto/demo`, `/api/konto/sicherung`.

## Demo-Firmen

`demo: true` in `/api/session/me`. Versand nach außen ist gesperrt (E-Mail, DATEV, Postfach, Kassenbuch-Schnittstelle),
der Server antwortet dann mit 403 und einem Hinweistext. Auslesen: höchstens 30 Belege im Monat.

## Für Apps wichtig

- Kein CORS nötig: native Apps schicken Anfragen direkt. Browser-Anfragen von fremden Seiten werden abgelehnt.
- Ohne `Origin`-Kopf gilt eine Anfrage als „nicht aus einem Browser“ und wird angenommen, wenn der Token stimmt.
- Kauf/Abo läuft nur über die Website (Stripe). Die App zeigt keinen Kauf-Knopf.
