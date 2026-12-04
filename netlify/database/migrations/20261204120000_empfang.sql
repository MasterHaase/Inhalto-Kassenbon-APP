-- Empfangsadresse je Firma (Weg 2): Lieferanten und Portale schicken Rechnungen an <kennung>@belege.inhalto.de.
-- Brevo nimmt die Mails an (MX der Subdomain zeigt auf Brevo) und meldet sie per Webhook an /api/eingang/<geheimnis>.
CREATE TABLE IF NOT EXISTS empfang (
  tenant_id TEXT PRIMARY KEY REFERENCES tenants(id),
  kennung TEXT NOT NULL UNIQUE,                 -- Teil vor dem @, mit Zufallsteil (nicht erratbar)
  aktiv BOOLEAN NOT NULL DEFAULT TRUE,
  senden BOOLEAN NOT NULL DEFAULT FALSE,        -- gelesene Rechnungen an DATEV Rechnungseingang senden
  nur_absender TEXT NOT NULL DEFAULT '',        -- leer = alle; sonst nur diese Absender/Domains (eine je Zeile)
  laeuft_seit TIMESTAMPTZ,
  zuletzt TIMESTAMPTZ,
  letzter_status TEXT,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- jede eingegangene Mail einmal (Schlüssel = Hash der Message-ID); Anhänge werden im Hintergrund geladen
CREATE TABLE IF NOT EXISTS empfang_mail (
  tenant_id TEXT NOT NULL,
  msg_key TEXT NOT NULL,
  eingang TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  absender TEXT,
  betreff TEXT,
  status TEXT NOT NULL,                         -- neu | fehler | fertig | ohne_anhang | abgelehnt | spam | limit
  versuche INTEGER NOT NULL DEFAULT 0,
  anhaenge JSONB NOT NULL DEFAULT '[]'::jsonb,  -- [{name, typ, groesse, token}] bis zur Verarbeitung, danach ohne token
  belege INTEGER NOT NULL DEFAULT 0,
  info TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, msg_key)
);
CREATE INDEX IF NOT EXISTS empfang_mail_offen ON empfang_mail (tenant_id, status, eingang);
