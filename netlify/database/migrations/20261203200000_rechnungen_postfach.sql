-- Lieferantenrechnungen aus dem Postfach (Microsoft 365) holen, vorkontieren und an DATEV senden
CREATE TABLE IF NOT EXISTS postfach (
  tenant_id TEXT PRIMARY KEY,
  anbieter TEXT NOT NULL DEFAULT 'microsoft',
  konto TEXT,                                   -- angemeldetes Microsoft-Konto
  mailbox TEXT,                                 -- zu lesendes Postfach (z. B. geteiltes Postfach buchhaltung@)
  refresh_enc TEXT,                             -- Anmeldeschlüssel, verschlüsselt (AES-256-GCM)
  ordner TEXT NOT NULL DEFAULT 'Posteingang, Bearbeitet',
  import_ab TEXT NOT NULL DEFAULT '2026-09-01', -- nur Mails ab diesem Tag
  senden_ab TIMESTAMPTZ,                        -- ab hier sendet die App neue Rechnungen an DATEV (leer = aus)
  datev_email TEXT,                             -- DATEV-Upload-Adresse Rechnungseingang
  modus TEXT NOT NULL DEFAULT 'auto',           -- auto | pruefen
  ausschluss TEXT NOT NULL DEFAULT '',          -- Absender, die nie an DATEV gehen (eine je Zeile)
  stand JSONB NOT NULL DEFAULT '{}'::jsonb,     -- je Ordner: bis wann gelesen
  laeuft_seit TIMESTAMPTZ,
  zuletzt TIMESTAMPTZ,
  letzter_status TEXT,
  fehler TEXT,
  created_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- verarbeitete Mails (Schlüssel = Hash der Internet-Message-ID, bleibt beim Verschieben gleich)
CREATE TABLE IF NOT EXISTS postfach_mail (
  tenant_id TEXT NOT NULL,
  msg_key TEXT NOT NULL,
  eingang TIMESTAMPTZ,
  absender TEXT,
  status TEXT NOT NULL,                         -- fertig | fehler
  versuche INTEGER NOT NULL DEFAULT 0,
  info TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, msg_key)
);
-- jede Anhang-Datei nur einmal (Inhalt gleich = Duplikat)
CREATE TABLE IF NOT EXISTS postfach_datei (
  tenant_id TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  beleg_id TEXT,
  art TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, sha256)
);
-- Anmeldung bei Microsoft: einmaliger Prüfwert (10 Minuten gültig)
CREATE TABLE IF NOT EXISTS oauth_state (
  state_hash TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  uid TEXT NOT NULL,
  verifier_enc TEXT NOT NULL,
  mailbox TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- Versand-Protokoll: jeder Beleg, der an DATEV ging (Kasse und Rechnungen), mit Zeit, Adresse und Ergebnis
CREATE TABLE IF NOT EXISTS versand_log (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  beleg_id TEXT,
  art TEXT NOT NULL,                            -- kasse | rechnung
  an TEXT NOT NULL,
  datei TEXT,
  ok BOOLEAN NOT NULL,
  info TEXT,
  belegdatum TEXT,
  name TEXT,
  betrag NUMERIC(12,2),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS versand_log_t ON versand_log (tenant_id, created_at);
-- bisherige Kasse-Sendungen übernehmen
INSERT INTO versand_log (tenant_id, beleg_id, art, an, datei, ok, info, created_at)
  SELECT tenant_id, beleg_id, 'kasse', email, datei, TRUE, 'gesendet', gesendet_at FROM datev_gesendet;
