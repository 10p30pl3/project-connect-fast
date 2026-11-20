# Quickstart & End-to-End Validation Guide: PME Onboarding Readiness (010)

**Feature**: `010-pme-onboarding-readiness` | **Date**: 2026-11-20  
**References**: [spec.md](./spec.md) · [data-model.md](./data-model.md) · [contracts/api-contracts.md](./contracts/api-contracts.md)

---

## 1. Prerequisites & Local Setup

1. **Database & Migrations**:
   - PostgreSQL 16 ativo (`voll_connect` e `voll_connect_test`).
   - Aplicar as novas migrações (`023_pme_billing_agency_and_templates.sql`, `024_pme_campaigns_and_webhooks.sql`, `025_public_webrtc_demo_sessions.sql`) via runner de migrações de `apps/api`.
2. **Environment Variables** (`.env` local, nunca commitado):
   - `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_STARTER_BRL_ID`, `STRIPE_PRICE_GROWTH_BRL_ID`, `STRIPE_PRICE_AGENCY_BRL_ID` (chaves de teste Stripe `sk_test_...` / `whsec_...`).
   - `PUBLIC_DEMO_DAILY_GLOBAL_CAP=50`, `PUBLIC_DEMO_IP_DAILY_LIMIT=3`, `PUBLIC_DEMO_MAX_DURATION_SEC=120`.
   - `TURNSTILE_SECRET_KEY` (opcional em dev; habilitado em produção).
3. **Contracts, Typecheck & Tests**:
   ```sh
   npm run contracts
   npm run typecheck
   npm run check:gateway
   npm test
   ```

---

## 2. End-to-End Validation Scenarios

### Scenario 1 — Onboarding PME em <10 min com Template Pronto & `GLOBAL_DEFAULT` (`US1`, `FR-001`–`FR-003`, `SC-001`)
1. Autentique-se com um workspace PME no **Modo Básico** (`ExperienceMode = 'basic'`).
2. Acesse **Nova Campanha** e verifique a exibição dos 4 cartões compactos (`Confirmar Consulta`, `Qualificar Lead`, `Cobrança Amigável`, `Reativar Base`), com descrições exclusivamente nos tooltips `(?)`.
3. Selecione **Confirmar Consulta**, preencha `Nome da Empresa`, `Oferta/Objetivo` e `Horário Comercial`, e suba um CSV com 5 contatos (incluindo números sem `+55` e com parênteses).
4. **Expected**:
   - O wizard sanitiza automaticamente os telefones para E.164 (`+55...`) e aponta números inválidos antes do disparo.
   - Nenhuma tela de Tronco SIP, proxy ou API Key é exibida; `POST /api/v1/pme/campaigns/quick-start` vincula automaticamente o tronco `GLOBAL_DEFAULT` e o calendário padrão Procon/Anatel.
   - Fluxo completo concluído em <10 minutos.

### Scenario 2 — Auditoria de Terminologia 100% de Negócio no Modo Básico (`US2`, `FR-004`, `SC-002`)
1. Com `ExperienceMode = 'basic'`, navegue por Visão Geral, Campanhas, Nova Campanha, Listas de Contatos, Linha Telefônica e Plano/Consumo.
2. **Expected**:
   - Zero ocorrências visíveis de `Tronco SIP`, `Trunk`, `Proxy`, `SDP`, `Mailing`, `Multiplicador` ou `Reconciliação`.
   - Termos exibidos: `Linha Telefônica`, `Lista de Contatos`, `Velocidade de Disparo` (`Calma` / `Equilibrada` / `Rápida`) e `Pendentes de Confirmação`.
   - Ao alternar para **Modo Avançado**, toda a terminologia e telas técnicas originais continuam íntegras.

### Scenario 3 — Vitrine Pública WebRTC 1-Clique com Rate Limit e Teto Global (`US3`, `FR-005`, `SC-003`)
1. Abra `/webrtc-demo` em uma aba anônima (sem login).
2. Clique em **Conversar com o Agente de Demonstração** e conceda acesso ao microfone.
3. **Expected**:
   - `POST /api/public/webrtc/demo-session` retorna `mode: "LIVE_WEBRTC"` com `ephemeralToken` e `maxDurationSec: 120`.
   - Áudio bidirecional inicia em <3 segundos; ao atingir 120s ou encerrar, o CTA de conta grátis é exibido.
   - Na 4ª tentativa no mesmo dia do mesmo IP, retorna `429 DEMO_IP_LIMIT_REACHED`.
   - Ao simular `PUBLIC_DEMO_DAILY_GLOBAL_CAP=0`, retorna `mode: "FALLBACK_AUDIO"` com player de demonstração gravada.

### Scenario 4 — Speed-to-Lead, Horário Comercial Procon/Anatel e Webhook Pós-Chamada (`US4`, `FR-006`, `FR-007`, `FR-010`, `SC-005`)
1. Envie um lead via `POST /api/v1/webhooks/campaigns/:campaignId/leads` com header `X-Voll-Webhook-Secret`:
   - **Dentro do horário comercial** (`seg–sex 08h–20h`, `America/Sao_Paulo`): resposta `202` com `dispatchMode: "IMMEDIATE"` e chamada enfileirada em <1 min.
   - **Fora do horário comercial** (ex.: 22h ou domingo, com `allow_speed_to_lead_24h = false`): resposta `202` com `dispatchMode: "QUEUED_NEXT_WINDOW"` e `scheduledFor` apontando para a próxima abertura útil.
2. Ao concluir a chamada, verifique no receptor de teste (ex.: webhook.site ou n8n local) o recebimento em <5s do payload `pme.call.completed` com header `X-Voll-Signature` válido, resumo, link de transcrição e bloco `whatsappFollowup`.

### Scenario 5 — Plano Pré-Pago em R$ (Stripe) e Hierarquia Agência Pai-Filho (`US5`, `FR-008`, `FR-009`)
1. No workspace de teste (plano `STARTER` pré-pago), consuma 80% e 100% da franquia (via teste de integração ou ledger).
   - **Expected**: alertas emitidos em 80% e 100%; ao atingir 100%, `quota_paused_at` é definido e novas tentativas de reserva retornam `QUOTA_EXCEEDED` sem derrubar chamadas em curso.
2. Dispare uma recarga pré-paga via `POST /api/v1/billing/stripe/checkout-recharge` e simule o webhook `checkout.session.completed` via Stripe CLI (`stripe trigger checkout.session.completed`).
   - **Expected**: `prepaid_extra_minutes` é creditado atomicamente, `quota_paused_at` é limpo e o reenvio do mesmo `stripe_event_id` é ignorado de forma idempotente.
3. Em um workspace `AGENCY`, crie um workspace filho via `POST /api/v1/agency/workspaces` com `allocatedMinutesCap: 400` e `byokEnabled: false`.
   - **Expected**: workspace filho fica isolado, consome do pool central da Agência respeitando o teto de 400 min, e o admin da Agência consegue alternar entre clientes sem vazamento de dados.
