-- Zwei-Faktor-Anmeldung, Sperre nach Fehlversuchen, Abmelden aller Geräte
CREATE TABLE IF NOT EXISTS mfa (
  uid TEXT PRIMARY KEY,               -- Benutzer-ID oder "env:<name>"
  secret_enc TEXT NOT NULL,           -- TOTP-Geheimnis, verschlüsselt
  aktiv BOOLEAN NOT NULL DEFAULT FALSE,
  recovery JSONB NOT NULL DEFAULT '[]'::jsonb, -- SHA-256 der Wiederherstellungscodes
  last_step BIGINT NOT NULL DEFAULT 0,          -- gegen doppelte Verwendung eines Codes
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS login_fail (
  name TEXT PRIMARY KEY,
  n INTEGER NOT NULL DEFAULT 0,
  gesperrt_bis TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS session_ver (
  uid TEXT PRIMARY KEY,
  ver INTEGER NOT NULL DEFAULT 0
);
-- Gelöschte Dateien 30 Tage aufbewahren (Papierkorb)
ALTER TABLE files ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
-- Umzug der Dateien nach Frankfurt (eu-central-1): erledigt-Markierung
ALTER TABLE files ADD COLUMN IF NOT EXISTS in_eu BOOLEAN NOT NULL DEFAULT FALSE;
-- Protokoll der Sicherungen
CREATE TABLE IF NOT EXISTS sicherung_log (
  id BIGSERIAL PRIMARY KEY,
  start TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ende TIMESTAMPTZ,
  ok BOOLEAN,
  info TEXT
);
