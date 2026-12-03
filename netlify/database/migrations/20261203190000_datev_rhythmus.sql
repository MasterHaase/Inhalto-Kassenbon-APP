-- DATEV-Upload: auch wöchentlich (Wochentag) und monatlich (Tag im Monat)
ALTER TABLE datev_versand ADD COLUMN IF NOT EXISTS wochentag INTEGER NOT NULL DEFAULT 1;  -- 1 = Montag … 7 = Sonntag
ALTER TABLE datev_versand ADD COLUMN IF NOT EXISTS monatstag INTEGER NOT NULL DEFAULT 1;  -- 1 … 28
