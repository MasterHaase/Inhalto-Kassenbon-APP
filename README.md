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
- `mobile/`: Store-App für iPhone und Android (Flutter), siehe `mobile/ANLEITUNG.md`; gebaut mit `codemagic.yaml`
- `netlify/database/migrations/`: Datenbankschema; wird beim Deploy automatisch angewendet

## Umgebungsvariablen (in Netlify unter Project configuration → Environment variables)

| Name | Inhalt |
|---|---|
| `USER1_NAME`, `USER1_PASSWORD` | erster Login, z. B. `dirk` |
| `USER2_NAME`, `USER2_PASSWORD` | zweiter Login |
| `SESSION_SECRET` | zufälliger Wert, mindestens 32 Zeichen |
| `ANTHROPIC_API_KEY` | API-Schlüssel von console.anthropic.com |
| `AI_MODEL` (optional) | Standard `claude-opus-5-5` |
| `AI_EFFORT` (optional) | `low` (Standard), `medium` oder `high` |
| `FCM_SERVICE_ACCOUNT` (optional) | Firebase-Dienstkonto (JSON oder Base64) für Mitteilungen an die Store-App |
| `IMPORT_TOKEN` (nur zur Datenübernahme) | danach wieder löschen |

Geheimwerte nie ins Repository schreiben.

## iPhone-Kurzbefehl

In der App auf „Kurzbefehl“ tippen und einen Schlüssel erzeugen. Der Kurzbefehl schickt die gescannte Datei per
`POST https://<domain>/api/upload` mit dem Kopf `Authorization: Bearer <Schlüssel>`.
