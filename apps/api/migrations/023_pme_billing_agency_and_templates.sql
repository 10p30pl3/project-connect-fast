-- Voll Connect — Migração 023: Planos PME Pré-Pagos em R$, Stripe (portado monitor) e Hierarquia Agência

-- 1. Hierarquia Workspace Pai (Agência) -> Workspaces Filhos isolados (PME)
ALTER TABLE workspaces
  ADD COLUMN IF NOT EXISTS parent_workspace_id uuid NULL REFERENCES workspaces(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS account_type text NOT NULL DEFAULT 'PME'
    CHECK (account_type IN ('PME', 'AGENCY', 'ENTERPRISE'));

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'workspaces_parent_not_self_chk'
  ) THEN
    ALTER TABLE workspaces
      ADD CONSTRAINT workspaces_parent_not_self_chk CHECK (parent_workspace_id IS NULL OR parent_workspace_id <> id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS workspaces_parent_idx ON workspaces (parent_workspace_id) WHERE parent_workspace_id IS NOT NULL;

-- 2. Extensão de tenant_billing_plans para modelo Pré-Pago PME + Stripe + Limites de Agência/BYOK
ALTER TABLE tenant_billing_plans
  ADD COLUMN IF NOT EXISTS plan_tier text NOT NULL DEFAULT 'STARTER'
    CHECK (plan_tier IN ('STARTER', 'GROWTH', 'AGENCY', 'CUSTOM')),
  ADD COLUMN IF NOT EXISTS billing_mode text NOT NULL DEFAULT 'PREPAID'
    CHECK (billing_mode IN ('PREPAID', 'POSTPAID')),
  ADD COLUMN IF NOT EXISTS prepaid_extra_minutes int NOT NULL DEFAULT 0
    CHECK (prepaid_extra_minutes >= 0),
  ADD COLUMN IF NOT EXISTS allocated_minutes_cap int NULL
    CHECK (allocated_minutes_cap IS NULL OR allocated_minutes_cap >= 0),
  ADD COLUMN IF NOT EXISTS max_concurrent_calls int NOT NULL DEFAULT 2
    CHECK (max_concurrent_calls >= 1),
  ADD COLUMN IF NOT EXISTS byok_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS stripe_customer_id text NULL,
  ADD COLUMN IF NOT EXISTS stripe_subscription_id text NULL,
  ADD COLUMN IF NOT EXISTS stripe_price_id text NULL,
  ADD COLUMN IF NOT EXISTS subscription_status text NOT NULL DEFAULT 'ACTIVE'
    CHECK (subscription_status IN ('TRIAL', 'ACTIVE', 'PAST_DUE', 'PAUSED', 'CANCELED')),
  ADD COLUMN IF NOT EXISTS quota_paused_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS alert_80_sent_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS alert_100_sent_at timestamptz NULL;

CREATE INDEX IF NOT EXISTS tbp_stripe_customer_idx ON tenant_billing_plans (stripe_customer_id) WHERE stripe_customer_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS tbp_stripe_sub_idx ON tenant_billing_plans (stripe_subscription_id) WHERE stripe_subscription_id IS NOT NULL;

-- 3. Recargas pré-pagas de pacotes de minutos via Stripe
CREATE TABLE IF NOT EXISTS billing_prepaid_recharges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  stripe_checkout_session_id text UNIQUE,
  stripe_payment_intent_id text NULL,
  amount_brl numeric(12,2) NOT NULL CHECK (amount_brl > 0),
  minutes_granted int NOT NULL CHECK (minutes_granted > 0),
  status text NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'PAID', 'FAILED', 'EXPIRED', 'REFUNDED')),
  credited_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS bpr_ws_created_idx ON billing_prepaid_recharges (workspace_id, created_at DESC);

-- 4. Registro idempotente de eventos Stripe (Princípio II)
CREATE TABLE IF NOT EXISTS billing_stripe_events (
  stripe_event_id text PRIMARY KEY,
  event_type text NOT NULL,
  workspace_id uuid NULL REFERENCES workspaces(id) ON DELETE SET NULL,
  processed_at timestamptz NOT NULL DEFAULT now(),
  payload_summary jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS bse_ws_processed_idx ON billing_stripe_events (workspace_id, processed_at DESC);
