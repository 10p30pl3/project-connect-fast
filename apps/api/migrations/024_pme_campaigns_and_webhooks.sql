-- Voll Connect — Migração 024: Metadados PME, Speed-to-Lead e Webhooks Pós-Chamada em campaigns

ALTER TABLE campaigns
  ADD COLUMN IF NOT EXISTS pme_template_id text NULL,
  ADD COLUMN IF NOT EXISTS pme_business_config jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS allow_speed_to_lead_24h boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS inbound_webhook_secret_hash text NULL,
  ADD COLUMN IF NOT EXISTS outbound_webhook_url text NULL,
  ADD COLUMN IF NOT EXISTS outbound_webhook_secret_enc text NULL;

CREATE INDEX IF NOT EXISTS campaigns_pme_template_idx
  ON campaigns (workspace_id, pme_template_id)
  WHERE pme_template_id IS NOT NULL;
