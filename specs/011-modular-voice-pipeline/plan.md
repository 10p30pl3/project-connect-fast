# Implementation Plan: Pipeline Modular de Voz (Open Source, Alta Performance e Baixo Custo)

**Branch**: `011-modular-voice-pipeline` | **Date**: 2026-11-23 | **Spec**: [spec.md](spec.md)

**Input**: Feature specification from `specs/011-modular-voice-pipeline/spec.md`

## Summary

Adicionar um novo motor de agente de voz (**`stsEngine: 'pipeline'`**) ao `apps/voice-gateway` permitindo escolher independentemente **STT** (Whisper local, WhisperLiveKit, Deepgram, OpenAI-compatible), **LLM** (OpenAI, Ollama, vLLM, Gemini, Groq, OpenAI-compatible) e **TTS** (Kokoro-82M PT-BR, Piper PT-BR, ElevenLabs Flash v2.5, OpenAI-compatible) com streaming frase-a-frase e *barge-in* determinístico (< 300 ms) para atingir paridade conversacional (TTFA ≤ 1,2 s p50) com redução de ≥ 80% no custo de APIs externas. Inclui o microserviço open source `services/tts` (Kokoro-82M Apache 2.0 + Piper), UI de configuração modular em alta densidade com tooltips `(?)`, e um **canal + agente padrão exemplo** pré-provisionados com **Whisper Local + Kokoro-82M (`pf_dora`) + OpenAI `gpt-4o-mini`**.

## Technical Context

**Language/Version**: TypeScript 5.x / Node.js 20+ (`packages/shared`, `apps/api`, `apps/web`), Node.js 20+ CommonJS (`apps/voice-gateway`), Python 3.11+ (`services/tts`, `services/whisper`).

**Primary Dependencies**: Zod (`packages/shared`), Fastify 5 + `pg` (`apps/api`), React 19 + TanStack Query + Radix UI + Tailwind 4 (`apps/web`), `ws` + `FrameVAD` + `AudioResampler` + `WhisperSession` (`apps/voice-gateway`), FastAPI + `kokoro-onnx` + `piper-tts` (`services/tts`).

**Storage**: PostgreSQL 16 (`connections.config` JSONB — sem migrations SQL destrutivas) e store JSON de tenants em `apps/voice-gateway/utils/tenant-manager.js`.

**Testing**: Vitest (`apps/api/test/`), `node --test` (`apps/voice-gateway/test/`), `npm run typecheck` nos workspaces TS e `npm run check:gateway`.

**Target Platform**: Linux Docker Compose (produção/local com perfil `voice`) + macOS desenvolvimento + navegadores modernos (WebRTC).

**Project Type**: Monorepo web/API + voice media gateway + Python AI microservices.

**Performance Goals**: *Time-to-first-audio* ≤ 1,2 s (p50) e ≤ 1,8 s (p95) em PT-BR; *barge-in* < 300 ms em ≥ 95% das interrupções; zero bloqueio no loop de mídia RTP/WebRTC.

**Constraints**: Licenças open source comercialmente permissivas no stack padrão (Apache 2.0 Kokoro-82M, MIT Faster-Whisper); compatibilidade 100% retroativa com `openai`, `openai_live` e `elevenlabs`; redução de ≥ 80% em custo variável de API externa no canal exemplo.

**Scale/Scope**: Suporte a múltiplas chamadas simultâneas respeitando `maxConcurrentCalls` e `maxDurationSec` por tenant/workspace; 4 provedores STT, 6 presets LLM OpenAI-compatible e 4 provedores TTS.

## Constitution Check

*GATE: Evaluated pre-research and re-evaluated post-Phase 1 design.*

| Princípio | Status | Como o design cumpre |
| :--- | :--- | :--- |
| **I. Shared Contracts & Explicit Schemas** | PASS | Todos os enums e `VoicePipelineConfigSchema` definidos em `packages/shared/src/index.ts` com geração de `packages/shared/contracts` (`npm run contracts`). |
| **II. Idempotent Execution & Explicit Persistence** | PASS | Canal padrão exemplo provisionado de forma idempotente em `seed.ts` (sem recriar após exclusão manual). |
| **III. Real-Time Voice Performance & Fail-Open Reliability** | PASS | Pipeline em streaming frase-a-frase, `FrameVAD` com *barge-in* via `AbortController`, reutilização de `CallRecorder` e redação em modo *fail-open*. |
| **IV. High-Density UI & Tooltip-Only Guidance** | PASS | Cards modulares compactos em `VoiceAgents.tsx` e badges em `Channels.tsx` em pt-BR, com explicações exclusivamente em tooltips `(?)`. |
| **V. External API Security & Multi-Tenant Isolation** | PASS | Chaves opcionais por camada criptografadas/mascaradas nos DTOs (`has*ApiKey`, `*ApiKeyMasked`), nunca logadas em texto puro; ownership validado por workspace. |
| **VI. Explicit Call Duration & Concurrency Limits** | PASS | `ModularPipelineBridge` aplica `maxDurationSec` e `maxConcurrentCalls`, abortando streams STT/LLM/TTS e liberando sockets no encerramento. |
| **VII. End-to-End Transaction Observability** | PASS | `ModularTurnMetrics` com `callId`, latência por etapa (`sttLatencyMs`, `llmFirstSentenceMs`, `ttsFirstAudioMs`, `timeToFirstAudioMs`) e custo por componente em `aiCostTracker`. |

*Resultado:* **Todos os 7 gates aprovados sem violações.**

## Project Structure

### Documentation (this feature)

```text
specs/011-modular-voice-pipeline/
├── plan.md                      # Este arquivo (/speckit-plan)
├── research.md                  # Decisões técnicas, latência e custos (Phase 0)
├── data-model.md                # Entidades, schemas e máquina de estados (Phase 1)
├── quickstart.md                # Roteiro executável de validação (Phase 1)
├── contracts/
│   └── api-contracts.md         # Contratos HTTP, Shared e services/tts (Phase 1)
├── checklists/
│   └── requirements.md          # Checklist de qualidade da spec
└── tasks.md                     # Gerado por /speckit-tasks (Phase 2)
```

### Source Code (repository root)

```text
packages/shared/
└── src/index.ts                              # STS_ENGINES (+ 'pipeline'), VoicePipelineConfigSchema, DEFAULT_MODULAR_PIPELINE_PRESET

services/tts/                                 # Novo microserviço open source PT-BR (Kokoro-82M + Piper)
├── Dockerfile
├── requirements.txt
└── main.py                                   # /healthz, /v1/voices, /v1/audio/speech (OpenAI-compatible)

apps/voice-gateway/
├── index.js                                  # Roteamento createAiBridge() -> ModularPipelineBridge
├── utils/
│   ├── openai-session-params.js              # normalizeStsEngine() incluindo 'pipeline'
│   ├── tenant-manager.js                     # Persistência/sanitização pipelineConfig + agente exemplo padrão
│   ├── ai-cost-tracker.js                    # Contabilização de custo por camada (STT/LLM/TTS)
│   └── api-router.js                         # Endpoints /v1/tenants/pipeline-health e preview Kokoro/Piper
├── media/
│   └── pipeline/
│       ├── sentence-chunker.js               # Quebra incremental de frases PT-BR em streaming
│       ├── stt-adapters.js                   # WhisperLocal, WhisperLive, Deepgram, OpenAI-Compat
│       ├── llm-adapter.js                    # OpenAI-Compatible SSE + tool calling
│       ├── tts-adapters.js                   # Kokoro, Piper, ElevenLabs Flash, OpenAI-Compat
│       └── modular-pipeline-bridge.js        # Orquestrador da chamada + FrameVAD + barge-in + métricas
└── test/
    └── modular-pipeline.test.js              # Testes unitários de streaming, barge-in, tools e latência

apps/api/
├── src/
│   ├── db/seed.ts                            # Provisionamento idempotente do Canal Modular Exemplo
│   ├── modules/telephony.ts                  # Proxy /telephony/tenants/pipeline-health e voice-preview modular
│   └── modules/catalog.ts                    # Exposição de pipelinePreset / metadados no DTO de conexões
└── test/
    └── modular-pipeline-api.test.ts          # Testes de contrato, mascaramento e seed idempotente

apps/web/
└── src/
    ├── pages/VoiceAgents.tsx                 # Seletor Pipeline Modular (STT/LLM/TTS) + preset exemplo + healthcheck
    ├── pages/Channels.tsx                    # Badges resumo STT/LLM/TTS nos cards de canais
    └── components/ChannelFormModal.tsx       # Seleção/vínculo de agentes modulares em canais WEBRTC/VOICE

docker-compose.yml                            # Serviço `tts` sob profiles: ["voice"] na porta 8880
.env.example                                  # WHISPER_URL, TTS_KOKORO_URL, DEEPGRAM_API_KEY, OLLAMA_BASE_URL
```

**Structure Decision**: Estender a arquitetura existente de monorepo + microserviços Python em `services/` (espelhando `services/whisper` com `services/tts`) e adicionar os adapters modulares em `apps/voice-gateway/media/pipeline/`, mantendo o plano de mídia unificado sem introduzir novos orquestradores externos.

## Complexity Tracking

Nenhuma violação à Constituição identificada — tabela não aplicável.
