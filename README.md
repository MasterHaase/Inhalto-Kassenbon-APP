# Inhalto Kassenbon-App

Kassenbelege scannen, mit Claude auslesen, prüfen und pro Monat für das Kassenbuch und DATEV Unternehmen online exportieren.

## Aufbau

- `public/`: die App (eine Seite). `shim.js` verbindet sie mit dem Server.
- `netlify/functions/`: Server-Funktionen
  - `session`: Anmelden, Abmelden, Schlüssel für den iPhone-Kurzbefehl
  - `db`: Belege, Karten und Einstellungen (Postgres über Netlify Database)
  - `files`: Belegbilder und PDFs (Netlify Blobs)
  - `ai`: Bon auslesen mit Claude
  - `upload`: Eingang für den iPhone-Kurzbefehl
- `netlify/database/migrations/`: Datenbankschema; wird beim Deploy automatisch angewendet
- `docs/API.md`: Schnittstelle für Apps (Anmeldung per Token, Firmen, Einladungen), Grundlage für die Store-App

## Mehrere Firmen (Kunden)

- Jede Firma hat eigene, getrennte Daten. Der Server leitet die Firma immer aus der Anmeldung ab.
- Betreiber (erster fester Login bzw. `SUPERADMINS`) verwaltet unter **Konto → Kunden**: Kunden anlegen,
  Einladungslinks für neue Firmen, Demo-Zugänge mit Beispielbelegen, Sperren, Datensicherung.
- Inhaber einer Firma laden ihr Team unter **Konto → Team** ein (Startpasswort oder Einladungslink).
- Demo-Firmen: Beispielbelege aus `netlify/lib/demo-belege.json` (neu erzeugen mit `python3 scripts/demo-belege.py`),
  kein Versand nach außen, höchstens 30 Auslesungen im Monat, laufen nach der gewählten Zeit ab.

## Umgebungsvariablen (in Netlify unter Project configuration → Environment variables)

| Name | Inhalt |
|---|---|
| `USER1_NAME`, `USER1_PASSWORD` | erster Login, z. B. `dirk` |
| `USER2_NAME`, `USER2_PASSWORD` | zweiter Login |
| `SESSION_SECRET` | zufälliger Wert, mindestens 32 Zeichen |
| `ANTHROPIC_API_KEY` | API-Schlüssel von console.anthropic.com |
| `AI_MODEL` (optional) | Standard `claude-opus-5-5` |
| `AI_EFFORT` (optional) | `low` (Standard), `medium` oder `high` |
| `IMPORT_TOKEN` (nur zur Datenübernahme) | danach wieder löschen |

Geheimwerte nie ins Repository schreiben.

## iPhone-Kurzbefehl

In der App auf „Kurzbefehl“ tippen und einen Schlüssel erzeugen. Der Kurzbefehl schickt die gescannte Datei per
`POST https://<domain>/api/upload` mit dem Kopf `Authorization: Bearer <Schlüssel>`.
