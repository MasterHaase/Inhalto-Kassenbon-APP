-- Kundenkonten: jede Firma (Mandant) hat ihre eigenen, getrennten Daten
CREATE TABLE tenants (
  id                   TEXT PRIMARY KEY,
  name                 TEXT NOT NULL,
  status               TEXT NOT NULL DEFAULT 'aktiv',      -- aktiv | gesperrt
  bezahlt_bis          DATE,
  stripe_customer      TEXT,
  stripe_subscription  TEXT,
  notiz                TEXT,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE users (
  id          TEXT PRIMARY KEY,
  tenant_id   TEXT NOT NULL REFERENCES tenants(id),
  email       TEXT NOT NULL UNIQUE,
  name        TEXT,
  pw_hash     TEXT NOT NULL,
  role        TEXT NOT NULL DEFAULT 'mitglied',            -- inhaber | mitglied
  disabled    BOOLEAN NOT NULL DEFAULT FALSE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_login  TIMESTAMPTZ
);
CREATE INDEX users_tenant ON users (tenant_id);

-- Verbrauch der Bon-Auslesung je Firma und Monat
CREATE TABLE usage (
  tenant_id      TEXT NOT NULL,
  monat          TEXT NOT NULL,                           -- YYYY-MM
  ai_calls       INTEGER NOT NULL DEFAULT 0,
  input_tokens   BIGINT NOT NULL DEFAULT 0,
  output_tokens  BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, monat)
);

-- Bestehende Daten gehören zur ersten Firma (Hotel)
INSERT INTO tenants (id, name) VALUES ('hotel', 'Hotel am Chiemsee');

ALTER TABLE docs ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'hotel';
ALTER TABLE docs DROP CONSTRAINT docs_pkey;
ALTER TABLE docs ADD PRIMARY KEY (tenant_id, col, id);
DROP INDEX docs_col_seq;
CREATE INDEX docs_tenant_col_seq ON docs (tenant_id, col, seq);
ALTER TABLE docs ALTER COLUMN tenant_id DROP DEFAULT;

ALTER TABLE files ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'hotel';
ALTER TABLE files ALTER COLUMN tenant_id DROP DEFAULT;
CREATE INDEX files_tenant ON files (tenant_id);

ALTER TABLE upload_tokens ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'hotel';
ALTER TABLE upload_tokens ALTER COLUMN tenant_id DROP DEFAULT;
