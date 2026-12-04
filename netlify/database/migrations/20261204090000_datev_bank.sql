-- Karten- und Bankbelege (keine Kasse) an die DATEV-Upload-Adresse Rechnungseingang
ALTER TABLE datev_versand ADD COLUMN IF NOT EXISTS bank_email TEXT;   -- DATEV-Upload-Adresse Rechnungseingang
ALTER TABLE datev_versand ADD COLUMN IF NOT EXISTS bank_ab TEXT;      -- nur Belege ab diesem Belegdatum
