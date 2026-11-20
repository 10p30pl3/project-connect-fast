# Research & Technical Decisions: PME Onboarding Readiness (010)

**Feature**: `010-pme-onboarding-readiness` | **Date**: 2026-11-20

## 1. Reaproveitamento da Infraestrutura Stripe do Projeto `monitor`

- **Decision**: Portar e tipar em TypeScript (`apps/api/src/services/stripe-billing.ts`) o núcleo de planos, checkout de assinatura, recarga pré-paga (`createRechargeSession`), portal/faturas e processamento idempotente de webhooks Stripe de `../monitor/backend/services/stripeService.js` e `../monitor/backend/routes/billing.js`, integrando-o às tabelas já existentes `tenant_billing_plans`, `tenant_billing_ledger` e `api_idempotency_records` (criadas na migração `011_saas_monitor_architecture.sql`).
- **Rationale**: O projeto `monitor` já validou em produção o fluxo BRL no Stripe (`toStripeCents`, `getMinRechargeAmount`, `createOrUpdateCustomer`, `createRechargeSession`, `createSubscriptionSession`, `retrieveCheckoutSession`, `listCustomerInvoices`, chaves de idempotência e proteção de moedas). Portar esse padrão para Fastify 5 + PostgreSQL 16 (sem Prisma) elimina risco de bugs financeiros e mantém aderência ao Princípio II (SQL explícito + idempotência).
- **Alternatives considered**:
  - Construir integração Stripe do zero — rejeitado por maior risco de regressão em webhooks, pro-rata e idempotência.
  - Usar apenas controle manual sem gateway — rejeitado pelo usuário (modelo pré-pago com Stripe portado do `monitor`).

## 2. Modelo Pré-Pago, Alerta 80%/100% e Pausa Automática de Disparos

- **Decision**: Estender `tenant_billing_plans` (migração `023_pme_billing_agency_and_templates.sql`) com `plan_tier` (`STARTER` | `GROWTH` | `AGENCY`), `billing_mode` (`PREPAID`), `prepaid_extra_minutes`, `max_concurrent_calls`, `byok_enabled`, `stripe_customer_id`, `stripe_subscription_id`, `quota_paused_at`, `alert_80_sent_at`, `alert_100_sent_at`, além de tabela `billing_stripe_events` para idempotência de webhooks Stripe e tabela `billing_prepaid_recharges` para histórico de pacotes adicionais. O controle de cota será verificado no motor de reserva (`apps/api/src/engine/reserve.ts`) antes de abrir novos disparos: ao atingir 100% dos minutos disponíveis (`monthly_included_minutes + prepaid_extra_minutes`), novos disparos são bloqueados/pausados (`QUOTA_EXCEEDED`), sem derrubar chamadas já em andamento (aderente ao Princípio VI).
- **Rationale**: Verificar a cota no ponto central de reserva (`reserve.ts`) garante bloqueio determinístico tanto para campanhas CSV quanto para Speed-to-Lead, enquanto preserva a integridade de chamadas em curso no `voice-gateway`.
- **Alternatives considered**:
  - Derrubar chamadas ativas ao cruzar 100% — rejeitado pela spec (experiência ruim para PME; tolera-se o fechamento da chamada em curso com débito no ledger).

## 3. Hierarquia Workspace Pai (Agência) e Workspaces Filhos Isolados

- **Decision**: Adicionar `parent_workspace_id uuid REFERENCES workspaces(id) ON DELETE RESTRICT` em `workspaces` e `allocated_minutes_cap int` + `allocated_concurrency_cap int` em `tenant_billing_plans`. Quando um workspace filho realiza chamadas, a verificação de cota checa atomicamente dois limites: (1) o teto atribuído ao filho (`allocated_minutes_cap`) e (2) o saldo disponível no pool pré-pago do workspace pai (`parent_workspace_id`). Usuários com papel `ADMIN` no workspace pai recebem permissão de provisionar e alternar para workspaces filhos via `user_workspaces`.
- **Rationale**: Reaproveita o modelo multi-tenant existente (`workspaces`, `user_workspaces`, `user_sessions.active_workspace_id`, `workspace_voice_resources`) sem quebrar o isolamento de dados de campanhas/contatos (Princípio V). Permite BYOK opcional por workspace filho usando o campo `owner_mode` (`GLOBAL_DEFAULT` vs `TENANT_BYOK`) já existente em `workspace_voice_resources`.
- **Alternatives considered**:
  - Workspaces totalmente independentes sem pool compartilhado — rejeitado (usuário escolheu pool pré-pago central da Agência com teto por cliente).

## 4. Vitrine Pública `/webrtc-demo` em 1 Clique (Segurança vs Princípio V)

- **Decision**: Expor endpoint público dedicado `POST /api/public/webrtc/demo-session` em `apps/api` que:
  1. Valida rate limit por IP (hash SHA-256 + janela diária em PostgreSQL `public_demo_sessions`: padrão 3 sessões/dia por IP);
  2. Valida captcha invisível (Cloudflare Turnstile) quando `TURNSTILE_SECRET_KEY` estiver configurada;
  3. Verifica teto diário global de sessões (`PUBLIC_DEMO_DAILY_GLOBAL_CAP`); se atingido, retorna `{ mode: 'FALLBACK_AUDIO', audioUrl, ctaUrl }` para reprodução de demonstração gravada;
  4. Em caso de aprovação, emite um token JWT/HMAC efêmero de uso único (TTL 150s, `maxDurationSec: 120`) assinado pelo backend, usado pelo widget `/webrtc-demo` para autenticar a sessão no proxy `/api/public/webrtc/*` sem jamais expor `API_AUTH_TOKEN` ou chaves de IA ao navegador.
- **Rationale**: Concilia a conversão em 1 clique da landing page com o Princípio V (autenticação do `voice-gateway` permanece estrita via `API_AUTH_TOKEN` server-to-server) e Princípio VI (duração máxima rígida de 2 minutos com encerramento determinístico).
- **Alternatives considered**:
  - Abrir o `voice-gateway` diretamente para o público — rejeitado (viola Princípio V).
  - Exigir cadastro completo antes da demo — rejeitado (reduz conversão PME).

## 5. Templates Prontos de PME, Auto-Vinculação `GLOBAL_DEFAULT` e Glossário do Modo Básico

- **Decision**:
  - Criar catálogo tipado em `packages/shared` (`PME_CAMPAIGN_TEMPLATES`) com os 4 modelos prontos (`CONFIRM_APPOINTMENT`, `QUALIFY_LEAD`, `FRIENDLY_COLLECTION`, `REACTIVATE_BASE`), contendo prompt base parametrizável (`{{company_name}}`, `{{offer_details}}`, `{{operating_hours}}`), voz recomendada, perfil de velocidade e template de webhook/WhatsApp pós-chamada.
  - No `NewCampaign.tsx` (quando `mode === 'basic'`), exibir os 4 cartões compactos de template (seguindo Princípio IV: descrições/dicas detalhadas exclusivamente em `<InfoTooltip />`), formulário enxuto (Nome da Empresa, Oferta/Objetivo, Horário Comercial, Upload CSV com sanitização automática de DDD/+55) e vinculação silenciosa do tronco `GLOBAL_DEFAULT` no backend ao criar a campanha.
  - Centralizar um dicionário de terminologia (`apps/web/src/lib/basic-terminology.ts`) aplicado às telas do Modo Básico (`Mailings.tsx`, `Campaigns.tsx`, `NewCampaign.tsx`, `Channels.tsx`, `Telephony.tsx`, `Overview.tsx`, `Billing.tsx`), substituindo 100% dos termos técnicos (`Tronco SIP` → `Linha Telefônica`, `Mailing` → `Lista de Contatos`, `Multiplicador` → `Velocidade de Disparo`, `Reconciliação` → `Pendentes de Confirmação`).
- **Rationale**: Garante conformidade simultânea com `FR-001`–`FR-004`, `SC-001`, `SC-002` e Princípio IV (alta densidade + tooltips).
- **Alternatives considered**:
  - Criar um app frontend separado para PME — rejeitado (duplica manutenção; o `ExperienceModeContext` já existe e funciona).

## 6. Webhooks Padronizados (Speed-to-Lead + Pós-Chamada/WhatsApp) e Horário Comercial

- **Decision**:
  - **Speed-to-Lead (entrada)**: Novo endpoint `POST /api/v1/webhooks/campaigns/:campaignId/leads` autenticado por token/segredo do workspace (`X-Voll-Webhook-Secret`), com validação Zod em `packages/shared` e idempotência por `(campaignId, phone, externalLeadId)`. Enfileira o contato na campanha imediatamente; se estiver dentro da janela comercial (ou se `allowSpeedToLead24h === true`), o worker dispara em <60s; fora da janela padrão, agenda automaticamente usando `nextWindowStart()` de `apps/api/src/engine/calendar.ts`.
  - **Pós-Chamada / WhatsApp (saída)**: Estender o outbox de eventos de conclusão de chamada (`apps/api/src/engine/results.ts`) para emitir payload padronizado `PmeCallCompletedWebhookPayload` (contrato em `packages/shared`) assinado com HMAC-SHA256 (`X-Voll-Signature`), contendo resumo da IA, status de qualificação/agendamento, link de transcrição e sugestão de mensagem WhatsApp pronta para n8n/Make/CRMs.
  - **Proteção Procon/Anatel (`FR-010`)**: Reaproveitar `apps/api/src/engine/calendar.ts` com calendário padrão PME (`America/Sao_Paulo`, seg–sex `08:00–20:00`, sáb `08:00–14:00`, dom bloqueado) atribuído automaticamente a campanhas criadas no Modo Básico.
- **Rationale**: Reaproveita o motor existente (`calendar.ts`, `results.ts`, `connector_inbox`/outbox idempotente) e atende `FR-006`, `FR-007`, `FR-010` e `SC-005` sem acoplar o backend a 6 APIs OAuth de terceiros.
- **Alternatives considered**:
  - Implementar conectores OAuth nativos para RD Station, Kommo, Pipedrive, Bitrix24, HubSpot e Google Sheets — rejeitado na clarificação (Opção A escolhida).
