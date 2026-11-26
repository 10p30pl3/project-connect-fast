---

description: "Actionable, dependency-ordered task list for 012-inworld-sts-agent (Inworld STS & Cartesia)"
---

# Tasks: Novos Canais de Agentes de Voz — Inworld STS e Cartesia

**Input**: Design documents from `/specs/012-inworld-sts-agent/`

**Prerequisites**: `plan.md` (required), `spec.md` (required for user stories), `research.md`, `data-model.md`, `contracts/api-contracts.md`, `quickstart.md`

**Organization**: Tasks are grouped by user story (`US1`–`US4`) to enable independent implementation, testing, and incremental delivery.

## Format: `[ID] [P?] [Story] Description`

- **[P]**: Can run in parallel (different files, no dependencies on incomplete tasks)
- **[Story]**: Which user story this task belongs to (`[US1]`, `[US2]`, `[US3]`, `[US4]`)
- Include exact repository-relative file paths in every task description

---

## Phase 1: Setup (Shared Infrastructure)

**Purpose**: Documentar variáveis de ambiente dos novos provedores e catalogar seus metadados padrão no gerenciador de provedores.

- [X] T001 [P] Documentar variáveis `INWORLD_API_KEY=`, `CARTESIA_API_KEY=` e `CARTESIA_API_VERSION=2026-08-14` em `.env.example` e `apps/voice-gateway/.env-example`
- [X] T002 [P] Registrar provedores padrão `inworld` (`inworld-tts-2`, `inworld-tts-2-flash`, `inworld-tts-1.5-max`, `inworld-tts-1.5-mini`, voz padrão `'Clive'`, fallback `process.env.INWORLD_API_KEY`) e `cartesia` (`sonic-3.6`, `sonic-3`, `sonic-2`, `sonic-turbo`, voz padrão `'db6b0ed5-d5d3-463d-ae85-518a07d3c2b4'`, fallback `process.env.CARTESIA_API_KEY`) com merge idempotente quando `ai-providers.json` já existir em `apps/voice-gateway/utils/ai-provider-manager.js`

---

## Phase 2: Foundational (Blocking Prerequisites)

**Purpose**: Contratos compartilhados, schemas Zod/AJV, normalização de engines, persistência segura e redação de segredos obrigatórios antes de qualquer história de usuário.

**⚠️ CRITICAL**: Nenhuma User Story deve começar antes desta fase estar concluída.

- [X] T003 Estender `STS_ENGINES` para `['openai', 'openai_live', 'elevenlabs', 'pipeline', 'inworld', 'cartesia']`, atualizar `STS_ENGINE_LABEL`, adicionar `INWORLD_TTS_MODELS` (`'inworld-tts-2' | 'inworld-tts-2-flash' | 'inworld-tts-1.5-max' | 'inworld-tts-1.5-mini'`), `CARTESIA_MODES` (`'direct' | 'agent'`), `CARTESIA_TTS_MODELS` (`'sonic-3.6' | 'sonic-3' | 'sonic-2' | 'sonic-turbo'`), `CARTESIA_STT_MODELS` (`'ink-2' | 'ink-whisper'`), `InworldConfigSchema` (`model` max 120 default `'openai/gpt-4o-mini'`, `voiceId` 1..120 default `'Clive'`, `ttsModel` default `'inworld-tts-2'`, `speed` 0.5–1.5 default `1.0`, `vadType` `'semantic_vad' | 'server_vad'` default `'semantic_vad'`, `vadEagerness` `'low' | 'medium' | 'high' | 'auto'` default `'medium'`, `interruptResponse` boolean default `true`, `apiKey` opcional, `hasApiKey`, `apiKeyMasked`), `CartesiaConfigSchema` (`mode` `'direct' | 'agent'` default `'direct'`, `agentId` nullable max 120 obrigatório via `superRefine` quando `mode === 'agent'`, `voiceId` max 120 default `'db6b0ed5-d5d3-463d-ae85-518a07d3c2b4'`, `ttsModel` default `'sonic-3.6'`, `speed` 0.5–1.5 default `1.0`, `emotion` nullable default `'neutral'`, `sttModel` `'ink-2' | 'ink-whisper'` default `'ink-2'`, `language` `'pt' | 'en' | 'es' | 'auto'` default `'pt'`, `llmProvider` `PIPELINE_LLM_PROVIDERS` default `'openai'`, `llmModel` default `'gpt-4o-mini'`, `llmBaseUrl` URL opcional, `apiVersion` default `'2026-08-14'`, `apiKey`/`hasApiKey`/`apiKeyMasked`, `llmApiKey`/`hasLlmApiKey`/`llmApiKeyMasked`), `DEFAULT_INWORLD_CONFIG`, `DEFAULT_CARTESIA_CONFIG` e incluir `inworldConfig` e `cartesiaConfig` em `VoiceAgentTenantSchema` e `VoiceAgentSchema` em `packages/shared/src/index.ts`, regenerando `packages/shared/contracts/` via `npm run contracts -w @voll/shared`
- [X] T004 [P] Atualizar `VALID_ENGINES` e `normalizeStsEngine()` para incluir `'inworld'` e `'cartesia'` e adicionar helper puro `buildInworldSessionUpdate(tenant, opts)` (montando `session.type: 'realtime'`, `model`, `instructions`, `audio.input.turn_detection`, `audio.output: { voice, model, speed }` e `tools`) em `apps/voice-gateway/utils/openai-session-params.js`
- [X] T005 [P] Implementar `getDefaultInworldConfig()`, `getDefaultCartesiaConfig()`, `mergeInworldConfig()` e `mergeCartesiaConfig()` preservando `apiKey` e `llmApiKey` existentes quando a entrada vier vazia, omitida ou mascarada (`••••`/`***`) em `apps/voice-gateway/utils/tenant-manager.js`
- [X] T006 [P] Estender `redactTenant()` para remover `inworldConfig.apiKey`, `cartesiaConfig.apiKey` e `cartesiaConfig.llmApiKey` e devolver apenas `hasApiKey`/`apiKeyMasked` e `hasLlmApiKey`/`llmApiKeyMasked` em `apps/voice-gateway/utils/voll-contract.js`
- [X] T007 [P] Sanitizar `inworldConfig.apiKey`, `cartesiaConfig.apiKey` e `cartesiaConfig.llmApiKey` antes de gravar registros `audit()` em `POST /telephony/tenants` e `PUT /telephony/tenants/:id` em `apps/api/src/modules/telephony.ts`
- [X] T008 [P] Atualizar `engineValid` usando `STS_ENGINES` em `apps/api/src/lib/telephony-setup.ts` e propagar `inworldConfig` / `cartesiaConfig` (sem segredos) em `toTenant()` em `apps/api/src/modules/voice-agent.ts`

**Checkpoint**: Contratos Zod/AJV, normalização de engines, persistência e mascaramento completo de credenciais prontos para suportar todas as histórias.

---

## Phase 3: User Story 1 - Configurar Agentes e Canais com Motores Inworld STS e Cartesia (Priority: P1) 🎯 MVP

**Goal**: Permitir cadastrar, testar conectividade e prévia de voz, proteger credenciais e vincular agentes `Inworld STS` e `Cartesia` (`mode: 'direct'` e `mode: 'agent'`) a canais de atendimento em UI PT-BR de alta densidade com tooltips `(?)`.

**Independent Test**: Acessar **Agentes de Voz**, criar um agente `Inworld STS` e um agente `Cartesia` (modos direto e gerenciado), executar **Testar conectividade** e **Ouvir prévia**, salvar verificando mascaramento das chaves e vincular ambos a canais em **Canais** / **Ramais** exibindo motor e voz/agente corretamente.

### Implementation for User Story 1

- [X] T009 [P] [US1] Implementar endpoint unificado `POST /v1/tenants/provider-health` validando credenciais (agente ou fallback env), conectividade Inworld (WS/TTS) e Cartesia (`agentId` no modo `agent`; `Sonic` + `Ink` + LLM no modo `direct`), retornando `ok`, `stsEngine`, `latencyMs`, `checks` e códigos `auth_failed`, `agent_not_found`, `llm_unreachable`, `timeout` em `apps/voice-gateway/utils/api-router.js`
- [X] T010 [US1] Adicionar proxy `POST /telephony/tenants/provider-health` (`manageGuard`) e estender `POST /telephony/voice-preview` para suportar `engine: 'inworld'` (`POST https://api.inworld.ai/tts/v1/voice` com `Authorization: Basic` e payload plano `text`, `voiceId`, `modelId`, `audioConfig`) e `engine: 'cartesia'` (`POST https://api.cartesia.ai/tts/bytes` com `Authorization: Bearer`, `Cartesia-Version`, `output_format.container: 'wav'`, permitindo `tenantId` opcional sem expor chave) em `apps/api/src/modules/telephony.ts` (depende de T009)
- [X] T011 [P] [US1] Atualizar `StsEngine` (`'openai' | 'openai_live' | 'elevenlabs' | 'pipeline' | 'inworld' | 'cartesia'`), tipos `InworldConfig` / `CartesiaConfig` e campos opcionais em `Tenant` em `apps/web/src/pages/telephony/types.tsx`
- [X] T012 [P] [US1] Criar componente de alta densidade PT-BR `apps/web/src/components/InworldConfigPanel.tsx` com explicações exclusivamente em tooltips `(?)`, campo mascarado de `apiKey`, `model`, `voiceId`, `ttsModel`, `speed`, `vadType`, `vadEagerness`, `interruptResponse` e botões **Testar conectividade** e **Ouvir prévia**
- [X] T013 [P] [US1] Criar componente de alta densidade PT-BR `apps/web/src/components/CartesiaConfigPanel.tsx` com explicações exclusivamente em tooltips `(?)`, seletor `mode` (`'direct' | 'agent'`), `agentId` condicional, campos de voz (`voiceId`, `ttsModel`, `speed`, `emotion`), STT (`sttModel`, `language`), LLM (`llmProvider`, `llmModel`, `llmBaseUrl`, `llmApiKey` mascarada), `apiVersion`, `apiKey` mascarada e botões **Testar conectividade** e **Ouvir prévia**
- [X] T014 [US1] Integrar `'inworld'` e `'cartesia'` no seletor `stsEngine`, `TenantForm`, estado inicial/edição sem sobrescrever chaves mascaradas e renderização de `InworldConfigPanel` / `CartesiaConfigPanel` em `apps/web/src/pages/telephony/TenantsTab.tsx` (depende de T011, T012, T013)
- [X] T015 [P] [US1] Atualizar contadores e resumo por motor em `apps/web/src/pages/VoiceAgents.tsx` e exibição clara do motor (`Inworld STS` / `Cartesia`) e voz ou `agentId` em `apps/web/src/pages/telephony/ExtensionsTab.tsx`
- [X] T016 [P] [US1] Exibir badges resumo de motor (`Inworld STS` / `Cartesia`) e voz/agente nos cards e tabela de canais em `apps/web/src/pages/Channels.tsx` e no seletor de agente de voz padrão em `apps/web/src/components/ChannelFormModal.tsx`

**Checkpoint (MVP Cadastro & Validação)**: Administradores configuram, protegem chaves, testam saúde/prévia de voz e vinculam agentes `Inworld STS` e `Cartesia` em todos os canais.

---

## Phase 4: User Story 2 - Conduzir Chamadas em Tempo Real com Áudio Bidirecional, Barge-in e Ações de Atendimento (Priority: P1)

**Goal**: Atender chamadas em tempo real (WebRTC, WhatsApp Calling e telefonia SIP) nos motores `Inworld STS` e `Cartesia` (`agent` e `direct`) com saudação automática, áudio simultâneo em PT-BR, *barge-in* (< 300 ms), ações operacionais (`transferHuman`, `spam`, tools customizadas), conformidade acústica obrigatória e respeito determinístico a `maxDurationSec` e `maxConcurrentCalls`.

**Independent Test**: Realizar chamadas reais (ou testes unitários com WebSockets mockados para protocolos Inworld e Cartesia) validando saudação inicial com `bargeinGraceSec`, diálogo multi-turno PT-BR, interrupção em rajada (< 300 ms), acionamento de `transferHuman`/`spam` e corte rígido em `maxDurationSec`.

### Implementation for User Story 2

- [X] T017 [P] [US2] Implementar `InworldS2SBridge` em `apps/voice-gateway/media/inworld-s2s-bridge.js` conectando em `wss://api.inworld.ai/api/v1/realtime/session?key=<callId>&protocol=realtime` (`Authorization: Basic`), enviando `buildInworldSessionUpdate`, convertendo PCM24k/16k ↔ 8kHz/μ-law via `apps/voice-gateway/utils/audio-resampler.js`, reproduzindo saudação automática (`response.create` + `bargeinGraceSec`), aplicando *barge-in* determinístico (< 300 ms com `response.cancel` e flush `WsMediaBridge`), executando `transferHuman`/`spam`/`executeCustomTool`, cumprindo todos os 5 requisitos de `apps/voice-gateway/.agents/rules/ai-sts-pipeline-standard.md` e impondo `maxDurationSec` e liberação de recursos no encerramento
- [X] T018 [P] [US2] Implementar `CartesiaS2SBridge` dual-mode em `apps/voice-gateway/media/cartesia-s2s-bridge.js` suportando modo `agent` (`wss://api.cartesia.ai/agents/stream/{agent_id}`, handshake `start`/`ack`, `media_input`/`media_output` em `pcm_mulaw` 8kHz / `pcm_s16le`, eventos `clear`, `transfer_call`/`end_call`) e modo `direct` (`wss://api.cartesia.ai/stt/turns/websocket` com `ink-2` e detecção `turn.end` → `OpenAiCompatibleLlmAdapter` de `apps/voice-gateway/media/pipeline/llm-adapter.js` + `SentenceChunker` de `apps/voice-gateway/media/pipeline/sentence-chunker.js` → `wss://api.cartesia.ai/tts/websocket` com `sonic-3.6` por `context_id` em `pcm_mulaw` 8kHz / `pcm_s16le`), incluindo saudação + `bargeinGraceSec`, *barge-in* (< 300 ms via cancelamento de contexto/`AbortController` + flush), `transferHuman`/`spam`/`executeCustomTool`, todos os 5 requisitos de `ai-sts-pipeline-standard.md` e `maxDurationSec`
- [X] T019 [US2] Atualizar `createAiBridge()`, mapeamento de `hangupReason` (`inworld`/`cartesia`), detalhes de chamada ativa e limpeza determinística em `activeBridges` e `maxConcurrentCalls` em `apps/voice-gateway/index.js` (depende de T017, T018)
- [X] T020 [US2] Garantir snapshot imutável da configuração do agente (`tenant`, `inworldConfig`, `cartesiaConfig`) no momento de instanciação da sessão para que edições ou troca de motor afetem apenas novas chamadas (**FR-015**) em `apps/voice-gateway/index.js`, `apps/voice-gateway/media/inworld-s2s-bridge.js` e `apps/voice-gateway/media/cartesia-s2s-bridge.js` (depende de T019)
- [X] T021 [US2] Criar suíte de testes unitários com mocks de WebSocket cobrindo `InworldS2SBridge`, `CartesiaS2SBridge` (`agent` e `direct`), `normalizeStsEngine`, `buildInworldSessionUpdate`, `redactTenant`, *barge-in* em rajada (< 300 ms), `transferHuman`/`spam`, falha de credencial/`agentId` e corte em `maxDurationSec` em `apps/voice-gateway/test/inworld-cartesia-bridges.test.js` (depende de T004, T006, T017, T018, T019)

**Checkpoint**: Chamadas em tempo real funcionam ponta a ponta em WebRTC, WhatsApp Calling e SIP tanto em `Inworld STS` quanto em `Cartesia` (`agent` e `direct`).

---

## Phase 5: User Story 3 - Monitorar, Auditar e Contabilizar Custos de Chamadas Inworld STS e Cartesia (Priority: P2)

**Goal**: Garantir visibilidade em tempo real no Monitor, gravação resiliente sem bloquear áudio, histórico com correlação (`callId`), métricas de latência e contabilização auditável de custos para `inworld` e `cartesia` até o `tenant_billing_ledger`.

**Independent Test**: Durante chamadas `Inworld STS` e `Cartesia`, acompanhar transcrição ao vivo no **Monitor em Tempo Real**; ao encerrar, conferir gravação, transcrição, latência, `hangupReason` no histórico e sincronização dos extratos `provider=inworld` e `provider=cartesia` no billing.

### Implementation for User Story 3

- [X] T022 [P] [US3] Estender `calculateTurnCost()`, `getSummary()` e `getStatements()` para calcular, catalogar e filtrar extratos de `provider: 'inworld'` (tokens/áudio ou estimativa por duração) e `provider: 'cartesia'` (duração de sessão/STT + caracteres Sonic + LLM no modo direto) em `apps/voice-gateway/utils/ai-cost-tracker.js`
- [X] T023 [P] [US3] Garantir registro correto de `stsEngine` (`'inworld'` / `'cartesia'`), `hangupReason` estruturado e estatísticas de latência por turno (`timeToFirstAudioMs`, `bargeInStopMs`) mantendo identificação do motor sem fallback indevido para `'openai'` em `apps/voice-gateway/utils/call-history-manager.js`
- [X] T024 [US3] Integrar emissão contínua de transcrição e status ao `LiveMonitor` (SSE), `CallRecorder` dual-stream `.wav` + `redactPii` sem bloquear áudio em caso de erro de disco/redação, métricas de latência e registro de custo no `aiCostTracker` em `apps/voice-gateway/media/inworld-s2s-bridge.js` e `apps/voice-gateway/media/cartesia-s2s-bridge.js` (depende de T017, T018, T022, T023)
- [X] T025 [US3] Consultar `/v1/ai-costs/statement?provider=inworld&limit=400` e `/v1/ai-costs/statement?provider=cartesia&limit=400` na rotina de sincronização e persistir entradas idempotentes no `tenant_billing_ledger` em `apps/api/src/modules/billing.ts` (depende de T022)
- [X] T026 [US3] Atualizar exibição do motor (`Inworld STS` / `Cartesia`), voz/agente, métricas de latência e transcrição no Monitor em Tempo Real e no Histórico de Chamadas em `apps/web/src/pages/telephony/CallsTab.tsx`

**Checkpoint**: Supervisores auditam chamadas em andamento e concluídas de ambos os motores com custos discriminados no ledger.

---

## Phase 6: User Story 4 - Alternar e Coexistir entre Inworld STS, Cartesia e Motores Existentes sem Regressão (Priority: P3)

**Goal**: Comprovar coexistência simultânea de todos os 6 motores (`openai`, `openai_live`, `elevenlabs`, `pipeline`, `inworld`, `cartesia`) no mesmo workspace, alternância segura de motor sem afetar chamadas em andamento e isolamento estrito de credenciais por workspace.

**Independent Test**: Executar suítes automatizadas de API e gateway exercitando criação/alternância de motores no mesmo workspace, redação em logs/DTOs e chamadas simultâneas entre motores existentes e os dois novos sem regressão.

### Implementation for User Story 4

- [X] T027 [P] [US4] Criar testes de contrato e integração da API cobrindo `STS_ENGINES`, validação de `InworldConfigSchema` e `CartesiaConfigSchema` (`agent` vs `direct`), redação de segredos em DTOs e `audit()`, `/api/telephony/tenants/provider-health`, `/api/telephony/voice-preview` e compatibilidade com motores existentes em `apps/api/test/inworld-cartesia-api.test.ts` (depende de T003, T007, T010, T025)
- [X] T028 [US4] Adicionar cenários de teste para coexistência simultânea de múltiplos motores no mesmo pool, alteração de motor/parâmetros com chamada ativa em curso (isolamento por snapshot **FR-015**) e isolamento multi-workspace de credenciais em `apps/voice-gateway/test/inworld-cartesia-bridges.test.js` (depende de T020, T021)

**Checkpoint**: Todos os 6 motores coexistem sem regressão e alterações em tempo de execução respeitam o isolamento por sessão.

---

## Phase 7: Polish & Cross-Cutting Concerns

**Purpose**: Verificação final de contratos, tipos, builds, suítes automatizadas e roteiro operacional completo.

- [X] T029 [P] Regenerar e validar JSON Schemas de contratos compartilhados com `npm run contracts -w @voll/shared` em `packages/shared/contracts/`
- [X] T030 [P] Executar verificação estática completa com `npm run typecheck` e `npm run check:gateway`
- [X] T031 Executar build e todas as suítes automatizadas (`npm run build`, `node --test apps/voice-gateway/test/*.test.js` e `npm test`) após concluir todas as edições (depende de T027, T028, T029, T030)
- [ ] T032 Executar a validação operacional de ponta a ponta descrita em `specs/012-inworld-sts-agent/quickstart.md` (Inworld STS, Cartesia Direto/Gerenciado, limites, auditoria/custo e zero regressão) — *pendente de credenciais ativas (`INWORLD_API_KEY` / `CARTESIA_API_KEY`) e ambiente de voz em execução para chamadas reais em nuvem*

---

## Dependencies & Execution Order

### Phase Dependencies

- **Setup (Phase 1)**: Sem dependências — iniciar imediatamente (`T001`, `T002` em paralelo).
- **Foundational (Phase 2)**: Depende da Phase 1 — **BLOQUEIA** todas as User Stories; iniciar por `T003`, seguido em paralelo por `T004`–`T008`.
- **User Story 1 (Phase 3 — P1)**: Depende da Phase 2 (`T003`–`T008`).
- **User Story 2 (Phase 4 — P1)**: Depende da Phase 2 (`T003`–`T006`); pode avançar em paralelo com a UI de US1 assim que Phase 2 terminar.
- **User Story 3 (Phase 5 — P2)**: Depende de US2 para métricas nos bridges (`T024`), enquanto `T022`, `T023`, `T025` e `T026` podem avançar em paralelo após Phase 2.
- **User Story 4 (Phase 6 — P3)**: Depende de US1, US2 e US3 para validação cruzada de regressão e alternância entre todos os motores.
- **Polish (Phase 7)**: Depende de todas as fases anteriores concluídas.

### Parallel Opportunities

- **Setup**: `T001` e `T002` em arquivos independentes.
- **Foundational**: Após `T003` (contratos), `T004`, `T005`, `T006`, `T007` e `T008` atuam em arquivos distintos e podem rodar em paralelo.
- **US1**: `T009`, `T011`, `T012`, `T013`, `T015` e `T016` em arquivos distintos antes da integração final em `T010` e `T014`.
- **US2**: `T017` (`inworld-s2s-bridge.js`) e `T018` (`cartesia-s2s-bridge.js`) em paralelo antes do roteamento `T019` e testes `T021`.
- **US3**: `T022` (`ai-cost-tracker.js`), `T023` (`call-history-manager.js`) e `T026` (`CallsTab.tsx`) em paralelo.
- **US4 & Polish**: `T027` e `T028` em paralelo; `T029` e `T030` em paralelo.

---

## Parallel Example: User Story 1 & User Story 2

```bash
# US1 - Painéis UI e Health Endpoint em paralelo após Phase 2:
Task: "T009 [P] [US1] POST /v1/tenants/provider-health em apps/voice-gateway/utils/api-router.js"
Task: "T011 [P] [US1] Tipos InworldConfig/CartesiaConfig em apps/web/src/pages/telephony/types.tsx"
Task: "T012 [P] [US1] InworldConfigPanel em apps/web/src/components/InworldConfigPanel.tsx"
Task: "T013 [P] [US1] CartesiaConfigPanel em apps/web/src/components/CartesiaConfigPanel.tsx"

# US2 - Implementação paralela dos dois bridges no gateway:
Task: "T017 [P] [US2] InworldS2SBridge em apps/voice-gateway/media/inworld-s2s-bridge.js"
Task: "T018 [P] [US2] CartesiaS2SBridge em apps/voice-gateway/media/cartesia-s2s-bridge.js"
```

---

## Implementation Strategy

### MVP First (User Story 1 + User Story 2 Core)

1. Concluir **Phase 1 (Setup)** + **Phase 2 (Foundational)** → Contratos, normalização e segurança prontos.
2. Concluir **Phase 3 (US1)** → Cadastro completo, teste de saúde, prévia de voz e vínculo em canais validados de forma independente.
3. Concluir **Phase 4 (US2)** → Chamadas bidirecionais funcionais em produção para **Inworld STS** e **Cartesia** (entrega funcional completa ponta a ponta).

### Incremental Delivery

1. Setup + Foundational → Fundação pronta.
2. **+ US1**: Agentes configuráveis, testáveis e vinculáveis na UI PT-BR (**Incremento 1**).
3. **+ US2**: Atendimento por voz completo com *barge-in*, ações e limites (**Incremento 2**).
4. **+ US3**: Monitor ao vivo, gravação, histórico e contabilização financeira no billing (**Incremento 3**).
5. **+ US4 + Polish**: Coexistência comprovada, suítes de regressão e validação `quickstart.md` (**Entrega Final**).

---

## Notes

- Tarefas `[P]` operam em arquivos distintos e não dependem de tarefas incompletas.
- Labels `[US1]`–`[US4]` rastreiam diretamente cada tarefa às histórias de `specs/012-inworld-sts-agent/spec.md`.
- Toda adição ou alteração em `packages/shared/src/index.ts` exige regenerar schemas (`npm run contracts -w @voll/shared`) antes de validar o `apps/voice-gateway`.
