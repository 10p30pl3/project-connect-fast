# Implementation Plan: PME Onboarding Readiness & Simplification (Voll Connect para PME)

**Branch**: `010-pme-onboarding-readiness` | **Date**: 2026-11-20 | **Spec**: [spec.md](./spec.md)

**Input**: Feature specification from `specs/010-pme-onboarding-readiness/spec.md`

## Summary

Preparar o Voll Connect para adoção e retenção de PMEs no Brasil sem reescrever a arquitetura core, combinando 5 pilares integrados ao monorepo atual:
1. **Onboarding em <10 min com 4 templates prontos** (`Confirmar Consulta`, `Qualificar Lead`, `Cobrança Amigável`, `Reativar Base`), sanitização automática de CSV e vinculação silenciosa ao tronco `GLOBAL_DEFAULT`;
2. **Linguagem 100% de negócio no Modo Básico** (glossário centralizado eliminando jargões de telecom, preservando o Modo Avançado intacto e aderente à alta densidade + tooltips do Princípio IV);
3. **Vitrine pública `/webrtc-demo` em 1 clique** com token efêmero emitido pelo backend, rate limit por IP (3/dia), Turnstile opcional, duração máxima rígida de 2 min e fallback de áudio gravado ao atingir o teto global diário;
4. **Webhooks padronizados PME + Proteção de Horário Comercial** (Speed-to-Lead de entrada + payload pós-chamada/WhatsApp assinado + receitas copiáveis para n8n/Make/CRMs + calendário padrão Procon/Anatel via `engine/calendar.ts`);
5. **Planos pré-pagos em R$ (Starter, Growth, Agência) com Stripe portado do projeto `monitor` e hierarquia Agência pai-filho** com pool central pré-pago de minutos, alertas 80%/100%, pausa automática sem derrubar chamadas ativas e BYOK opcional por cliente.

## Technical Context

**Language/Version**: TypeScript 5.x (Node.js 20+ ESM em `apps/api`, `apps/web`, `packages/shared`) e Node.js CommonJS em `apps/voice-gateway`.

**Primary Dependencies**:
- `apps/api`: Fastify 5, `pg` (PostgreSQL 16), Zod, Luxon, `stripe` (portado do padrão validado em `../monitor/backend/services/stripeService.js`).
- `apps/web`: React 19, Vite, TanStack Query/Table, React Hook Form + Zod, Radix UI, Tailwind 4, Lucide Icons.
- `packages/shared`: Zod schemas + geração JSON Schema (`npm run contracts`).
- `apps/voice-gateway`: Drachtio SRF, FreeSWITCH ESL, WebRTC/WS media bridge (`maxDurationSec` enforcement).

**Storage**: PostgreSQL 16 com migrações SQL versionadas em `apps/api/migrations/` (`023_*` a `025_*`), reutilizando `workspaces`, `user_workspaces`, `workspace_voice_resources`, `tenant_billing_plans`, `tenant_billing_ledger` (particionado) e `api_idempotency_records`.

**Testing**: `npm run typecheck`, `npm run check:gateway`, `npm run build`, e suítes automatizadas `npm test` (PostgreSQL `voll_connect_test` + testes unitários em `apps/api`, `apps/voice-gateway` e `apps/web`).

**Target Platform**: Linux server (Docker Compose produção / PM2 `voice-app`) + Vercel (`apps/web`, `apps/api`) + navegadores modernos (WebRTC).

**Project Type**: Monorepo full-stack web + API + gateway de voz em tempo real (`apps/web`, `apps/api`, `apps/voice-gateway`, `packages/shared`).

**Performance Goals**:
- Vitrine `/webrtc-demo`: início de áudio bidirecional em <3s (`SC-003`).
- Speed-to-Lead inbound webhook: enfileiramento e disparo em <60s dentro da janela comercial.
- Outbound post-call / WhatsApp webhook: entrega iniciada em <5s após encerramento da chamada (`SC-005`).
- Onboarding PME completo (Time-to-First-Call): <10 minutos (`SC-001`).

**Constraints**:
- Zero termos técnicos de telecom (`SIP`, `Trunk`, `Proxy`, `SDP`, `Mailing`, `Multiplicador`, `Reconciliação`) nas telas do Modo Básico (`SC-002`).
- Zero parágrafos explicativos inline no corpo visual das telas operacionais — toda ajuda conceitual exclusivamente em `(?)` `<InfoTooltip />` (Constituição Princípio IV).
- Nenhuma chamada em andamento pode ser derrubada ao cruzar 100% da franquia pré-paga; apenas novos disparos são bloqueados.
- `apps/voice-gateway` permanece protegido por `API_AUTH_TOKEN` server-to-server; o navegador público recebe apenas token efêmero limitado a 120s.

**Scale/Scope**: Suporte a centenas de workspaces PME e dezenas de contas Agência (10–100 clientes filhos cada), 1–10+ chamadas simultâneas por workspace, e controle de custos da vitrine pública com teto diário configurável.

## Constitution Check

*GATE: Evaluated before Phase 0 research and re-verified after Phase 1 design.*

| Principle | Pre-Design Gate | Post-Design Verification |
|---|---|---|
| **I. Shared Contracts & Explicit Schemas** | PASS — Todos os novos payloads (templates PME, quick-start, webhooks Speed-to-Lead e pós-chamada, demo pública, billing/agência) serão definidos em Zod em `packages/shared` com `npm run contracts`. | PASS — Contratos formalizados em [contracts/api-contracts.md](./contracts/api-contracts.md) mapeados diretamente para `packages/shared`. |
| **II. Idempotent Execution & Explicit Persistence** | PASS — Webhooks Stripe (`billing_stripe_events`), recargas (`billing_prepaid_recharges`), Speed-to-Lead e quick-start usarão PostgreSQL 16 SQL explícito e `api_idempotency_records`. | PASS — Tabelas e chaves únicas/transações atômicas definidas em [data-model.md](./data-model.md). |
| **III. Real-Time Voice Performance & Fail-Open Reliability** | PASS — Webhooks pós-chamada/WhatsApp e alertas de 80%/100% rodam assincronamente via outbox/worker sem bloquear o loop de mídia do `voice-gateway`. | PASS — Nenhuma operação síncrona de billing ou CRM adicionada no caminho de áudio em tempo real. |
| **IV. High-Density UI & Tooltip-Only Guidance** | PASS — Cartões de template no Modo Básico, perfis de velocidade e receitas de integração usarão layout compacto com explicações exclusivamente dentro de `<InfoTooltip />` e copy 100% em pt-BR. | PASS — `PmeTemplateDefinition` separa `name`/`nicheLabel` de `tooltipDescription` para impor tooltip-only no UI. |
| **V. External API Security & Multi-Tenant Isolation** | PASS — Vitrine pública usa token efêmero + rate limit por IP + Turnstile opcional (sem expor `API_AUTH_TOKEN`); webhooks assinados com HMAC/Stripe signature; workspaces filhos isolados por `parent_workspace_id` + `manageGuard`. | PASS — Fluxo de token efêmero e escopo multi-tenant validados em [research.md](./research.md) e [data-model.md](./data-model.md). |
| **VI. Explicit Call Duration & Concurrency Limits** | PASS — Vitrine pública impõe `maxDurationSec = 120`; planos PME impõem `max_concurrent_calls` + pausa por saldo pré-pago no motor de reserva (`engine/reserve.ts`). | PASS — Verificação atômica de cota (filho + pool pai) e `maxDurationSec` garantidos. |
| **VII. End-to-End Transaction Observability** | PASS — Sessões demo (`public_demo_sessions.id`), eventos Stripe (`stripe_event_id`), leads Speed-to-Lead (`attemptId`) e webhooks pós-chamada (`eventId`, `callId`, `workspaceId`) carregam IDs de correlação e logs estruturados sem vazar PII/segredos. | PASS — Campos de auditoria e correlação incluídos em todas as tabelas e payloads. |

## Project Structure

### Documentation (this feature)

```text
specs/010-pme-onboarding-readiness/
├── spec.md                       # Feature specification + 5 clarifications
├── plan.md                       # This file (/speckit-plan output)
├── research.md                   # Phase 0 decisions (Stripe/monitor port, security, calendar)
├── data-model.md                 # Phase 1 PostgreSQL schema & entities
├── quickstart.md                 # Phase 1 E2E validation guide
├── contracts/
│   └── api-contracts.md          # Phase 1 HTTP, Webhook, Demo & Stripe contracts
└── tasks.md                      # Phase 2 output (/speckit-tasks - not created here)
```

### Source Code (repository root)

```text
packages/shared/
└── src/
    ├── index.ts                  # Exportar novos schemas PME, webhooks, demo e billing/agency
    └── pme-templates.ts          # Catálogo tipado dos 4 templates PME + PmeSpeedProfile + schemas Zod

apps/api/
├── migrations/
│   ├── 023_pme_billing_agency_and_templates.sql   # workspaces.parent_workspace_id, tenant_billing_plans pré-pago/Stripe, billing_prepaid_recharges, billing_stripe_events
│   ├── 024_pme_campaigns_and_webhooks.sql         # campaigns PME fields + inbound/outbound webhook secrets + allow_speed_to_lead_24h
│   └── 025_public_webrtc_demo_sessions.sql        # public_demo_sessions para rate limit IP e teto global
└── src/
    ├── services/
    │   ├── stripe-billing.ts     # Infra Stripe portada do projeto ../monitor (BRL prepaid + subscriptions + webhooks)
    │   ├── pme-quota.ts          # Cálculo de saldo pré-pago, pool pai-filho Agência, alertas 80%/100% e pausa automática
    │   └── public-demo.ts        # Emissão/validação de token efêmero WebRTC, rate limit IP, Turnstile e teto global
    ├── modules/
    │   ├── pme.ts                # GET /api/v1/pme/templates, POST /api/v1/pme/campaigns/quick-start
    │   ├── pme-webhooks.ts       # POST /api/v1/webhooks/campaigns/:campaignId/leads (Speed-to-Lead)
    │   ├── public-demo.ts        # POST /api/public/webrtc/demo-session + validação no proxy WebRTC
    │   ├── agency.ts             # GET/POST/PATCH /api/v1/agency/workspaces (pool + cotas + BYOK)
    │   └── billing.ts            # Estender com /pme/summary, /stripe/checkout-subscription, /stripe/checkout-recharge, /stripe/webhook
    └── engine/
        ├── reserve.ts            # Integrar verificação de saldo pré-pago (workspace + pool pai) antes de reservar chamadas
        ├── results.ts            # Disparar PmeCallCompletedWebhookPayload (pós-chamada + WhatsApp) no outbox
        └── calendar.ts           # Exportar helper do calendário padrão PME Brasil (Procon/Anatel)

apps/voice-gateway/
└── src/
    └── (webrtc/session handler)  # Garantir enforcement rígido de maxDurationSec=120 em sessões de vitrine pública

apps/web/
└── src/
    ├── lib/
    │   ├── basic-terminology.ts  # Dicionário canônico de terminologia de negócio para Modo Básico (FR-004)
    │   └── pme-recipes.ts        # Receitas copiáveis de webhook/n8n/Make (RD Station, Kommo, Pipedrive, Bitrix24, HubSpot, Sheets)
    ├── components/
    │   └── PmeIntegrationRecipes.tsx  # Painel compacto de receitas + webhook Speed-to-Lead / pós-chamada
    └── pages/
        ├── NewCampaign.tsx       # Wizard Modo Básico com 4 cartões de template, sanitização CSV e GLOBAL_DEFAULT automático
        ├── WebRtcDemo.tsx        # Vitrine pública 1-clique com token efêmero, contador 2 min, fallback áudio e CTA pós-chamada
        ├── Billing.tsx           # Visão pré-paga PME em R$, barra de minutos, alertas 80%/100%, checkout assinatura/recarga Stripe e painel Agência
        ├── Mailings.tsx          # Aplicar basic-terminology.ts no Modo Básico ("Lista de Contatos")
        ├── Campaigns.tsx         # Aplicar basic-terminology.ts ("Velocidade de Disparo", "Pendentes de Confirmação")
        └── Channels.tsx / Telephony.tsx  # Aplicar basic-terminology.ts ("Linha Telefônica", status "Pronto para ligar")
```

**Structure Decision**: Manter integralmente a estrutura de monorepo existente (`packages/shared`, `apps/api`, `apps/voice-gateway`, `apps/web`), adicionando módulos focados (`pme.ts`, `pme-webhooks.ts`, `public-demo.ts`, `agency.ts`, `stripe-billing.ts`) e migrações incrementais `023`–`025` sem criar novos serviços ou bancos paralelos.

## Complexity Tracking

Nenhuma violação à Constituição foi introduzida; todos os 7 princípios passaram nos gates pré e pós-design.
