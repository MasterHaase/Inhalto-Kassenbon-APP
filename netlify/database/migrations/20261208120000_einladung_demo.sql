-- Einladungslinks: neue Firma (tenant_id NULL) oder neue Person in einer bestehenden Firma
CREATE TABLE IF NOT EXISTS einladungen (
  token_hash   TEXT PRIMARY KEY,                 -- SHA-256 des Links, der Link selbst wird nicht gespeichert
  tenant_id    TEXT REFERENCES tenants(id),      -- NULL = Einladung für eine neue Firma
  firma        TEXT,                             -- Vorschlag Firmenname (neue Firma)
  email        TEXT,                             -- falls gesetzt: nur diese Adresse darf den Link nutzen
  rolle        TEXT NOT NULL DEFAULT 'inhaber',  -- inhaber | mitglied
  bezahlt_bis  DATE,                             -- neue Firma: bezahlt/freigeschaltet bis
  notiz        TEXT,
  created_by   TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at   TIMESTAMPTZ NOT NULL,
  used_at      TIMESTAMPTZ,
  used_by      TEXT
);
CREATE INDEX IF NOT EXISTS einladungen_tenant ON einladungen (tenant_id);

-- Demo-Firmen für Vorführungen: Beispielbelege, kein Versand nach außen, laufen automatisch ab
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS ablauf TIMESTAMPTZ;
