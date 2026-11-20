# Interface & API Contracts: PME Onboarding Readiness (010)

**Feature**: `010-pme-onboarding-readiness` | **Date**: 2026-11-20  
**Contract Source of Truth**: `packages/shared/src/` (Zod schemas + JSON Schema via `npm run contracts`, Princípio I).

---

## 1. PME Onboarding Templates & Quick Campaign Creation

### `GET /api/v1/pme/templates`
Retorna os 4 templates prontos de PME e o perfil de velocidade permitido pelo plano atual do workspace.
- **Auth**: Bearer/Session autenticada.
- **Response `200`**:
```json
{
  "templates": [
    {
      "id": "CONFIRM_APPOINTMENT",
      "name": "Confirmar Consulta",
      "nicheLabel": "Clínicas e Consultórios",
      "tooltipDescription": "Confirma presença, oferece reagendamento e envia resumo no WhatsApp.",
      "defaultSpeedProfile": "BALANCED",
      "requiredFields": ["companyName", "offerDetails", "operatingHours"],
      "sampleCsvHeaders": ["nome", "telefone", "data_consulta", "profissional"]
    }
  ],
  "defaultTrunkReady": true,
  "maxConcurrentCalls": 2,
  "defaultBusinessHours": {
    "timezone": "America/Sao_Paulo",
    "windows": [
      { "days": [1, 2, 3, 4, 5], "start": "08:00", "end": "20:00" },
      { "days": [6], "start": "08:00", "end": "14:00" }
    ]
  }
}
```

### `POST /api/v1/pme/campaigns/quick-start`
Cria agente de voz parametrizado, lista de contatos sanitizada (DDD/+55), calendário padrão Procon/Anatel e campanha já vinculada ao tronco `GLOBAL_DEFAULT` em uma única transação idempotente.
- **Auth**: Bearer/Session autenticada (`Idempotency-Key` suportado).
- **Request**:
```json
{
  "templateId": "CONFIRM_APPOINTMENT",
  "companyName": "Clínica Sorriso Pleno",
  "offerDetails": "Confirmação de avaliação odontológica",
  "operatingHoursLabel": "Seg a Sex 08h-19h",
  "speedProfile": "BALANCED",
  "allowSpeedToLead24h": false,
  "outboundWebhookUrl": "https://n8n.cliente.com/webhook/voll-pos-chamada",
  "contacts": [
    { "name": "Maria Silva", "phone": "(11) 99999-8888", "variables": { "data_consulta": "25/11 14:00" } }
  ]
}
```
- **Response `201`**:
```json
{
  "campaignId": "uuid",
  "voiceAgentId": "string",
  "contactListId": "uuid",
  "validContactsCount": 1,
  "sanitizedCount": 1,
  "invalidContacts": [],
  "trunkMode": "GLOBAL_DEFAULT",
  "inboundSpeedToLeadUrl": "https://api.voll.com/api/v1/webhooks/campaigns/<campaignId>/leads",
  "inboundWebhookSecret": "whsec_..."
}
```

---

## 2. Vitrine Pública WebRTC (`/webrtc-demo`)

### `POST /api/public/webrtc/demo-session`
Endpoint público (sem login) para iniciar a vitrine de 1 clique na landing page com proteção estrita de custos e segurança (`FR-005`, Princípios V e VI).
- **Auth**: Público (validação opcional de `turnstileToken`, rate limit 3 sessões/dia por IP hash, teto global diário).
- **Request**:
```json
{
  "nichePreset": "CLINIC",
  "turnstileToken": "optional-string"
}
```
- **Response `200` (Sessão Live Aprovada)**:
```json
{
  "mode": "LIVE_WEBRTC",
  "sessionId": "uuid",
  "ephemeralToken": "eyJ...",
  "expiresInSec": 150,
  "maxDurationSec": 120,
  "remainingTodayForIp": 2,
  "ctaUrl": "/login?signup=pme-trial"
}
```
- **Response `200` (Teto Global Diário Atingido — Fallback)**:
```json
{
  "mode": "FALLBACK_AUDIO",
  "reason": "DAILY_DEMO_CAP_REACHED",
  "audioUrl": "/assets/demo-clinic-sample.mp3",
  "ctaUrl": "/login?signup=pme-trial"
}
```
- **Response `429` (Rate Limit por IP Atingido)**:
```json
{
  "error": "DEMO_IP_LIMIT_REACHED",
  "message": "Você atingiu o limite diário de demonstrações. Crie sua conta grátis para testar com 30 minutos reais.",
  "ctaUrl": "/login?signup=pme-trial"
}
```

---

## 3. Webhooks Padronizados PME (Speed-to-Lead + Pós-Chamada/WhatsApp)

### `POST /api/v1/webhooks/campaigns/:campaignId/leads` (Inbound Speed-to-Lead)
Recebe leads de formulários (Instagram/Google Ads), n8n, Make ou CRMs e enfileira chamada imediata (<1 min dentro da janela comercial ou agendada para próximo horário útil).
- **Auth**: Header `X-Voll-Webhook-Secret` validado contra `campaigns.inbound_webhook_secret_hash`.
- **Request**:
```json
{
  "externalLeadId": "rd-lead-12345",
  "name": "Carlos Mendes",
  "phone": "+5511988887777",
  "source": "RD_STATION",
  "variables": {
    "interesse": "Apartamento 2 quartos",
    "origem": "Instagram Ads"
  }
}
```
- **Response `202`**:
```json
{
  "accepted": true,
  "attemptId": "uuid",
  "dispatchMode": "IMMEDIATE | QUEUED_NEXT_WINDOW",
  "scheduledFor": "2026-11-20T11:05:00-03:00"
}
```

### Outbound Post-Call Webhook Payload (`PmeCallCompletedWebhookPayload`)
Enviado via HTTP POST pelo outbox de `apps/api` ao concluir chamada (SLA < 5s, `SC-005`), assinado com `X-Voll-Signature: sha256=<hmac>`.
```json
{
  "event": "pme.call.completed",
  "eventId": "uuid",
  "occurredAt": "2026-11-20T14:32:10Z",
  "workspaceId": "uuid",
  "campaignId": "uuid",
  "templateId": "QUALIFY_LEAD",
  "callId": "string",
  "contact": {
    "name": "Carlos Mendes",
    "phone": "+5511988887777",
    "externalLeadId": "rd-lead-12345"
  },
  "outcome": {
    "status": "QUALIFIED | CONFIRMED | RESCHEDULED | NO_ANSWER | NOT_INTERESTED",
    "durationSeconds": 84,
    "summary": "Lead interessado em apartamento de 2 quartos na zona sul, prefere visita sábado às 10h.",
    "transcriptUrl": "https://app.voll.com/calls/<callId>/transcript"
  },
  "whatsappFollowup": {
    "recommended": true,
    "to": "+5511988887777",
    "suggestedMessage": "Olá Carlos! Obrigado por conversar com a Imobiliária Exemplo. Segue o link para confirmar sua visita de sábado às 10h."
  }
}
```

---

## 4. Planos Pré-Pagos em R$, Stripe (Portado do `monitor`) e Agência Multi-Tenant

### `GET /api/v1/billing/pme/summary`
Retorna plano atual, minutos pré-pagos disponíveis (`included + prepaidExtra - used`), percentual consumido, status de pausa (`pausedByQuota`), alertas (80%/100%) e faturas Stripe.
- **Auth**: Bearer/Session autenticada.

### `POST /api/v1/billing/stripe/checkout-subscription`
Cria Checkout Session Stripe BRL para assinatura de plano PME (`STARTER`, `GROWTH`, `AGENCY`), portado de `monitor/backend/services/stripeService.js` com `Idempotency-Key`.
- **Auth**: Admin do workspace (`manageGuard` + `idempotencyGuard`).
- **Request**: `{ "planTier": "STARTER | GROWTH | AGENCY", "successUrl": "...", "cancelUrl": "..." }`
- **Response `200`**: `{ "checkoutUrl": "https://checkout.stripe.com/...", "sessionId": "cs_..." }`

### `POST /api/v1/billing/stripe/checkout-recharge`
Cria Checkout Session Stripe BRL para compra de pacote pré-pago adicional de minutos (`createRechargeSession` portado do `monitor`).
- **Auth**: Admin do workspace (`manageGuard` + `idempotencyGuard`).
- **Request**: `{ "minutesPack": 300 | 1000 | 3000, "amountBrl": 149.90, "successUrl": "...", "cancelUrl": "..." }`
- **Response `200`**: `{ "rechargeId": "uuid", "checkoutUrl": "https://checkout.stripe.com/...", "sessionId": "cs_..." }`

### `POST /api/v1/billing/stripe/webhook`
Processa webhooks assinados do Stripe (`stripe-signature` + raw body) de forma idempotente via `billing_stripe_events`:
- `checkout.session.completed` (modo `payment` → credita `prepaid_extra_minutes`, limpa `quota_paused_at`; modo `subscription` → ativa `plan_tier`, `monthly_included_minutes` e `max_concurrent_calls`).
- `invoice.paid` → renova ciclo mensal e reseta flags `alert_80_sent_at` / `alert_100_sent_at`.
- `customer.subscription.updated` / `deleted` → atualiza `subscription_status`.

### `GET /api/v1/agency/workspaces` & `POST /api/v1/agency/workspaces`
Permite a uma conta `AGENCY` listar, provisionar e ajustar cotas de workspaces filhos isolados (`FR-009`).
- **Auth**: Admin de workspace com `account_type = 'AGENCY'`.
- **POST Request**:
```json
{
  "name": "Clínica Vida Nova",
  "allocatedMinutesCap": 400,
  "maxConcurrentCalls": 2,
  "byokEnabled": false,
  "clientAdminEmail": "gestor@clinicavidanova.com.br"
}
```
- **Response `201`**: `{ "workspaceId": "uuid", "parentWorkspaceId": "uuid", "allocatedMinutesCap": 400, "byokEnabled": false }`
