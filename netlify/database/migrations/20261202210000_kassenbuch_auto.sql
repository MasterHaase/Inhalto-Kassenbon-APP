-- Kassenbuch-Schnittstelle: automatisch täglich senden
ALTER TABLE kassenbuch_api ADD COLUMN IF NOT EXISTS modus TEXT NOT NULL DEFAULT 'manuell';   -- manuell | taeglich
ALTER TABLE kassenbuch_api ADD COLUMN IF NOT EXISTS stunde INTEGER NOT NULL DEFAULT 21;       -- Uhrzeit Europe/Berlin
ALTER TABLE kassenbuch_api ADD COLUMN IF NOT EXISTS gesendet JSONB NOT NULL DEFAULT '{}'::jsonb; -- Buchungs-ID -> Prüfsumme
ALTER TABLE kassenbuch_api ADD COLUMN IF NOT EXISTS auto_zuletzt TIMESTAMPTZ;
-- Aktueller Kassenbuch-Stand je Monat, von der App berechnet (nur geprüfte Belege)
CREATE TABLE IF NOT EXISTS kassenbuch_stand (
  tenant_id TEXT NOT NULL,
  monat TEXT NOT NULL,
  daten JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, monat)
);
