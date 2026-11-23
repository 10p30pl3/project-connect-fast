---

description: "Actionable, dependency-ordered task list for 011-modular-voice-pipeline"
---

# Tasks: Pipeline Modular de Voz (Open Source, Alta Performance e Baixo Custo)

**Input**: Design documents from `/specs/011-modular-voice-pipeline/`

**Prerequisites**: `plan.md` (required), `spec.md` (required for user stories), `research.md`, `data-model.md`, `contracts/api-contracts.md`, `quickstart.md`

**Organization**: Tasks are grouped by user story (US1–US4) to enable independent implementation, testing, and incremental delivery (MVP = US1).

## Format: `[ID] [P?] [Story] Description`

- **[P]**: Can run in parallel (different files, no dependencies on incomplete tasks)
- **[Story]**: Maps to user stories in `spec.md` (`[US1]`, `[US2]`, `[US3]`, `[US4]`)
- All paths are relative to repository root

---

## Phase 1: Setup (Shared Infrastructure)

**Purpose**: Preparar variáveis de ambiente, estrutura do microserviço open source `services/tts` e integração ao Docker Compose (perfil `voice`).

- [X] T001 [P] Adicionar variáveis `WHISPER_URL=http://localhost:8080`, `TTS_KOKORO_URL=http://localhost:8880`, `TTS_PIPER_URL=`, `DEEPGRAM_API_KEY=` e `OLLAMA_BASE_URL=http://localhost:11434/v1` em `.env.example` e `apps/voice-gateway/.env-example`
- [X] T002 [P] Criar estrutura inicial do microserviço `services/tts/Dockerfile` e `services/tts/requirements.txt` (Python 3.11, FastAPI, Uvicorn, `kokoro-onnx`, `piper-tts`, `soundfile`, `numpy`)
- [X] T003 Adicionar serviço `tts` sob `profiles: ["voice"]` na porta `8880` com healthcheck `/healthz` e volume de cache ONNX em `docker-compose.yml`

---

## Phase 2: Foundational (Blocking Prerequisites)

**Purpose**: Contratos compartilhados, normalização do novo motor `pipeline`, utilitário de quebra incremental de frases e persistência/mascaramento de `pipelineConfig` nos tenants.

**⚠️ CRITICAL**: Nenhuma User Story deve começar antes desta fase estar concluída.

- [X] T004 Adicionar `STS_ENGINES` incluindo `'pipeline'`, enums `PIPELINE_STT_PROVIDERS` (`'whisper_local' | 'whisper_live' | 'deepgram' | 'openai_compatible'`), `PIPELINE_LLM_PROVIDERS` (`'openai' | 'ollama' | 'vllm' | 'gemini' | 'groq' | 'openai_compatible'`), `PIPELINE_TTS_PROVIDERS` (`'kokoro' | 'piper' | 'elevenlabs' | 'openai_compatible'`), `VoicePipelineConfigSchema` (`temperature` 0.0–1.5 padrão `0.4`, `maxTokens` 32–1024 padrão `220`, `speed` 0.5–2.0 padrão `1.0`, `bargeInEnabled` padrão `true`, `sentenceMinChars` padrão `18`, `vadSilenceMs` 150–1500 padrão `320`) e `DEFAULT_MODULAR_PIPELINE_PRESET` em `packages/shared/src/index.ts` e regenerar schemas com `npm run contracts -w @voll/shared`
- [X] T005 [P] Atualizar `VALID_ENGINES` e `normalizeStsEngine()` para reconhecer `'pipeline'` preservando `'openai'`, `'openai_live'` e `'elevenlabs'` em `apps/voice-gateway/utils/openai-session-params.js`
- [X] T006 [P] Implementar acumulador incremental de frases PT-BR (quebra em `. ? ! ; :` respeitando `sentenceMinChars`, abreviações comuns e valores em `R$`) em `apps/voice-gateway/media/pipeline/sentence-chunker.js`
- [X] T007 Atualizar persistência, validação e sanitização de `pipelineConfig` (mascarando `stt.apiKey`, `llm.apiKey` e `tts.apiKey` com `hasSttApiKey`/`hasLlmApiKey`/`hasTtsApiKey` e `*ApiKeyMasked`, preservando segredos existentes quando omitidos no update) em `apps/voice-gateway/utils/tenant-manager.js`

**Checkpoint**: Contratos compartilhados, normalização de engine, chunker de sentenças e persistência segura de tenants prontos.

---

## Phase 3: User Story 1 - Operar Canal e Agente Modular Exemplo Pronto para Uso (Priority: P1) 🎯 MVP

**Goal**: Entregar o fluxo conversacional completo do pipeline modular (`Whisper Local → GPT-4o mini SSE → Kokoro-82M PT-BR`) com *barge-in* imediato e provisionar de forma idempotente o agente e o canal padrão exemplo prontos para teste.

**Independent Test**: Subir `whisper` (`:8080`) e `tts` (`:8880`), abrir `/canais`, localizar `Canal Modular Exemplo · Whisper + Kokoro-82M + GPT-4o mini` e concluir uma chamada de voz em PT-BR no `/webrtc-demo` validando compreensão, voz `pf_dora` e *barge-in*.

### Implementation for User Story 1

- [X] T008 [P] [US1] Implementar endpoints `GET /healthz`, `GET /v1/voices` (`pf_dora`, `pm_alex`) e `POST /v1/audio/speech` (OpenAI-compatible, `response_format: "pcm" | "wav"`, `sample_rate: 24000`, cabeçalho `X-Synthesis-Ms`) com motor Kokoro-82M em `services/tts/main.py`
- [X] T009 [P] [US1] Implementar `WhisperLocalSttAdapter` reutilizando `apps/voice-gateway/media/whisper-client.js` (e HTTP fallback para `WHISPER_URL`) em `apps/voice-gateway/media/pipeline/stt-adapters.js`
- [X] T010 [P] [US1] Implementar `OpenAiCompatibleLlmAdapter` (`POST /chat/completions` com `stream: true`, SSE incremental, cancelamento via `AbortSignal` e leitura de `usage`) em `apps/voice-gateway/media/pipeline/llm-adapter.js`
- [X] T011 [P] [US1] Implementar `KokoroTtsAdapter` / `OpenAiCompatibleTtsAdapter` (`POST /v1/audio/speech` retornando PCM streaming com reamostragem para 8kHz/16kHz via `AudioResampler` e cancelamento via `AbortSignal`) em `apps/voice-gateway/media/pipeline/tts-adapters.js`
- [X] T012 [US1] Implementar `ModularPipelineBridge` integrando `FrameVAD`, `WhisperLocalSttAdapter`, `OpenAiCompatibleLlmAdapter`, `SentenceChunker`, `KokoroTtsAdapter`, `CallRecorder` (fail-open) e *barge-in* por `AbortController` em `apps/voice-gateway/media/pipeline/modular-pipeline-bridge.js` (depende de T006, T009, T010, T011)
- [X] T013 [US1] Rotear `engine === 'pipeline'` para `ModularPipelineBridge` em `createAiBridge()` sem alterar `openai`, `openai_live` ou `elevenlabs` em `apps/voice-gateway/index.js`
- [X] T014 [US1] Registrar o agente padrão exemplo `pipeline-whisper-kokoro-4omini` (`Agente Modular · Whisper Local + Kokoro-82M + GPT-4o mini`, `stsEngine: 'pipeline'`, `stt.provider: 'whisper_local'`, `llm.provider: 'openai'`, `llm.model: 'gpt-4o-mini'`, `tts.provider: 'kokoro'`, `tts.voiceId: 'pf_dora'`) em `apps/voice-gateway/utils/tenant-manager.js`
- [X] T015 [US1] Provisionar de forma idempotente o canal padrão exemplo `Canal Modular Exemplo · Whisper + Kokoro-82M + GPT-4o mini` (`channel_type: 'WEBRTC'`, `provider: 'WEBRTC_NATIVE'`, `webrtcMode: 'BOTH'`, `tenantId: 'pipeline-whisper-kokoro-4omini'`, `pipelinePreset: 'whisper_local+gpt-4o-mini+kokoro_82m'`) em `apps/api/src/db/seed.ts` e expor `pipelinePreset` no `connectionDto()` em `apps/api/src/modules/catalog.ts`
- [X] T016 [US1] Exibir badges resumo da stack modular (`STT`, `LLM`, `TTS`) nos cards de canais vinculados a agentes modulares em `apps/web/src/pages/Channels.tsx`

**Checkpoint (MVP)**: Canal e agente padrão exemplo funcionam ponta a ponta com Whisper Local + GPT-4o mini + Kokoro-82M em PT-BR.

---

## Phase 4: User Story 2 - Montar Agentes e Canais com Escolha Independente de STT, LLM e TTS (Priority: P1)

**Goal**: Permitir escolher separadamente qualquer provedor open source ou cloud nas 3 camadas (STT, LLM, TTS), testar prévia de voz PT-BR (incluindo Kokoro-82M e Piper) e vincular agentes modulares a novos canais na UI de alta densidade com tooltips `(?)`.

**Independent Test**: Criar um novo agente modular na tela `Agentes de Voz` escolhendo STT, LLM e TTS separadamente (ex.: `Whisper Local` + `Ollama` + `Piper`), reproduzir a prévia de voz em PT-BR, salvar verificando mascaramento de chaves e vincular a um novo canal.

### Implementation for User Story 2

- [X] T017 [P] [US2] Adicionar `WhisperLiveSttAdapter` (WebSocket streaming), `DeepgramSttAdapter` (`wss://api.deepgram.com/v1/listen`, `language=pt-BR`, `endpointing=300`) e `OpenAiCompatibleSttAdapter` (`/v1/audio/transcriptions`) na factory de STT em `apps/voice-gateway/media/pipeline/stt-adapters.js`
- [X] T018 [P] [US2] Adicionar suporte a Piper (`pt_BR-faber-medium` e vozes ONNX PT-BR) em `services/tts/main.py` e implementar `PiperTtsAdapter` e `ElevenLabsTtsAdapter` (`eleven_flash_v2_5`, `ulaw_8000` / `pcm_16000`) em `apps/voice-gateway/media/pipeline/tts-adapters.js`
- [X] T019 [P] [US2] Adicionar presets de `baseUrl` para `ollama` (`http://localhost:11434/v1`), `vllm`, `gemini`, `groq` e `openai_compatible` em `apps/voice-gateway/media/pipeline/llm-adapter.js`
- [X] T020 [US2] Estender endpoint de prévia de voz `POST /v1/voice-preview` e proxy `POST /api/telephony/voice-preview` para suportar `provider: 'kokoro' | 'piper' | 'openai_compatible'` retornando áudio PT-BR em `apps/voice-gateway/utils/api-router.js` e `apps/api/src/modules/telephony.ts`
- [X] T021 [US2] Adicionar opção `Pipeline Modular (Open Source / Personalizado)` no seletor `stsEngine`, os 3 blocos independentes (STT, LLM, TTS) com orientações exclusivamente em tooltips `(?)`, botão de preset rápido (`Whisper Local + Kokoro-82M + GPT-4o mini`) e botão de prévia de voz em `apps/web/src/pages/VoiceAgents.tsx`
- [X] T022 [US2] Exibir indicação de motor modular no seletor de Agente de Voz padrão ao criar ou editar canais `WEBRTC` e `VOICE` em `apps/web/src/components/ChannelFormModal.tsx`

**Checkpoint**: Administradores podem montar livremente combinações open source ou híbridas de STT, LLM e TTS, ouvir prévia de voz e vincular a novos canais.

---

## Phase 5: User Story 3 - Performance Conversacional Equivalente à Nuvem com Execução de Ações (Priority: P2)

**Goal**: Garantir fluidez conversacional equivalente à nuvem sob carga real — execução de *tool calling* (`transferHuman`, `spam`), *barge-in* resiliente a rajadas (< 300 ms), filtro de silêncio/ruído e cumprimento determinístico de `maxDurationSec` e `maxConcurrentCalls`.

**Independent Test**: Executar roteiro automatizado multi-turno com respostas longas, duas interrupções consecutivas em < 1 s, pedido de transferência humana e limite de duração, confirmando corte imediato e liberação de recursos.

### Implementation for User Story 3

- [X] T023 [US3] Integrar *tool calling* em streaming (`tools` no request SSE e execução via `apps/voice-gateway/utils/tool-executor.js` para `transferHuman`, `spam` e ferramentas customizadas do tenant) em `apps/voice-gateway/media/pipeline/llm-adapter.js` e `apps/voice-gateway/media/pipeline/modular-pipeline-bridge.js`
- [X] T024 [US3] Reforçar *barge-in* em rajada (token de geração por turno descartando frases/frames obsoletos), supressão de silêncio/ruído curto antes do STT e enforcement determinístico de `maxDurationSec` e `maxConcurrentCalls` com limpeza de streams em `apps/voice-gateway/media/pipeline/modular-pipeline-bridge.js`
- [X] T025 [US3] Criar suíte de testes unitários cobrindo `SentenceChunker`, streaming `STT → LLM → TTS`, *barge-in* (< 300 ms e rajadas), *tool calling* (`transferHuman`), limpeza em `maxDurationSec` e roteamento em `createAiBridge()` em `apps/voice-gateway/test/modular-pipeline.test.js`

**Checkpoint**: Pipeline modular atinge paridade funcional e de fluidez com os motores S2S em nuvem.

---

## Phase 6: User Story 4 - Visibilidade de Latência por Etapa e Economia de Custo por Chamada (Priority: P2)

**Goal**: Medir e expor latência segmentada por etapa (`sttLatencyMs`, `llmFirstSentenceMs`, `ttsFirstAudioMs`, `timeToFirstAudioMs`), contabilizar custo zero para componentes locais/open source e oferecer teste de saúde individual das 3 camadas.

**Independent Test**: Executar teste de saúde das 3 camadas na UI/API e validar nos registros de uma chamada concluída a presença das métricas de latência segmentadas e do custo separado por componente.

### Implementation for User Story 4

- [X] T026 [P] [US4] Estender contabilização de custo por componente (`stt`, `llm`, `tts`, zerando custo variável de API externa para `whisper_local`, `whisper_live`, `kokoro`, `piper`, `ollama`, `vllm`) em `apps/voice-gateway/utils/ai-cost-tracker.js`
- [X] T027 [US4] Emitir `ModularTurnMetrics` (`callId`, `turnIndex`, `sttLatencyMs`, `llmFirstSentenceMs`, `ttsFirstAudioMs`, `timeToFirstAudioMs`, `bargeInTriggered`, `bargeInStopMs`, `estimatedCostUsd`) para `callHistoryManager`, `live-monitor` e `aiCostTracker` em `apps/voice-gateway/media/pipeline/modular-pipeline-bridge.js`
- [X] T028 [US4] Implementar endpoint de saúde por camada `POST /v1/tenants/pipeline-health` no gateway (`apps/voice-gateway/utils/api-router.js`) e proxy autenticado (`CAN.admin`) `POST /api/telephony/tenants/pipeline-health` em `apps/api/src/modules/telephony.ts`
- [X] T029 [US4] Adicionar botão **Testar saúde das camadas (STT / LLM / TTS)** exibindo status e latência individual de cada componente em `apps/web/src/pages/VoiceAgents.tsx`
- [X] T030 [US4] Criar testes de integração/contrato da API validando `VoicePipelineConfigSchema`, mascaramento de segredos por camada, `/api/telephony/tenants/pipeline-health` e provisionamento idempotente do canal padrão exemplo em `apps/api/test/modular-pipeline-api.test.ts`

**Checkpoint**: Supervisores conseguem auditar latência por etapa e comprovar a redução de custo ≥ 80% do stack open source.

---

## Phase 7: Polish & Cross-Cutting Concerns

**Purpose**: Documentação operacional, quality gates da Constituição e validação final do `quickstart.md`.

- [X] T031 [P] Atualizar documentação do pipeline modular, variáveis `WHISPER_URL` / `TTS_KOKORO_URL` e serviço `services/tts` em `README.md` e `agentes.md`
- [X] T032 Executar todos os quality gates: `npm run contracts:check -w @voll/shared`, `npm run typecheck -w @voll/shared`, `npm run typecheck -w apps/api`, `npm run check:gateway`, `npm run build -w apps/api`, `npx --workspace=apps/web vite build` e testes em `apps/voice-gateway/test/modular-pipeline.test.js` e `apps/api/test/architecture-map.test.ts`

---

## Dependencies & Execution Order

### Phase Dependencies

- **Phase 1 (Setup)**: Sem dependências — pode começar imediatamente.
- **Phase 2 (Foundational)**: Depende de Phase 1 — **bloqueia** todas as User Stories.
- **Phase 3 (US1 - P1 🎯 MVP)**: Depende de Phase 2.
- **Phase 4 (US2 - P1)**: Depende de Phase 2 (e reutiliza `stt-adapters.js`, `llm-adapter.js`, `tts-adapters.js` criados em US1).
- **Phase 5 (US3 - P2)**: Depende de US1 (`modular-pipeline-bridge.js`).
- **Phase 6 (US4 - P2)**: Depende de US1 (`modular-pipeline-bridge.js`); T026 e T028 podem rodar em paralelo com US3.
- **Phase 7 (Polish)**: Depende das histórias desejadas concluídas.

### Parallel Opportunities

- **Phase 1:** `T001` e `T002` em paralelo.
- **Phase 2:** `T005` e `T006` em paralelo após `T004`.
- **Phase 3 (US1):** `T008` (`services/tts`), `T009` (STT), `T010` (LLM) e `T011` (TTS) rodam totalmente em paralelo antes de `T012` (`ModularPipelineBridge`).
- **Phase 4 (US2):** `T017`, `T018` e `T019` em paralelo.
- **Phase 6 (US4):** `T026` (`ai-cost-tracker.js`) e `T028` (`pipeline-health`) em paralelo.

### Parallel Example: User Story 1 (MVP)

```bash
# Adapters e serviço TTS em paralelo (arquivos distintos):
Task T008: services/tts/main.py (Kokoro-82M /v1/audio/speech)
Task T009: apps/voice-gateway/media/pipeline/stt-adapters.js (WhisperLocal)
Task T010: apps/voice-gateway/media/pipeline/llm-adapter.js (OpenAI-Compat SSE)
Task T011: apps/voice-gateway/media/pipeline/tts-adapters.js (Kokoro streaming)
```

---

## Implementation Strategy

### MVP First (User Story 1 Only)

1. Concluir Phase 1 (`T001`–`T003`) + Phase 2 (`T004`–`T007`).
2. Concluir Phase 3 (`T008`–`T016`) — entrega o serviço Kokoro-82M, o `ModularPipelineBridge` com *barge-in* e o **Canal Modular Exemplo (`Whisper Local + Kokoro-82M + GPT-4o mini`)** pronto para testar no navegador.
3. Validar latência (≤ 1,2 s p50) e custo antes de expandir os demais provedores.

### Incremental Delivery

1. **MVP (US1):** Engine modular + Kokoro-82M + Canal/Agente Exemplo.
2. **Flexibilidade total (US2):** Todos os provedores STT/LLM/TTS (Deepgram, WhisperLiveKit, Ollama/vLLM, Piper, ElevenLabs) + UI modular + prévia de voz.
3. **Robustez de produção (US3):** *Tool calling* em streaming, *barge-in* em rajada e testes unitários do gateway.
4. **Governança e ROI (US4):** Telemetria por etapa, custo zero open source e teste de saúde das 3 camadas.
