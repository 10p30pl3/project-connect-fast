# Phase 0 Research — Novos Canais de Agentes de Voz (`Inworld STS` e `Cartesia`)

**Feature**: `012-inworld-sts-agent` | **Date**: 2026-11-25

---

## R1. Protocolo e Autenticação Inworld Realtime STS

- **Decision**: Conectar server-side pelo gateway de voz (`apps/voice-gateway/media/inworld-s2s-bridge.js`) em `wss://api.inworld.ai/api/v1/realtime/session?key=<callId>&protocol=realtime` utilizando autenticação `Authorization: Basic <INWORLD_API_KEY>` (credencial configurada em `tenant.inworldConfig.apiKey` com fallback para `process.env.INWORLD_API_KEY`). Após receber o evento `session.created`, enviar `session.update` contendo:
  - `session.type`: `"realtime"`
  - `session.model`: modelo conversacional via Realtime Router (padrão `"openai/gpt-4o-mini"`)
  - `session.instructions`: diretrizes comportamentais do agente
  - `session.output_modalities`: `["audio", "text"]`
  - `session.audio.input.turn_detection`: `{ type: "semantic_vad" | "server_vad", eagerness, create_response: true, interrupt_response: true }`
  - `session.audio.output`: `{ voice, model: "inworld-tts-2", speed }`
  - `session.tools`: definição das ferramentas operacionais (`transferHuman`, `spam` e ferramentas customizadas do agente).
  Para prévia de áudio sob demanda (`POST /api/telephony/voice-preview`) e teste de saúde, usar o endpoint REST `POST https://api.inworld.ai/tts/v1/voice` com payload plano (`text`, `voiceId`, `modelId`, `audioConfig`), tomando o cuidado explícito de não misturar a estrutura aninhada do WebSocket Realtime (`session.audio.output.*`) com os campos planos da API REST.
- **Rationale**:
  - A API Realtime da Inworld combina router LLM multi-modelo, TTS neural de baixíssima latência (`inworld-tts-2`, < 100 ms TTFB) e `semantic_vad` nativo numa única conexão bidirecional compatível com os eventos do padrão Realtime já dominado em `apps/voice-gateway/index.js`.
  - Manter a conexão na camada do gateway preserva telefonia SIP/FreeSWITCH, WebRTC/WhatsApp Calling unificados, gravação estéreo dual-stream, calibração Sonar 425Hz e imposição determinística de `maxDurationSec` e `maxConcurrentCalls`.
- **Alternatives considered**:
  - *Conexão WebRTC direta do navegador cliente para `api.inworld.ai` (JWT efêmero)*: rejeitada porque não atende troncos SIP, discador, WhatsApp Calling, `CallRecorder` dual-stream, Sonar/ECAPA nem controles in-call do gateway.
  - *Integrar Inworld apenas como mais um adaptador TTS dentro de `stsEngine: 'pipeline'`*: rejeitado porque descartaria o motor Speech-to-Speech nativo da Inworld com router e `semantic_vad`.

---

## R2. Arquitetura Dual-Mode da Cartesia (`mode: 'agent' | 'direct'`)

- **Decision**: Implementar `apps/voice-gateway/media/cartesia-s2s-bridge.js` (`stsEngine: 'cartesia'`) suportando dois modos operacionais sob o mesmo motor, espelhando a flexibilidade já consolidada em `ElevenLabsS2SBridge`:
  1. **Modo Agente Gerenciado (`cartesiaConfig.mode === 'agent'`, quando `agentId` é informado)**:
     - WebSocket bidirecional em `wss://api.cartesia.ai/agents/stream/{agent_id}` autenticado com token obtido/autorizado via `CARTESIA_API_KEY` (`Authorization: Bearer` e cabeçalho `Cartesia-Version`, padrão `"2026-08-14"`).
     - Handshake inicial enviando evento `start` e aguardando `ack` com `stream_id`; troca contínua de áudio em `media_input` / `media_output` codificado em `pcm_mulaw` (8 kHz) ou `pcm_s16le` (16 kHz); tratamento nativo de `clear` (limpeza instantânea de buffer no *barge-in*) e `transfer_call` / `end_call`.
  2. **Modo Direto na Plataforma (`cartesiaConfig.mode === 'direct'`, sem `agentId`)**:
     - Orquestração em streaming direto usando os modelos nativos da Cartesia sem depender de deploy externo em `cartesia-line`:
       - **STT**: Cartesia **Ink** (`wss://api.cartesia.ai/stt/turns/websocket`, modelo padrão `"ink-2"`, `encoding=pcm_s16le` ou `mulaw`, detecção nativa de fim de turno `turn.end`).
       - **LLM**: Reaproveitamento de `apps/voice-gateway/media/pipeline/llm-adapter.js` (SSE + *tool calling*) + `SentenceChunker` de `apps/voice-gateway/media/pipeline/sentence-chunker.js` para envio frase a frase com baixa latência e menor custo de manutenção.
       - **TTS**: Cartesia **Sonic** (`wss://api.cartesia.ai/tts/websocket`, modelo padrão `"sonic-3.6"`, `< 90 ms` TTFA, streaming incremental por `context_id`, `container: "raw"`, `encoding: "pcm_mulaw" | "pcm_s16le"`, velocidade e controle emocional, cancelamento imediato do `context_id` em *barge-in*).
     - Para prévia de voz (`POST /api/telephony/voice-preview`), usar `POST https://api.cartesia.ai/tts/bytes` com `output_format: { container: "wav", encoding: "pcm_s16le", sample_rate: 24000 }` e cabeçalhos `Authorization: Bearer` + `Cartesia-Version`.
- **Rationale**:
  - Clientes que já mantêm fluxos completos no **Cartesia Line / Managed Agents** conectam apenas informando o `agentId`.
  - Clientes que desejam gerenciar 100% do agente dentro do Voll Plan (instruções, saudação, ferramentas `transferHuman`/`spam`, idioma `pt-BR`, escolha de LLM e voz Cartesia) operam imediatamente via **Ink + LLM Adapter + Sonic** com latência competitiva (< 1,0 s p50) e zero código externo.
- **Alternatives considered**:
  - *Exigir obrigatoriamente `agentId` gerenciado na Cartesia*: rejeitado pois obrigaria administradores a criar, hospedar e versionar agentes externamente via CLI/SDK Python antes de atender uma chamada na plataforma.
  - *Executar microserviço Python `cartesia-line` como novo container*: rejeitado para evitar novo deploy/serviço e duplicação do controle acústico e telefônico que já vive no gateway Node.js.

---

## R3. Conformidade Acústica e Controles In-Call (`ai-sts-pipeline-standard.md`)

- **Decision**: Tanto `InworldS2SBridge` quanto `CartesiaS2SBridge` DEVEM implementar integralmente os 5 requisitos da regra obrigatória `apps/voice-gateway/.agents/rules/ai-sts-pipeline-standard.md`, seguindo a estrutura já adotada em `ElevenLabsS2SBridge` e `ModularPipelineBridge`:
  1. **Tom Inicial Sonar (425Hz por 500ms a -16dB)**: calibração inicial com `EnergyManager`, distinção `viva_voz` vs `fone`, ajuste adaptativo de `echo_cancellation`, `noise_suppression false`, `rtp_audio_in_level -3` e classificação do ambiente (`SILENCE`, `OFFICE`, `STREET`, `TV`).
  2. **Chaveamento Dinâmico de Filtro de Voz**: suporte a `atual`/`dsp`, `wespeaker`, `ecapa` e `none`, com comutação automática para `ECAPA` em ambientes ruidosos.
  3. **Proteção Dinâmica da Saudação Inicial (`bargeinGraceSec`)**: mute de leitura no FreeSWITCH durante a saudação inicial, cálculo exato da duração reproduzida e chamada de `openCustomerChannel` ao concluir a saudação.
  4. **Gravação Estéreo Dual-Stream (`.wav`) + Transcrição em Tempo Real (`.txt`, SSE e `LiveMonitor`)**: integração com `CallRecorder`, `callHistoryManager.recordCallUpdate` e `controlRecording` sempre em modo *fail-open* (Princípio III da Constituição), com redação via `redactPii`.
  5. **Controles In-Call Completos**: DTMF com debounce, `setMute`, `setHold`, `transfer` (`blind` e `refer`), `say`, `interruptAgent`, `AMD` via `WhisperSession`, rastreamento de custos em `aiCostTracker` e timers determinísticos de duração (`maxDurationSec` aviso + corte rígido).
- **Rationale**: Garante experiência consistente para o cliente final e para o supervisor independentemente do motor escolhido (`openai`, `elevenlabs`, `pipeline`, `inworld`, `cartesia`) e cumpre integralmente os Princípios III, VI e VII da Constituição.
- **Alternatives considered**: Bridges simplificados sem Sonar, filtros de crosstalk ou controles in-call — explicitamente proibido por `ai-sts-pipeline-standard.md`.

---

## R4. Adaptação de Áudio e Orçamento de Latência

- **Decision**:
  - Reutilizar as utilidades já existentes e sem novas dependências nativas em `apps/voice-gateway/utils/audio-resampler.js` (`StatefulResampler24to8`, `StatefulResampler16to8`, `StatefulReconstructionFilter8k`, `upsample8to16`, `linear16ToMulaw`, `mulawToLinear16`).
  - Para **Inworld STS**, receber/enviar PCM16 24 kHz (ou 16 kHz quando configurado) e converter em fluxo contínuo para 8 kHz μ-law / PCM8k para FreeSWITCH ou WebRTC sem bloqueio do event loop.
  - Para **Cartesia**, operar nativamente em `pcm_mulaw` 8 kHz na saída/entrada telefônica (eliminando reamostragem extra no tronco SIP 8 kHz) e `pcm_s16le` 16 kHz / 24 kHz quando o canal ou Ink/WebRTC exigir.
  - No *barge-in* (< 300 ms — **SC-002**): limpar imediatamente a fila de saída no `WsMediaBridge` (`clearPlaybackBuffer`), cancelar a resposta em andamento na Inworld (`response.cancel` / truncamento) ou cancelar `context_id` / processar `clear` na Cartesia (`AbortController` na LLM quando em modo direto).
- **Rationale**:
  - Orçamento alvo Inworld STS: endpointing `semantic_vad` (~200–350 ms) + geração router/LLM + TTFB `inworld-tts-2` (~90–150 ms) + transporte (~80–150 ms) = **~450–800 ms p50** (abaixo da meta **SC-001** ≤ 1,0 s p50 / ≤ 1,6 s p95).
  - Orçamento alvo Cartesia: `ink-2` turn detection (~180–300 ms) + LLM streaming 1ª frase (~200–350 ms) + `sonic-3.6` TTFA (~80–120 ms) + transporte = **~500–850 ms p50** (também dentro de **SC-001**).
- **Alternatives considered**: Processos externos de transcodificação (ex.: `ffmpeg`) — descartados por adicionarem latência fixa incompatível com TTFA ≤ 1,0 s e *barge-in* < 300 ms.

---

## R5. Segurança de Credenciais, Health Check Unificado e Billing

- **Decision**:
  - **Credenciais e Redação (Princípio V)**: Estender `tenant-manager.js`, `voll-contract.js` (`redactTenant`) e `apps/api/src/modules/telephony.ts` (`audit()`) para aceitar `inworldConfig.apiKey`, `cartesiaConfig.apiKey` e `cartesiaConfig.llmApiKey` apenas em escrita (`POST`/`PUT`), preservar chaves existentes quando o formulário reenviar valor mascarado (`isMasked`) e devolver somente `hasApiKey` / `apiKeyMasked` (e `hasLlmApiKey` / `llmApiKeyMasked`), omitindo quaisquer segredos de logs e eventos de auditoria.
  - **Health Check Unificado**: Adicionar `POST /v1/tenants/provider-health` no `api-router.js` (e proxy autenticado `POST /api/telephony/tenants/provider-health` em `apps/api/src/modules/telephony.ts`) validando autenticação, resolução de credenciais (agente vs fallback de ambiente), `agentId` na Cartesia quando modo `agent`, ou conectividade Ink + LLM + Sonic quando modo `direct`, devolvendo latência e erros estruturados (`auth_failed`, `agent_not_found`, `timeout`, `upstream_error`).
  - **Contabilização de Custos e Billing (Princípio VII)**: Estender `apps/voice-gateway/utils/ai-cost-tracker.js` com cálculo e extrato para `provider: 'inworld'` (tokens/áudio ou estimativa por duração quando o provedor não reportar tokens granulares) e `provider: 'cartesia'` (duração de sessão/STT + caracteres Sonic + tokens LLM no modo direto), expondo `/v1/ai-costs/statement?provider=inworld` e `?provider=cartesia`, e atualizar `apps/api/src/modules/billing.ts` para sincronizar ambos no `tenant_billing_ledger`.
- **Rationale**: Reutiliza a arquitetura já validada do módulo de cobrança e dos proxies `/api/telephony/*`, evitando migrations SQL destrutivas e garantindo paridade de faturamento por workspace.
- **Alternatives considered**: Criar tabelas separadas para credenciais ou custos por provedor — rejeitado pela complexidade desnecessária frente ao modelo unificado já existente em `tenant_billing_ledger` e `tenants`.
