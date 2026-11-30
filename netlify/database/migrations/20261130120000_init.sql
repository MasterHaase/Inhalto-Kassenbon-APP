-- Dokumente der App (Belege, Karten, Einstellungen, kleine Bilder) als JSON
CREATE SEQUENCE doc_seq;

CREATE TABLE docs (
  col         TEXT NOT NULL,
  id          TEXT NOT NULL,
  data        JSONB NOT NULL DEFAULT '{}'::jsonb,
  version     INTEGER NOT NULL DEFAULT 1,
  seq         BIGINT NOT NULL DEFAULT nextval('doc_seq'),
  deleted     BOOLEAN NOT NULL DEFAULT FALSE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by  TEXT,
  PRIMARY KEY (col, id)
);
CREATE INDEX docs_col_seq ON docs (col, seq);

-- Dateien (Belegbilder, Original-PDFs); der Inhalt liegt in Netlify Blobs
CREATE TABLE files (
  id          TEXT PRIMARY KEY,
  type        TEXT NOT NULL,
  size        BIGINT NOT NULL DEFAULT 0,
  parts       INTEGER NOT NULL DEFAULT 1,
  complete    BOOLEAN NOT NULL DEFAULT FALSE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by  TEXT
);

-- Persönliche Schlüssel für den iPhone-Kurzbefehl (nur der Hash wird gespeichert)
CREATE TABLE upload_tokens (
  token_hash  TEXT PRIMARY KEY,
  username    TEXT NOT NULL,
  label       TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used   TIMESTAMPTZ
);
