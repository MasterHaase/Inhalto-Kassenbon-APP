-- Ablage „Meine Dateien“: vom Sprachassistenten oder per Hand erstellte Exporte (Dateien in Netlify Blobs, Store "ablage")
CREATE TABLE IF NOT EXISTS ablage (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  art TEXT NOT NULL,            -- z. B. kontextf, kbpdf, paket
  monat TEXT,                   -- Monat der Daten (YYYY-MM) oder NULL
  typ TEXT NOT NULL,            -- MIME-Typ
  groesse INTEGER NOT NULL DEFAULT 0,
  parts INTEGER NOT NULL DEFAULT 1,
  fertig BOOLEAN NOT NULL DEFAULT FALSE,
  anfrage TEXT,                 -- gesprochener/getippter Wunsch
  von TEXT,                     -- Benutzer
  gesendet_an TEXT,             -- zuletzt per Mail gesendet an
  gesendet_am TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ablage_tenant ON ablage (tenant_id, created_at DESC);
