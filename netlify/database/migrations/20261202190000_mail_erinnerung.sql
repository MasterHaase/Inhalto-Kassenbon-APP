-- E-Mail-Versand, Erinnerungen und Pop-up-Mitteilungen (Web Push)
CREATE TABLE IF NOT EXISTS erinnerung (
  uid TEXT PRIMARY KEY,                    -- Benutzer-ID oder "env:<name>"
  tenant_id TEXT NOT NULL,
  aktiv BOOLEAN NOT NULL DEFAULT FALSE,
  rhythmus TEXT NOT NULL DEFAULT 'taeglich',  -- taeglich | woechentlich
  wochentag INTEGER NOT NULL DEFAULT 1,       -- 1 = Montag … 7 = Sonntag
  stunde INTEGER NOT NULL DEFAULT 18,         -- Uhrzeit (Europe/Berlin)
  email TEXT,                              -- leer = keine E-Mail
  push BOOLEAN NOT NULL DEFAULT FALSE,
  zuletzt TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS push_abo (
  endpoint TEXT PRIMARY KEY,
  uid TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  geraet TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS push_abo_uid ON push_abo (uid);
-- Schlüssel, die die App selbst erzeugt (z. B. VAPID für Web Push), verschlüsselt
CREATE TABLE IF NOT EXISTS app_geheim (
  name TEXT PRIMARY KEY,
  wert_enc TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- Versandprotokoll (Begrenzung je Firma und Tag)
CREATE TABLE IF NOT EXISTS mail_log (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  uid TEXT,
  art TEXT NOT NULL,
  an TEXT NOT NULL,
  ok BOOLEAN NOT NULL,
  info TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS mail_log_tenant ON mail_log (tenant_id, created_at);
