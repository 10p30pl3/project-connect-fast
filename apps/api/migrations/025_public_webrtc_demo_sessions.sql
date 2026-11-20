-- Voll Connect — Migração 025: Sessões Públicas da Vitrine WebRTC (/webrtc-demo)

CREATE TABLE IF NOT EXISTS public_demo_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ip_hash text NOT NULL,
  token_jti text NOT NULL UNIQUE,
  niche_preset text NOT NULL DEFAULT 'CLINIC',
  status text NOT NULL DEFAULT 'ISSUED'
    CHECK (status IN ('ISSUED', 'ACTIVE', 'ENDED', 'EXPIRED', 'BLOCKED_CAP')),
  max_duration_sec int NOT NULL DEFAULT 120,
  actual_duration_sec int NOT NULL DEFAULT 0,
  started_at timestamptz NULL,
  ended_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS pds_ip_created_idx ON public_demo_sessions (ip_hash, created_at DESC);
CREATE INDEX IF NOT EXISTS pds_created_status_idx ON public_demo_sessions (created_at DESC, status);
