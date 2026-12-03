-- Belegbilder der Kasse automatisch an die DATEV-Upload-Mailadresse senden
CREATE TABLE IF NOT EXISTS datev_versand (
  tenant_id TEXT PRIMARY KEY,
  email TEXT,                                 -- DATEV-Upload-Adresse (Belegtyp Kasse)
  modus TEXT NOT NULL DEFAULT 'aus',          -- aus | taeglich | manuell
  stunde INTEGER NOT NULL DEFAULT 21,
  ab_datum TEXT NOT NULL DEFAULT '2026-12-01',  -- nur Belege ab diesem Belegdatum
  offen BOOLEAN NOT NULL DEFAULT FALSE,       -- beim letzten Lauf blieb etwas übrig
  zuletzt TIMESTAMPTZ,
  letzter_status TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS datev_gesendet (
  tenant_id TEXT NOT NULL,
  beleg_id TEXT NOT NULL,
  email TEXT NOT NULL,
  datei TEXT,
  gesendet_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, beleg_id, email)
);
