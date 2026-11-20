# Tasks: PME Onboarding Readiness & Simplification (Voll Connect para PME)

**Input**: Design documents from `specs/010-pme-onboarding-readiness/`  
**Prerequisites**: `plan.md`, `spec.md`, `research.md`, `data-model.md`, `contracts/api-contracts.md`, `quickstart.md`

**Organization**: Tasks are grouped by user story in priority order (P1 → P2 → P3) so each increment can be implemented, tested, and deployed independently.

## Format: `[ID] [P?] [Story] Description`

- **[P]**: Can run in parallel (different files, no dependencies on incomplete tasks)
- **[Story]**: User story label (`[US1]`–`[US5]`), used exclusively in User Story phases
- Every task includes exact repository-relative file paths and verbatim constraints from `data-model.md` / `contracts/api-contracts.md`

---

## Phase 1: Setup (Shared Infrastructure)

**Purpose**: Install required dependencies and document environment variables before database and contract work.

- [X] T001 Add `stripe` SDK dependency to `apps/api/package.json` (matching the Stripe API version and usage pattern from `../monitor/backend/services/stripeService.js`)
- [X] T002 [P] Document new PME, Public WebRTC Demo, and Stripe BRL environment variables (`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_STARTER_BRL_ID`, `STRIPE_PRICE_GROWTH_BRL_ID`, `STRIPE_PRICE_AGENCY_BRL_ID`, `PUBLIC_DEMO_DAILY_GLOBAL_CAP`, `PUBLIC_DEMO_IP_DAILY_LIMIT`, `PUBLIC_DEMO_MAX_DURATION_SEC`, `TURNSTILE_SECRET_KEY`, `PUBLIC_DEMO_TOKEN_SECRET`) in `.env.example`

---

## Phase 2: Foundational (Blocking Prerequisites)

**Purpose**: Shared Zod contracts (`packages/shared`), PostgreSQL 16 migrations (`023`–`025`), and the default Brazil business-hours helper that unblock all 5 user stories.

**⚠️ CRITICAL**: Complete this phase before starting any User Story phase.

- [X] T003 Create PME domain schemas, enums, and static template catalog (`PME_CAMPAIGN_TEMPLATES` with `CONFIRM_APPOINTMENT`, `QUALIFY_LEAD`, `FRIENDLY_COLLECTION`, `REACTIVATE_BASE`; `PmeSpeedProfile`: `CALM | BALANCED | FAST`; `PmeQuickStartRequestSchema`, `PmeQuickStartResponseSchema`, `PublicDemoSessionRequestSchema`, `PublicDemoSessionResponseSchema`, `SpeedToLeadWebhookRequestSchema`, `PmeCallCompletedWebhookPayloadSchema`, `PmeBillingSummarySchema`, `AgencyCreateWorkspaceSchema`) in `packages/shared/src/pme-templates.ts`
- [X] T004 Re-export all PME schemas and types from `packages/shared/src/index.ts` and regenerate shared JSON schemas via `npm run contracts`
- [X] T005 [P] Create PostgreSQL migration `apps/api/migrations/023_pme_billing_agency_and_templates.sql` adding: `workspaces.parent_workspace_id uuid NULL REFERENCES workspaces(id) ON DELETE RESTRICT` (with `CHECK (parent_workspace_id <> id)`), `workspaces.account_type text NOT NULL DEFAULT 'PME' CHECK (account_type IN ('PME', 'AGENCY', 'ENTERPRISE'))`; `tenant_billing_plans` columns (`plan_tier text NOT NULL DEFAULT 'STARTER' CHECK (plan_tier IN ('STARTER', 'GROWTH', 'AGENCY', 'CUSTOM'))`, `billing_mode text NOT NULL DEFAULT 'PREPAID' CHECK (billing_mode IN ('PREPAID', 'POSTPAID'))`, `prepaid_extra_minutes int NOT NULL DEFAULT 0 CHECK (prepaid_extra_minutes >= 0)`, `allocated_minutes_cap int NULL CHECK (allocated_minutes_cap IS NULL OR allocated_minutes_cap >= 0)`, `max_concurrent_calls int NOT NULL DEFAULT 2 CHECK (max_concurrent_calls >= 1)`, `byok_enabled boolean NOT NULL DEFAULT false`, `stripe_customer_id text NULL`, `stripe_subscription_id text NULL`, `stripe_price_id text NULL`, `subscription_status text NOT NULL DEFAULT 'ACTIVE' CHECK (subscription_status IN ('TRIAL', 'ACTIVE', 'PAST_DUE', 'PAUSED', 'CANCELED'))`, `quota_paused_at timestamptz NULL`, `alert_80_sent_at timestamptz NULL`, `alert_100_sent_at timestamptz NULL`); table `billing_prepaid_recharges` (`id`, `workspace_id`, `stripe_checkout_session_id UNIQUE`, `stripe_payment_intent_id`, `amount_brl numeric(12,2) NOT NULL CHECK (amount_brl > 0)`, `minutes_granted int NOT NULL CHECK (minutes_granted > 0)`, `status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PAID', 'FAILED', 'EXPIRED', 'REFUNDED'))`, `credited_at`, `created_at`); and table `billing_stripe_events` (`stripe_event_id PRIMARY KEY`, `event_type NOT NULL`, `workspace_id`, `processed_at`, `payload_summary jsonb NOT NULL DEFAULT '{}'::jsonb`)
- [X] T006 [P] Create PostgreSQL migration `apps/api/migrations/024_pme_campaigns_and_webhooks.sql` adding `campaigns` columns: `pme_template_id text NULL`, `pme_business_config jsonb NOT NULL DEFAULT '{}'::jsonb`, `allow_speed_to_lead_24h boolean NOT NULL DEFAULT false`, `inbound_webhook_secret_hash text NULL`, `outbound_webhook_url text NULL`, `outbound_webhook_secret_enc text NULL`
- [X] T007 [P] Create PostgreSQL migration `apps/api/migrations/025_public_webrtc_demo_sessions.sql` creating table `public_demo_sessions` (`id uuid PRIMARY KEY DEFAULT gen_random_uuid()`, `ip_hash text NOT NULL`, `token_jti text NOT NULL UNIQUE`, `niche_preset text NOT NULL DEFAULT 'CLINIC'`, `status text NOT NULL DEFAULT 'ISSUED' CHECK (status IN ('ISSUED', 'ACTIVE', 'ENDED', 'EXPIRED', 'BLOCKED_CAP'))`, `max_duration_sec int NOT NULL DEFAULT 120`, `actual_duration_sec int NOT NULL DEFAULT 0`, `started_at timestamptz NULL`, `ended_at timestamptz NULL`, `created_at timestamptz NOT NULL DEFAULT now()`) with indexes `pds_ip_created_idx (ip_hash, created_at DESC)` and `pds_created_status_idx (created_at DESC, status)`
- [X] T008 Export default Brazil PME business-hours calendar helper `DEFAULT_PME_BR_CALENDAR` (`timezone: 'America/Sao_Paulo'`, windows Mon–Fri `08:00`–`20:00`, Sat `08:00`–`14:00`, Sun blocked) and `resolvePmeDispatchSchedule(calendar, now, allow24h)` in `apps/api/src/engine/calendar.ts`

**Checkpoint**: Migrations `023`–`025`, shared Zod contracts, and default Brazil business-hours helper ready — user story phases can now proceed in parallel.

---

## Phase 3: User Story 1 - Onboarding Guiado em 10 Minutos com Templates Prontos de PME (Priority: P1) 🎯 MVP

**Goal**: Allow a PME user in Basic Mode to pick 1 of 4 business templates, fill only business details + upload CSV (auto-sanitized to `+55` E.164), and launch a campaign automatically bound to `GLOBAL_DEFAULT` trunk and Procon/Anatel business hours in under 10 minutes.

**Independent Test**: Log in with a PME workspace in Basic Mode, open New Campaign, pick "Confirmar Consulta", fill company name/offer/hours, upload a 5-row CSV with unformatted Brazilian phones, submit, and verify campaign + voice agent + sanitized contact list + `GLOBAL_DEFAULT` trunk assignment are created without showing any SIP/API screen.

### Implementation for User Story 1

- [X] T009 [P] [US1] Implement Brazilian phone sanitization utility (`sanitizeBrPhoneToE164`, handling missing `+55`, parentheses, spaces, dashes, and reporting invalid numbers) in `apps/api/src/lib/phone-br.ts`
- [X] T010 [US1] Implement PME templates and idempotent quick-start routes (`GET /api/v1/pme/templates` and `POST /api/v1/pme/campaigns/quick-start` creating voice agent from template prompt, sanitized contact list, default `DEFAULT_PME_BR_CALENDAR`, `GLOBAL_DEFAULT` trunk binding, and generating `inboundWebhookSecret`) in `apps/api/src/modules/pme.ts`
- [X] T011 [US1] Register `pme` routes plugin in `apps/api/src/app.ts`
- [X] T012 [P] [US1] Add typed API client helpers (`getPmeTemplates`, `quickStartPmeCampaign`) in `apps/web/src/lib/api.ts`
- [X] T013 [US1] Update Basic Mode wizard flow in `apps/web/src/pages/NewCampaign.tsx` to render the 4 compact PME template cards (`Confirmar Consulta`, `Qualificar Lead`, `Cobrança Amigável`, `Reativar Base`) with descriptions strictly inside `<InfoTooltip />` (Constitution Principle IV), business-only fields (`companyName`, `offerDetails`, `operatingHoursLabel`, `speedProfile`), client-side CSV preview/validation feedback, and silent `GLOBAL_DEFAULT` submission via `quickStartPmeCampaign`

**Checkpoint**: User Story 1 (MVP) is independently functional and verifiable (<10 min Time-to-First-Call with zero SIP/API setup).

---

## Phase 4: User Story 2 - Linguagem 100% de Negócio no Modo Básico (Priority: P1)

**Goal**: Eliminate 100% of telecom/engineering jargon (`Tronco SIP`, `Trunk`, `Proxy`, `SDP`, `Mailing`, `Multiplicador`, `Reconciliação`) across all Basic Mode screens while keeping Advanced Mode intact and respecting Principle IV (high-density UI, tooltip-only guidance, pt-BR).

**Independent Test**: Switch to Basic Mode and traverse Overview, Campaigns, New Campaign, Contact Lists, Phone Line, and Billing; assert zero visible occurrences of prohibited telecom terms while Advanced Mode retains original technical labels.

### Implementation for User Story 2

- [X] T014 [P] [US2] Create canonical Basic Mode business terminology dictionary and helper (`tBasic(key, mode)`, mapping `Tronco SIP` → `Linha Telefônica`, `Mailing` → `Lista de Contatos`, `Multiplicador / Concorrência` → `Velocidade de Disparo`, `Reconciliação` → `Pendentes de Confirmação`, `Trunk Fallback` → `Reagendamento automático`) in `apps/web/src/lib/basic-terminology.ts`
- [X] T015 [P] [US2] Update Basic Mode labels, navigation descriptions, and tooltips in `apps/web/src/lib/experience-mode.tsx` and main navigation layout (`apps/web/src/App.tsx` or sidebar component) to replace `Mailings` and `Telefonia / Troncos` with `Listas de Contatos` and `Linha Telefônica` when `mode === 'basic'`
- [X] T016 [P] [US2] Apply `basic-terminology.ts` across `apps/web/src/pages/Mailings.tsx` and `apps/web/src/pages/Campaigns.tsx` (replacing `Mailing`, `Multiplicador`, `Reconciliação`, and status badges in Basic Mode while preserving Advanced Mode)
- [X] T017 [P] [US2] Apply `basic-terminology.ts` across `apps/web/src/pages/Channels.tsx`, `apps/web/src/pages/Telephony.tsx`, and `apps/web/src/pages/Overview.tsx` (showing simple `"Pronto para ligar"` line status in Basic Mode and hiding SIP proxy/SDP details)
- [X] T018 [US2] Audit and clean any remaining technical terms or inline explanatory paragraphs (moving guidance into `<InfoTooltip />`) in `apps/web/src/pages/CampaignDetail.tsx` and `apps/web/src/pages/NewCampaign.tsx` when `mode === 'basic'`

**Checkpoint**: User Stories 1 and 2 work together; 100% of Basic Mode screens satisfy `SC-002` and Constitution Principle IV.

---

## Phase 5: User Story 3 - Vitrine Interativa de Venda com Demo WebRTC na Landing Page (Priority: P2)

**Goal**: Expose a 1-click anonymous public WebRTC voice demo on `/webrtc-demo` backed by short-lived ephemeral tokens, strict IP rate limiting (3/day), optional Turnstile check, hard 120s duration cap, global daily cap with recorded audio fallback, and post-call signup CTA.

**Independent Test**: Open `/webrtc-demo` in an incognito browser without login, click to talk, verify live audio connects in <3s with a 120s timer and post-call CTA, verify 4th attempt returns `429 DEMO_IP_LIMIT_REACHED`, and verify `PUBLIC_DEMO_DAILY_GLOBAL_CAP=0` returns `FALLBACK_AUDIO`.

### Implementation for User Story 3

- [X] T019 [P] [US3] Implement public demo session service (`issueDemoSession`, `verifyEphemeralDemoToken`, `markDemoSessionEnded`, SHA-256 IP hashing with server salt, 3/day per-IP limit, optional Cloudflare Turnstile verification, and global daily cap check) in `apps/api/src/services/public-demo.ts`
- [X] T020 [US3] Implement public demo HTTP route (`POST /api/public/webrtc/demo-session`) and enforce ephemeral token validation + `maxDurationSec=120` forwarding on the public WebRTC proxy route in `apps/api/src/modules/public-demo.ts` and register in `apps/api/src/app.ts`
- [X] T021 [P] [US3] Enforce deterministic `maxDurationSec` termination (default 120s for public demo sessions) and immediate media/AI WebSocket resource release in `apps/voice-gateway` WebRTC session handler (Constitution Principle VI)
- [X] T022 [US3] Upgrade `apps/web/src/pages/WebRtcDemo.tsx` to request `POST /api/public/webrtc/demo-session` on 1-click start, pass `ephemeralToken` to `VollVoiceWidget`, show live countdown timer (2:00), handle `FALLBACK_AUDIO` player mode and `429` limit state, and display post-call CTA for free trial/plan selection

**Checkpoint**: Public `/webrtc-demo` showcase is live, abuse-protected, and compliant with Constitution Principles V and VI.

---

## Phase 6: User Story 4 - Integrações Plug-and-Play para Ferramentas PME (CRM, WhatsApp e Planilhas) (Priority: P2)

**Goal**: Deliver authenticated Speed-to-Lead inbound webhook (<1 min dispatch inside business hours, auto-queued to next window outside hours unless 24h opt-in is enabled), signed post-call/WhatsApp outbound webhook (<5s SLA), and copyable n8n/Make/CRM integration recipes in Basic Mode.

**Independent Test**: POST a lead to `/api/v1/webhooks/campaigns/:campaignId/leads` inside and outside business hours to verify `IMMEDIATE` vs `QUEUED_NEXT_WINDOW`; complete a call and verify signed `pme.call.completed` payload with `whatsappFollowup` arrives at target webhook in <5s.

### Implementation for User Story 4

- [X] T023 [P] [US4] Implement authenticated inbound Speed-to-Lead webhook route (`POST /api/v1/webhooks/campaigns/:campaignId/leads` validating `X-Voll-Webhook-Secret` against `campaigns.inbound_webhook_secret_hash`, idempotency by `(campaignId, phone, externalLeadId)`, phone sanitization, and `resolvePmeDispatchSchedule` using `DEFAULT_PME_BR_CALENDAR` + `allow_speed_to_lead_24h`) in `apps/api/src/modules/pme-webhooks.ts` and register in `apps/api/src/app.ts`
- [X] T024 [US4] Extend call completion handler in `apps/api/src/engine/results.ts` to enqueue `PmeCallCompletedWebhookPayload` (summary, outcome status, transcript URL, `whatsappFollowup` suggested message) into the idempotent outbox signed with HMAC-SHA256 (`X-Voll-Signature`) whenever `campaigns.outbound_webhook_url` is configured (fail-open, <5s target)
- [X] T025 [P] [US4] Create copyable webhook/n8n/Make integration recipes dataset (RD Station, Kommo, Pipedrive, Bitrix24, HubSpot, Google Sheets, and WhatsApp Evolution/Z-API/Cloud API) in `apps/web/src/lib/pme-recipes.ts`
- [X] T026 [US4] Build compact integration recipes & webhook configuration component (copy Speed-to-Lead URL/secret, configure outbound webhook URL, toggle optional Speed-to-Lead 24h with `<InfoTooltip />` warning, copy JSON/n8n/Make recipes) in `apps/web/src/components/PmeIntegrationRecipes.tsx` and mount it in `apps/web/src/pages/CampaignDetail.tsx`

**Checkpoint**: Speed-to-Lead, Procon/Anatel scheduling guardrails, post-call WhatsApp webhook, and CRM recipes are independently verifiable.

---

## Phase 7: User Story 5 - Planos Pré-Pagos em R$ (Stripe Portado do `monitor`) e Isolamento Multi-Tenant para Agências (Priority: P3)

**Goal**: Port Stripe BRL subscription & prepaid recharge infrastructure from `../monitor`, enforce prepaid minute quotas with 80%/100% alerts and automatic pause of new calls (without dropping active calls), and enable Agency parent workspaces to provision/manage isolated PME child workspaces with per-client caps and optional BYOK.

**Independent Test**: Trigger 80% and 100% minute consumption to verify alerts and `QUOTA_EXCEEDED` pause on new reservations; complete a Stripe prepaid recharge webhook (and replay it) to verify atomic idempotent crediting and unpause; create an Agency child workspace with `allocatedMinutesCap=400` and verify isolated scoping + parent pool enforcement.

### Implementation for User Story 5

- [X] T027 [P] [US5] Port and type Stripe billing service (`createOrUpdateCustomer`, `resolveStripePriceId`, `getMinRechargeAmount`, `toStripeCents`, `createSubscriptionSession`, `createRechargeSession`, `retrieveCheckoutSession`, `listCustomerInvoices`, `verifyWebhookSignature`) adapted from `../monitor/backend/services/stripeService.js` into `apps/api/src/services/stripe-billing.ts`
- [X] T028 [P] [US5] Implement prepaid minute quota & Agency parent-pool evaluator (`evaluateWorkspaceQuota`, `recordQuotaAlertsAndPause`, `creditPrepaidRechargeAtomic` checking both child `allocated_minutes_cap` and parent workspace pool `monthly_included_minutes + prepaid_extra_minutes - used_minutes`) in `apps/api/src/services/pme-quota.ts`
- [X] T029 [US5] Integrate `evaluateWorkspaceQuota` into the call reservation engine in `apps/api/src/engine/reserve.ts` so new reservations return `QUOTA_EXCEEDED` and set `quota_paused_at` when prepaid balance reaches 100%, without terminating active calls in progress
- [X] T030 [US5] Extend `apps/api/src/modules/billing.ts` with `GET /api/v1/billing/pme/summary`, `POST /api/v1/billing/stripe/checkout-subscription`, `POST /api/v1/billing/stripe/checkout-recharge` (using `idempotencyGuard`), and raw-body `POST /api/v1/billing/stripe/webhook` (idempotent via `billing_stripe_events`, updating `billing_prepaid_recharges`, `tenant_billing_plans`, and clearing `quota_paused_at`)
- [X] T031 [US5] Implement Agency multi-tenant management routes (`GET /api/v1/agency/workspaces`, `POST /api/v1/agency/workspaces`, `PATCH /api/v1/agency/workspaces/:childId` enforcing `account_type = 'AGENCY'`, depth <= 1, `allocatedMinutesCap`, `maxConcurrentCalls`, `byokEnabled`, and `user_workspaces` access) in `apps/api/src/modules/agency.ts` and register in `apps/api/src/app.ts`
- [X] T032 [P] [US5] Add typed API client helpers for PME billing summary, Stripe subscription/recharge checkout, and Agency workspace management in `apps/web/src/lib/api.ts`
- [X] T033 [US5] Update `apps/web/src/pages/Billing.tsx` to display the PME prepaid BRL dashboard (plan tier badge, remaining minutes progress bar, 80%/100% alert banners, 1-click Stripe subscription upgrade & prepaid minute-pack recharge buttons, invoice list, and Agency child-workspace management panel with quota allocation & BYOK toggle)

**Checkpoint**: Full prepaid BRL Stripe billing, quota enforcement, and Agency parent-child multi-tenancy are operational.

---

## Phase 8: Polish & Cross-Cutting Concerns

**Purpose**: End-to-end verification, quality gates from Constitution, and documentation alignment.

- [X] T034 [P] Add automated integration and unit tests covering PME quick-start + BR phone sanitization, Speed-to-Lead + Brazil business-hours queuing, public demo rate limit/fallback, prepaid quota pause + idempotent Stripe webhook replay, and Agency parent-child pool isolation in `apps/api/src/__tests__/pme-onboarding.test.ts`
- [X] T035 [P] Update `README.md` and `agentes.md` to document the PME Basic Mode workflow, 4 templates, `/webrtc-demo` public showcase, Speed-to-Lead/WhatsApp webhooks, Stripe prepaid billing, and Agency multi-tenant hierarchy
- [ ] T036 Run full Constitution quality gates (`npm run contracts`, `npm run typecheck`, `npm run check:gateway`, `npm run build`, `npm test`) and execute all 5 validation scenarios in `specs/010-pme-onboarding-readiness/quickstart.md`

---

## Dependencies & Execution Order

### Phase Dependencies
- **Phase 1 (Setup)**: No dependencies — start immediately.
- **Phase 2 (Foundational)**: Depends on Phase 1 — **BLOCKS** all User Story phases (`US1`–`US5`).
- **Phase 3 (US1 - P1)**, **Phase 4 (US2 - P1)**, **Phase 5 (US3 - P2)**, **Phase 6 (US4 - P2)**, **Phase 7 (US5 - P3)**: All depend on Phase 2 completion; they can run in parallel across different files or sequentially by priority (`US1 → US2 → US3 → US4 → US5`).
  - Minor integration touchpoints: `T018` (US2) and `T013` (US1) both touch `NewCampaign.tsx` (run `T013` before `T018`); `T026` (US4) and `T018` (US2) both touch `CampaignDetail.tsx`.
- **Phase 8 (Polish)**: Depends on completion of all desired user stories.

### Parallel Execution Examples

- **Phase 2 (Foundational)**: `T005`, `T006`, `T007` (separate SQL migration files) can run in parallel right after/alongside `T003`–`T004`.
- **Phase 3 (US1)**: `T009` (`phone-br.ts`) and `T012` (`api.ts`) can run in parallel before `T010` and `T013`.
- **Phase 4 (US2)**: `T014`, `T015`, `T016`, `T017` touch separate frontend files and can run largely in parallel once `T014` defines the terminology helpers.
- **Phase 5 (US3)**: `T019` (`public-demo.ts` service) and `T021` (`apps/voice-gateway` duration cap) can run in parallel.
- **Phase 7 (US5)**: `T027` (`stripe-billing.ts`), `T028` (`pme-quota.ts`), and `T032` (`api.ts` client) can run in parallel.

### Implementation Strategy

1. **MVP First (Phases 1 + 2 + 3 + 4)**: Delivers the 4 PME templates, `<10 min` onboarding with `GLOBAL_DEFAULT` auto-binding, CSV sanitization, and 100% business terminology in Basic Mode (`US1` + `US2`).
2. **Conversion & Retention Increment (Phases 5 + 6)**: Adds the 1-click public `/webrtc-demo` sales showcase (`US3`) and Speed-to-Lead + WhatsApp/CRM webhooks with Procon/Anatel business-hours guardrails (`US4`).
3. **Monetization & Channel Scale (Phase 7 + 8)**: Adds Stripe BRL prepaid billing (ported from `../monitor`), quota pause enforcement, and Agency parent-child multi-tenancy (`US5`), followed by full test suite and quality gates.
