# Implementation Plan: Novos Canais de Agentes de Voz — Inworld STS e Cartesia

**Branch**: `012-inworld-sts-agent` | **Date**: 2026-11-25 | **Spec**: [spec.md](spec.md)

**Input**: Feature specification from `/specs/012-inworld-sts-agent/spec.md`

## Summary

Adicionar dois novos motores de agentes de voz ao `apps/voice-gateway` e à plataforma Voll Plan sem regressão nos motores existentes (`openai`, `openai_live`, `elevenlabs`, `pipeline`):

1. **`stsEngine: 'inworld'` (`InworldS2SBridge`)**: conexão WebSocket Realtime Speech-to-Speech (`wss://api.inworld.ai/api/v1/realtime/session`) autenticada com `Authorization: Basic`, utilizando o router multi-modelo Inworld (padrão `openai/gpt-4o-mini`), `inworld-tts-2`, `semantic_vad` para *barge-in* natural (< 300 ms), prévia via `POST /tts/v1/voice` e execução de ferramentas (`transferHuman`, `spam`, tools customizadas).
2. **`stsEngine: 'cartesia'` (`CartesiaS2SBridge`)**: arquitetura dual-mode com suporte tanto a **Agente Gerenciado Cartesia (`mode: 'agent'`)** via `wss://api.cartesia.ai/agents/stream/{agent_id}` quanto a **Configuração Direta na Plataforma (`mode: 'direct'`)** combinando STT **Cartesia Ink** (`ink-2` com detecção nativa `turn.end`) → LLM Adapter SSE existente + `SentenceChunker` → TTS **Cartesia Sonic** (`sonic-3.6` em `pcm_mulaw` 8 kHz / `pcm_s16le`), além de prévia via `POST /tts/bytes`.

Ambos os bridges seguem integralmente o padrão acústico obrigatório de `apps/voice-gateway/.agents/rules/ai-sts-pipeline-standard.md` (Sonar 425Hz, `EnergyManager` + AEC, filtros DSP/WeSpeaker/ECAPA, `bargeinGraceSec`, `CallRecorder` + `LiveMonitor` em modo *fail-open*, DTMF/transfer/AMD, timers determinísticos `maxDurationSec` e `aiCostTracker`), com contratos compartilhados em `packages/shared`, proxies/healthcheck/billing em `apps/api` e painéis de alta densidade em PT-BR com tooltips `(?)` em `apps/web`.

## Technical Context

**Language/Version**: TypeScript 5.x / Node.js 20+ (`packages/shared`, `apps/api`, `apps/web`) e Node.js 20+ CommonJS (`apps/voice-gateway`).

**Primary Dependencies**: Zod + AJV (`packages/shared`, `apps/voice-gateway/utils/voll-contract.js`), Fastify 5 + `pg` (`apps/api`), React 19 + TanStack Query + Radix UI + Tailwind 4 (`apps/web`), `ws` + `StatefulResampler*` + `EnergyManager` + `FrameVad` + `OpenAiCompatibleLlmAdapter` + `SentenceChunker` (`apps/voice-gateway`).

**Storage**: Persistência JSON dos agentes em `apps/voice-gateway/utils/tenant-manager.js`, referências de canais em PostgreSQL 16 (`connections.config` JSONB e `resource_ownership`), histórico em `call-history-manager.js` e extrato financeiro em `ai-cost-tracker.js` + PostgreSQL 16 (`tenant_billing_ledger`) — sem migrations SQL destrutivas.

**Testing**: `node --test` (`apps/voice-gateway/test/`), Vitest (`apps/api/test/`), `npm run contracts -w @voll/shared`, `npm run typecheck` e `npm run check:gateway`.

**Target Platform**: Linux Docker Compose (produção + gateway de voz Drachtio/FreeSWITCH), macOS desenvolvimento e navegadores modernos (WebRTC / Painel Administrativo).

**Project Type**: Monorepo web/API + gateway de mídia/voz em tempo real.

**Performance Goals**: *Time-to-first-audio* ≤ **1,0 s** (p50) e ≤ **1,6 s** (p95) em português do Brasil para ambos os motores; *barge-in* < **300 ms** em ≥ 95% das interrupções; loops de áudio não bloqueantes em telefonia SIP, WebRTC e WhatsApp Calling.

**Constraints**: Compatibilidade 100% retroativa com `openai`, `openai_live`, `elevenlabs` e `pipeline`; nenhuma chave de API em texto plano em respostas DTO, logs ou auditoria; criação em UI de alta densidade com explicações exclusivamente em tooltips `(?)`; conformidade integral com `ai-sts-pipeline-standard.md`.

**Scale/Scope**: Múltiplas sessões simultâneas governadas por `maxConcurrentCalls` e `maxDurationSec` por agente/workspace; 2 novos motores (`inworld` e `cartesia`, sendo Cartesia em 2 modos: `agent` e `direct`); ~25 arquivos impactados no monorepo.

## Constitution Check

*GATE: Avaliado antes da Phase 0 (Research) e reavaliado após a Phase 1 (Design & Contracts).*

| Princípio | Status Pré-Pesquisa | Status Pós-Design | Como o design cumpre |
| :--- | :--- | :--- | :--- |
| **I. Shared Contracts & Explicit Schemas** | PASS | PASS | `STS_ENGINES`, `STS_ENGINE_LABEL`, `InworldConfigSchema`, `CartesiaConfigSchema`, `DEFAULT_INWORLD_CONFIG`, `DEFAULT_CARTESIA_CONFIG` e `VoiceAgentTenantSchema` definidos em `packages/shared/src/index.ts`, com regeneração de JSON Schemas via `npm run contracts -w @voll/shared` e validação AJV no gateway (`voll-contract.js`). |
| **II. Idempotent Execution & Explicit Persistence** | PASS | PASS | Nenhuma migration destrutiva; ledger financeiro sincronizado de forma idempotente em `tenant_billing_ledger` (`ON CONFLICT ... DO UPDATE`) e snapshot de tenant congelado por sessão de chamada (**FR-015**). |
| **III. Real-Time Voice Performance & Fail-Open Reliability** | PASS | PASS | Streaming assíncrono em `InworldS2SBridge` e `CartesiaS2SBridge`, reutilização do `audio-resampler.js` sem bloquear mídia, *barge-in* determinístico (< 300 ms), `CallRecorder`/`redactPii`/`CallHistoryManager` sempre em modo *fail-open* e aderência total a `ai-sts-pipeline-standard.md`. |
| **IV. High-Density UI & Tooltip-Only Guidance** | PASS | PASS | `InworldConfigPanel.tsx`, `CartesiaConfigPanel.tsx`, `VoiceAgents.tsx`, `TenantsTab.tsx`, `Channels.tsx`, `ExtensionsTab.tsx` e `CallsTab.tsx` totalmente em PT-BR com explicações exclusivamente dentro de tooltips `(?)`. |
| **V. External API Security & Multi-Tenant Isolation** | PASS | PASS | Credenciais `inworldConfig.apiKey`, `cartesiaConfig.apiKey` e `cartesiaConfig.llmApiKey` write-only, preservadas em edições mascaradas (`tenant-manager.js`), removidas por `redactTenant()` e sanitizadas antes de `audit()` em `telephony.ts`, com `manageGuard` e ownership por workspace. |
| **VI. Explicit Call Duration & Concurrency Limits** | PASS | PASS | `InworldS2SBridge` e `CartesiaS2SBridge` aplicam `maxDurationSec` (aviso + corte rígido) e respeitam `maxConcurrentCalls`, encerrando WebSockets externos (`Inworld`, `Cartesia Line/Ink/Sonic`), `AbortController` e mídia FreeSWITCH/WebRTC imediatamente no encerramento. |
| **VII. End-to-End Transaction Observability** | PASS | PASS | Eventos de ciclo de vida, latência por turno, `hangupReason` estruturado, transcrição no `LiveMonitor`/`CallHistoryManager`, e custo por sessão em `aiCostTracker` (`provider='inworld'` e `'cartesia'`) sincronizados ao `tenant_billing_ledger` via `callId`. |

*Resultado:* **Todos os 7 gates aprovados antes e depois da Phase 1, sem violações.**

## Project Structure

### Documentation (this feature)

```text
specs/012-inworld-sts-agent/
├── spec.md                      # Especificação de produto e requisitos (/speckit-specify)
├── plan.md                      # Este plano de implementação (/speckit-plan)
├── research.md                  # Decisões técnicas, protocolos e orçamento de latência (Phase 0)
├── data-model.md                # Entidades, schemas, mascaramento e máquina de estados (Phase 1)
├── quickstart.md                # Roteiro executável de validação e smoke tests (Phase 1)
├── contracts/
│   └── api-contracts.md         # Contratos Shared, HTTP, External WS/REST e UI (Phase 1)
├── checklists/
│   └── requirements.md          # Checklist de qualidade da spec
└── tasks.md                     # Será gerado por /speckit-tasks (Phase 2)
```

### Source Code (repository root)

```text
packages/shared/
└── src/index.ts                              # STS_ENGINES (+ 'inworld', 'cartesia'), InworldConfigSchema, CartesiaConfigSchema, defaults

apps/voice-gateway/
├── index.js                                  # Roteamento createAiBridge() -> InworldS2SBridge | CartesiaS2SBridge + hangup/detalhes UI
├── utils/
│   ├── openai-session-params.js              # normalizeStsEngine() incluindo 'inworld' e 'cartesia'
│   ├── tenant-manager.js                     # Persistência, defaults e preservação segura de chaves inworldConfig/cartesiaConfig
│   ├── voll-contract.js                      # redactTenant() mascarando inworldConfig.apiKey e cartesiaConfig.{apiKey,llmApiKey}
│   ├── ai-provider-manager.js                # Catálogo padrão e fallback env para 'inworld' e 'cartesia'
│   ├── ai-cost-tracker.js                    # Contabilização e statements para provider='inworld' e 'cartesia'
│   ├── call-history-manager.js               # Registro correto de stsEngine para 'inworld' e 'cartesia'
│   └── api-router.js                         # Endpoint unificado POST /v1/tenants/provider-health
├── media/
│   ├── inworld-s2s-bridge.js                 # Novo bridge Inworld Realtime STS (Basic auth, semantic_vad, tools, padrão acústico completo)
│   └── cartesia-s2s-bridge.js                # Novo bridge Cartesia dual-mode (Agent ID Line WS + Direto Ink STT / LLM / Sonic TTS)
└── test/
    └── inworld-cartesia-bridges.test.js      # Testes unitários e contrato: normalizeStsEngine, redaction, health, barge-in, tools e limites

apps/api/
└── src/
    ├── lib/telephony-setup.ts                # engineValid incluindo 'inworld', 'cartesia' e 'pipeline'
    ├── modules/voice-agent.ts                # Propagação segura de inworldConfig/cartesiaConfig em toTenant() quando aplicável
    ├── modules/telephony.ts                  # Proxy /telephony/tenants/provider-health, prévia de voz Inworld/Cartesia e redação no audit()
    └── modules/billing.ts                    # Sincronização de /v1/ai-costs/statement?provider=inworld e cartesia no tenant_billing_ledger

apps/web/
└── src/
    ├── pages/telephony/types.tsx             # Tipos StsEngine, InworldConfig, CartesiaConfig e campos no formulário
    ├── pages/telephony/TenantsTab.tsx        # Seleção de motor Inworld STS / Cartesia, carregamento e salvamento sem expor chaves
    ├── pages/telephony/ExtensionsTab.tsx     # Exibição correta do motor Inworld / Cartesia e voz nos ramais
    ├── pages/telephony/CallsTab.tsx          # Exibição de motor e voz no monitor e histórico de chamadas
    ├── pages/VoiceAgents.tsx                 # Contadores por motor e integração no painel de agentes
    ├── pages/Channels.tsx                    # Badges resumo Inworld STS / Cartesia nos cards/linhas de canais
    └── components/
        ├── InworldConfigPanel.tsx            # Novo painel alta densidade Inworld STS (tooltips (?), health, prévia de voz)
        ├── CartesiaConfigPanel.tsx           # Novo painel alta densidade Cartesia (modo Agente ID vs Direto Ink+Sonic, tooltips (?), health, prévia)
        └── ChannelFormModal.tsx              # Exibição/vínculo de agentes Inworld e Cartesia em canais

.env.example                                  # INWORLD_API_KEY, CARTESIA_API_KEY, CARTESIA_API_VERSION
```

**Structure Decision**: Manter integralmente a arquitetura existente do monorepo, adicionando dois bridges dedicados em `apps/voice-gateway/media/` (`inworld-s2s-bridge.js` e `cartesia-s2s-bridge.js`) — com reutilização de `llm-adapter.js`, `sentence-chunker.js` e `audio-resampler.js` no modo direto da Cartesia — e dois painéis modulares em `apps/web/src/components/`, espelhando o padrão já validado para `elevenlabs` e `pipeline`.

## Complexity Tracking

Nenhuma violação à Constituição identificada — tabela não aplicável.
