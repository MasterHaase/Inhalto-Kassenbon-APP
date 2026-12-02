-- Online-Kauf über Stripe: Startpasswort wird einmal auf der Danke-Seite angezeigt (verschlüsselt, danach gelöscht)
CREATE TABLE IF NOT EXISTS kauf (
  session_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id),
  user_id TEXT NOT NULL,
  email TEXT NOT NULL,
  pw_enc TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS tenants_stripe_sub ON tenants (stripe_subscription);
