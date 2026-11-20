# Data Model: PME Onboarding Readiness (010)

**Feature**: `010-pme-onboarding-readiness` | **Date**: 2026-11-20 | **Database**: PostgreSQL 16 (`apps/api/migrations/`)

## 1. Existing Tables Extended

### 1.1 `workspaces` (Migration `023_pme_billing_agency_and_templates.sql`)
Estende a tabela existente `workspaces` para suportar hierarquia Agência (workspace pai) → Clientes PME (workspaces filhos isolados):

| Column | Type | Constraints | Purpose |
|---|---|---|---|
| `parent_workspace_id` | `uuid` | `NULL REFERENCES workspaces(id) ON DELETE RESTRICT` | Referência ao workspace pai quando provisionado por uma conta `AGENCY`. `NULL` para contas diretas ou workspace pai. |
| `account_type` | `text` | `NOT NULL DEFAULT 'PME' CHECK (account_type IN ('PME', 'AGENCY', 'ENTERPRISE'))` | Classificação comercial do workspace. |

**Validation & Invariants**:
- Um workspace filho (`parent_workspace_id IS NOT NULL`) NÃO pode ser pai de outro workspace (profundidade máxima = 1 nível, garantida por trigger/check de aplicação).
- `parent_workspace_id <> id`.

### 1.2 `tenant_billing_plans` (Migration `023_pme_billing_agency_and_templates.sql`)
Estende a tabela criada na migração `011_saas_monitor_architecture.sql` para suportar o modelo **pré-pago em R$**, planos PME (`STARTER`, `GROWTH`, `AGENCY`), integração **Stripe** (portada do `monitor`) e limites de agência/BYOK:

| Column | Type | Constraints | Purpose |
|---|---|---|---|
| `plan_tier` | `text` | `NOT NULL DEFAULT 'STARTER' CHECK (plan_tier IN ('STARTER', 'GROWTH', 'AGENCY', 'CUSTOM'))` | Nível do plano comercial PME. |
| `billing_mode` | `text` | `NOT NULL DEFAULT 'PREPAID' CHECK (billing_mode IN ('PREPAID', 'POSTPAID'))` | Modo de faturamento (PME sempre `PREPAID`). |
| `prepaid_extra_minutes` | `int` | `NOT NULL DEFAULT 0 CHECK (prepaid_extra_minutes >= 0)` | Saldo adicional de minutos avulsos comprados via recarga pré-paga Stripe. |
| `allocated_minutes_cap` | `int` | `NULL CHECK (allocated_minutes_cap IS NULL OR allocated_minutes_cap >= 0)` | Teto mensal de minutos atribuído pela Agência a um workspace filho (consumido do pool pai). |
| `max_concurrent_calls` | `int` | `NOT NULL DEFAULT 2 CHECK (max_concurrent_calls >= 1)` | Limite de chamadas simultâneas do plano (ex.: Starter=2, Growth=5, Agency=10+). |
| `byok_enabled` | `boolean` | `NOT NULL DEFAULT false` | Permite chaves próprias (OpenAI/ElevenLabs/SIP) em workspaces Agência/filhos selecionados. |
| `stripe_customer_id` | `text` | `NULL` | ID do cliente no Stripe (`cus_...`). |
| `stripe_subscription_id` | `text` | `NULL` | ID da assinatura recorrente no Stripe (`sub_...`). |
| `stripe_price_id` | `text` | `NULL` | Price ID BRL ativo no Stripe (`price_...`). |
| `subscription_status` | `text` | `NOT NULL DEFAULT 'ACTIVE' CHECK (subscription_status IN ('TRIAL', 'ACTIVE', 'PAST_DUE', 'PAUSED', 'CANCELED'))` | Estado sincronizado da assinatura Stripe. |
| `quota_paused_at` | `timestamptz` | `NULL` | Preenchido quando o saldo pré-pago atinge 100%, pausando novos disparos sem derrubar chamadas ativas. |
| `alert_80_sent_at` | `timestamptz` | `NULL` | Timestamp do último alerta de 80% no ciclo atual (evita spam de notificações). |
| `alert_100_sent_at` | `timestamptz` | `NULL` | Timestamp do último alerta de 100% no ciclo atual. |

### 1.3 `campaigns` (Migration `024_pme_campaigns_and_webhooks.sql`)
Estende `campaigns` com metadados leves de negócio para o Modo Básico e guardrails de horário/Speed-to-Lead:

| Column | Type | Constraints | Purpose |
|---|---|---|---|
| `pme_template_id` | `text` | `NULL` | ID do template PME usado (`CONFIRM_APPOINTMENT`, `QUALIFY_LEAD`, `FRIENDLY_COLLECTION`, `REACTIVATE_BASE`). |
| `pme_business_config` | `jsonb` | `NOT NULL DEFAULT '{}'::jsonb` | Campos amigáveis (`companyName`, `offerDetails`, `operatingHoursLabel`, `speedProfile`: `CALM` \| `BALANCED` \| `FAST`). |
| `allow_speed_to_lead_24h` | `boolean` | `NOT NULL DEFAULT false` | Opt-in explícito da PME para disparar leads de webhook fora da janela comercial padrão (`FR-010`). |
| `inbound_webhook_secret_hash` | `text` | `NULL` | Hash SHA-256 do segredo usado para autenticar `POST /api/v1/webhooks/campaigns/:campaignId/leads`. |
| `outbound_webhook_url` | `text` | `NULL` | URL de destino para payload pós-chamada / gatilho WhatsApp (n8n, Make, CRM). |
| `outbound_webhook_secret_enc` | `text` | `NULL` | Segredo para assinatura HMAC-SHA256 (`X-Voll-Signature`) dos webhooks de saída. |

---

## 2. New Tables

### 2.1 `billing_prepaid_recharges` (Migration `023_pme_billing_agency_and_templates.sql`)
Registra compras de recarga pré-paga de minutos via Stripe (espelhando o fluxo de recarga do projeto `monitor`):

| Column | Type | Constraints | Purpose |
|---|---|---|---|
| `id` | `uuid` | `PRIMARY KEY DEFAULT gen_random_uuid()` | Identificador da operação de recarga. |
| `workspace_id` | `uuid` | `NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE` | Workspace beneficiário (ou pai Agência). |
| `stripe_checkout_session_id` | `text` | `UNIQUE` | ID da Checkout Session do Stripe (`cs_...`). |
| `stripe_payment_intent_id` | `text` | `NULL` | ID do PaymentIntent (`pi_...`). |
| `amount_brl` | `numeric(12,2)` | `NOT NULL CHECK (amount_brl > 0)` | Valor pago em R$. |
| `minutes_granted` | `int` | `NOT NULL CHECK (minutes_granted > 0)` | Quantidade de minutos pré-pagos creditados. |
| `status` | `text` | `NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PAID', 'FAILED', 'EXPIRED', 'REFUNDED'))` | Estado do ciclo de vida do pagamento. |
| `credited_at` | `timestamptz` | `NULL` | Momento exato do crédito atômico em `tenant_billing_plans.prepaid_extra_minutes`. |
| `created_at` | `timestamptz` | `NOT NULL DEFAULT now()` | Timestamp de criação. |

**State Transitions**:
`PENDING` → `PAID` (credita `prepaid_extra_minutes` e limpa `quota_paused_at` atomicamente) | `FAILED` | `EXPIRED`; `PAID` → `REFUNDED` (estorno auditado).

### 2.2 `billing_stripe_events` (Migration `023_pme_billing_agency_and_templates.sql`)
Garante idempotência estrita no processamento de webhooks do Stripe (Princípio II):

| Column | Type | Constraints | Purpose |
|---|---|---|---|
| `stripe_event_id` | `text` | `PRIMARY KEY` | ID único do evento Stripe (`evt_...`). |
| `event_type` | `text` | `NOT NULL` | Tipo do evento (`checkout.session.completed`, `invoice.paid`, `customer.subscription.updated`, etc.). |
| `workspace_id` | `uuid` | `NULL REFERENCES workspaces(id) ON DELETE SET NULL` | Workspace associado ao evento. |
| `processed_at` | `timestamptz` | `NOT NULL DEFAULT now()` | Quando foi processado com sucesso. |
| `payload_summary` | `jsonb` | `NOT NULL DEFAULT '{}'::jsonb` | Metadados sanitizados (sem dados sensíveis de cartão). |

### 2.3 `public_demo_sessions` (Migration `025_public_webrtc_demo_sessions.sql`)
Controla rate limit por IP, teto diário global e duração máxima de 2 minutos da vitrine pública `/webrtc-demo` (`FR-005`):

| Column | Type | Constraints | Purpose |
|---|---|---|---|
| `id` | `uuid` | `PRIMARY KEY DEFAULT gen_random_uuid()` | ID da sessão demonstrativa (`callId` / correlação). |
| `ip_hash` | `text` | `NOT NULL` | SHA-256 do IP do visitante com salt de servidor (sem armazenar IP em texto puro). |
| `token_jti` | `text` | `NOT NULL UNIQUE` | Identificador único do token efêmero de uso único. |
| `niche_preset` | `text` | `NOT NULL DEFAULT 'CLINIC'` | Cenário demonstrado (`CLINIC`, `REAL_ESTATE`, `COLLECTION`, `REACTIVATION`). |
| `status` | `text` | `NOT NULL DEFAULT 'ISSUED' CHECK (status IN ('ISSUED', 'ACTIVE', 'ENDED', 'EXPIRED', 'BLOCKED_CAP'))` | Ciclo de vida da sessão. |
| `max_duration_sec` | `int` | `NOT NULL DEFAULT 120` | Duração máxima rígida (2 minutos). |
| `actual_duration_sec` | `int` | `NOT NULL DEFAULT 0` | Duração efetivamente consumida. |
| `started_at` | `timestamptz` | `NULL` | Início do áudio WebRTC. |
| `ended_at` | `timestamptz` | `NULL` | Encerramento da sessão. |
| `created_at` | `timestamptz` | `NOT NULL DEFAULT now()` | Criação do registro. |

**Indexes**:
- `pds_ip_created_idx ON public_demo_sessions (ip_hash, created_at DESC)` (rate limit 3 sessões/dia por IP).
- `pds_created_status_idx ON public_demo_sessions (created_at DESC, status)` (teto global diário).

---

## 3. Static / Shared Domain Entities (`packages/shared`)

### 3.1 `PmeTemplateDefinition` (em `packages/shared/src/pme-templates.ts`)
Catálogo imutável e tipado dos 4 templates prontos de PME (`FR-001`, `FR-002`):
- `CONFIRM_APPOINTMENT` ("Confirmar Consulta" — Clínicas médicas, odontológicas e estética)
- `QUALIFY_LEAD` ("Qualificar Lead" — Imobiliárias, concessionárias, seguros e cursos)
- `FRIENDLY_COLLECTION` ("Cobrança Amigável" — ISPs, academias, SaaS e contabilidades)
- `REACTIVATE_BASE` ("Reativar Base" — Clientes inativos em PMEs)

Cada entrada contém: `id`, `name`, `nicheLabel`, `tooltipDescription`, `defaultVoiceId`, `defaultSpeedProfile`, `systemPromptTemplate`, `requiredVariables` (`companyName`, `offerDetails`, `operatingHours`), `sampleCsvColumns`, e `whatsappFollowupTemplate`.

### 3.2 `PmeSpeedProfile`
Mapeamento no Modo Básico entre linguagem de negócio e parâmetros reais de discagem:
- `CALM`: 1 chamada simultânea (ou 40% do limite do plano, mín. 1)
- `BALANCED`: 60% do limite `max_concurrent_calls` do plano (mín. 1)
- `FAST`: 100% do limite `max_concurrent_calls` do plano

---

## 4. Entity Relationships Summary

```text
workspaces (Agency Parent, parent_workspace_id = NULL)
  ├── 1:1 tenant_billing_plans (pool pré-pago central + Stripe IDs)
  ├── 1:N billing_prepaid_recharges (recargas pré-pagas Stripe)
  └── 1:N workspaces (PME Child, parent_workspace_id = Agency.id)
            ├── 1:1 tenant_billing_plans (allocated_minutes_cap + byok_enabled)
            ├── 1:N campaigns (pme_template_id + inbound/outbound webhooks + calendar Procon/Anatel)
            └── 1:N tenant_billing_ledger (consumo real debitado do filho e agregado no pool pai)

public_demo_sessions (efêmera/pública, independente de workspace)
```
