-- Schnittstellen zu Kassenbuch-Programmen (je Firma), Schlüssel verschlüsselt
CREATE TABLE IF NOT EXISTS kassenbuch_api (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  typ TEXT NOT NULL DEFAULT 'webhook',
  url TEXT NOT NULL,
  auth_art TEXT NOT NULL DEFAULT 'keine',   -- keine | bearer | header | basic
  auth_name TEXT,                           -- Header-Name bzw. Benutzer (basic)
  secret_enc TEXT,                          -- Token / Header-Wert / Passwort, verschlüsselt
  secret_ende TEXT,                         -- letzte 4 Zeichen zur Anzeige
  aktiv BOOLEAN NOT NULL DEFAULT TRUE,
  zuletzt TIMESTAMPTZ,
  letzter_status TEXT,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS kassenbuch_api_tenant ON kassenbuch_api (tenant_id);
CREATE TABLE IF NOT EXISTS kassenbuch_log (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  api_id TEXT NOT NULL,
  uid TEXT,
  art TEXT NOT NULL,          -- test | senden
  monat TEXT,
  anzahl INTEGER,
  ok BOOLEAN NOT NULL,
  status TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
