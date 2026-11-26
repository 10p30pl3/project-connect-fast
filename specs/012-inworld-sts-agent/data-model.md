# Data Model — Novos Canais de Agentes de Voz (`Inworld STS` e `Cartesia`)

**Feature**: `012-inworld-sts-agent` | **Date**: 2026-11-25

> Nota: Nenhuma nova tabela SQL ou migration destrutiva é necessária. Os parâmetros dos novos motores residem no payload estruturado dos agentes (`VoiceAgentTenantSchema` persistido pelo `tenant-manager.js` e referenciado em `connections.config` JSONB), enquanto custos e histórico reutilizam `ai-cost-tracker.js`, `call-history-manager.js` e `tenant_billing_ledger`, todos governados por contratos Zod + JSON Schema em `packages/shared`.

---

## 1. Extensão do Enum `StsEngine`

Em `packages/shared/src/index.ts` e `apps/voice-gateway/utils/openai-session-params.js`:

- `STS_ENGINES`: `['openai', 'openai_live', 'elevenlabs', 'pipeline', 'inworld', 'cartesia'] as const`
- `STS_ENGINE_LABEL`:
  - `inworld`: `'Inworld STS (Realtime)'`
  - `cartesia`: `'Cartesia (Line / Sonic + Ink)'`

---

## 2. Entidades e Schemas

### 2.1 `InworldConfig` (anexado ao Tenant quando `stsEngine === 'inworld'`)

| Campo | Tipo | Obrigatório | Padrão (`DEFAULT_INWORLD_CONFIG`) | Regras de Validação / Segurança |
| :--- | :--- | :--- | :--- | :--- |
| `model` | string | Não | `'openai/gpt-4o-mini'` | Modelo conversacional aceito pelo Realtime Router Inworld (até 120 chars) |
| `voiceId` | string | Não | `'Clive'` | Identificador da voz no catálogo ou conta Inworld (`1..120` chars) |
| `ttsModel` | Enum | Não | `'inworld-tts-2'` | `'inworld-tts-2' \| 'inworld-tts-2-flash' \| 'inworld-tts-1.5-max' \| 'inworld-tts-1.5-mini'` |
| `speed` | number | Não | `1.0` | Velocidade da fala: `0.5` – `1.5` |
| `vadType` | Enum | Não | `'semantic_vad'` | `'semantic_vad' \| 'server_vad'` |
| `vadEagerness` | Enum | Não | `'medium'` | `'low' \| 'medium' \| 'high' \| 'auto'` |
| `interruptResponse` | boolean | Não | `true` | Quando `true`, fala do interlocutor interrompe resposta da IA (*barge-in*) |
| `apiKey` | string | Não | `undefined` | **Write-only**: aceita escrita (`POST`/`PUT`), fallback para `INWORLD_API_KEY`; omitida de respostas/logs |
| `hasApiKey` | boolean | Saída DTO | `false` | Indicador somente leitura se existe chave configurada no agente |
| `apiKeyMasked` | string \| null | Saída DTO | `null` | Versão mascarada (`••••XXXX`) exposta na leitura/listagem |

---

### 2.2 `CartesiaConfig` (anexado ao Tenant quando `stsEngine === 'cartesia'`)

| Campo | Tipo | Obrigatório | Padrão (`DEFAULT_CARTESIA_CONFIG`) | Regras de Validação / Segurança |
| :--- | :--- | :--- | :--- | :--- |
| `mode` | Enum | Sim | `'direct'` | `'agent'` (Agente gerenciado Line por ID) \| `'direct'` (Ink STT + LLM + Sonic TTS) |
| `agentId` | string \| null | Condicional | `null` | Obrigatório (`min(1)`, até 120 chars) quando `mode === 'agent'`; ignorado quando `mode === 'direct'` |
| `voiceId` | string | Condicional | `'db6b0ed5-d5d3-463d-ae85-518a07d3c2b4'` | UUID ou identificador da voz Cartesia Sonic (até 120 chars); recomendado PT-BR |
| `ttsModel` | Enum | Não | `'sonic-3.6'` | `'sonic-3.6' \| 'sonic-3' \| 'sonic-2' \| 'sonic-turbo'` |
| `speed` | number | Não | `1.0` | Velocidade da fala: `0.5` – `1.5` |
| `emotion` | Enum \| string \| null | Não | `'neutral'` | Expressividade/tom suportado pelo Sonic (ex.: `'neutral'`, `'content'`, `'excited'`, `'calm'`) |
| `sttModel` | Enum | Não | `'ink-2'` | `'ink-2' \| 'ink-whisper'` (usado no modo `direct` com detecção nativa de turno) |
| `language` | Enum | Não | `'pt'` | `'pt' \| 'en' \| 'es' \| 'auto'` (padrão português para agentes PT-BR) |
| `llmProvider` | Enum | Condicional | `'openai'` | `'openai' \| 'gemini' \| 'groq' \| 'ollama' \| 'vllm' \| 'openai_compatible'` (modo `direct`) |
| `llmModel` | string | Condicional | `'gpt-4o-mini'` | Identificador do modelo conversacional para o `llm-adapter.js` (modo `direct`) |
| `llmBaseUrl` | string (URL) | Não | `undefined` | Endpoint customizado opcional (ex.: Ollama/vLLM) no modo `direct` |
| `llmApiKey` | string | Não | `undefined` | **Write-only**: chave opcional do LLM no modo `direct`, fallback para chave global do provedor |
| `hasLlmApiKey` | boolean | Saída DTO | `false` | Indicador somente leitura de chave LLM configurada |
| `llmApiKeyMasked` | string \| null | Saída DTO | `null` | Versão mascarada (`••••XXXX`) da chave LLM |
| `apiVersion` | string | Não | `'2026-08-14'` | Cabeçalho `Cartesia-Version` (`YYYY-MM-DD`) |
| `apiKey` | string | Não | `undefined` | **Write-only**: chave da conta Cartesia, fallback para `CARTESIA_API_KEY` |
| `hasApiKey` | boolean | Saída DTO | `false` | Indicador somente leitura de chave Cartesia configurada |
| `apiKeyMasked` | string \| null | Saída DTO | `null` | Versão mascarada (`••••XXXX`) da chave Cartesia |

> Nota de compatibilidade retroativa: campos legados como `elevenlabsApiKey` e `openaiApiKey` permanecem intocados; `VoiceAgentTenantSchema` passa a incluir `inworldConfig?: InworldConfig` e `cartesiaConfig?: CartesiaConfig` como propriedades opcionais, garantindo zero quebra nos agentes existentes.

---

### 2.3 Regras de Redação e Preservação de Segredos

1. Na gravação (`POST /v1/tenants` ou `PUT /v1/tenants/:id`), se `apiKey` (ou `llmApiKey`) chegar vazia, omitida ou contendo padrão mascarado (`••••` / `***`), `tenant-manager.js` preserva a chave secreta já persistida no registro existente (se houver).
2. Na leitura (`GET /v1/tenants`, `GET /v1/tenants/:id`), `redactTenant()` em `apps/voice-gateway/utils/voll-contract.js` e `sanitizeTenant()` no `tenant-manager.js` removem os campos brutos `apiKey` e `llmApiKey` e retornam apenas `hasApiKey`, `apiKeyMasked`, `hasLlmApiKey` e `llmApiKeyMasked`.
3. Na camada `apps/api/src/modules/telephony.ts`, o helper de `audit()` remove qualquer `apiKey` / `llmApiKey` aninhada em `inworldConfig` ou `cartesiaConfig` antes de persistir eventos de auditoria no PostgreSQL.

---

### 2.4 Sessão de Chamada de Voz (`VoiceCallSession` — `InworldS2SBridge` / `CartesiaS2SBridge`)

Estado em memória vinculado a `activeBridges.get(callId)` e ao `channelUuid` do FreeSWITCH/WebRTC:

| Campo | Tipo | Descrição |
| :--- | :--- | :--- |
| `callId` | string | Identificador único de correlação da chamada (SIP `Call-ID` ou UUID WebRTC/WhatsApp) |
| `channelUuid` | string \| null | UUID do canal de mídia no `WsMediaBridge` / FreeSWITCH / WebRTC |
| `tenantId` | string | ID do agente de voz em operação (snapshot congelado no início da chamada — **FR-015**) |
| `stsEngine` | `'inworld' \| 'cartesia'` | Motor ativo da sessão |
| `providerMode` | `'realtime' \| 'agent' \| 'direct'` | `'realtime'` para Inworld; `'agent'` ou `'direct'` para Cartesia |
| `state` | Enum | Estado atual da máquina de estados da sessão |
| `maxDurationSec` | integer | Limite rígido herdado do tenant (padrão `180`, intervalo `15..3600`) |
| `greetingInProgress` | boolean | Proteção de *barge-in grace* enquanto reproduz saudação inicial |
| `firstAudioMetrics` | object | `{ turnIndex, speechEndAtMs, firstAudioAtMs, timeToFirstAudioMs, bargeInStopMs }` |
| `hangupReason` | string \| null | Código estruturado (`normal`, `max_duration_reached`, `concurrency_limit`, `provider_disconnected`, `auth_failed`, `agent_not_found`, `transfer_completed`, `spam_hangup`) |

---

### 2.5 Registro de Uso e Custo por Motor (`ProviderUsageLedgerEntry`)

Emitido pelo `ai-cost-tracker.js` e sincronizado pelo `apps/api/src/modules/billing.ts` para `tenant_billing_ledger`:

| Campo | Origem | Descrição |
| :--- | :--- | :--- |
| `callId` | Gateway (`aiCostTracker`) | Chave de correlação ligada à chamada |
| `tenantId` | Gateway (`aiCostTracker`) | Agente de voz e respectivo workspace proprietário |
| `provider` | Gateway / API Billing | `'inworld'` ou `'cartesia'` (com breakdown interno no modo direto) |
| `model` | Gateway | Ex.: `'inworld-tts-2+openai/gpt-4o-mini'`, `'cartesia-line-agent'`, ou `'ink-2+gpt-4o-mini+sonic-3.6'` |
| `durationSec` | Gateway | Duração efetiva de sessão/áudio em segundos |
| `totalTokens` | Gateway | Tokens reportados pelo provedor/LLM (ou estimativa equivalente quando não informado pelo modo gerenciado) |
| `characters` | Gateway | Caracteres sintetizados (relevante para Sonic no modo `direct`) |
| `costUsd` | Gateway | Custo estimado/calculado em dólares americanos |
| `providerCostBrl` | PostgreSQL (`tenant_billing_ledger`) | Conversão auditável vinculada ao `source_ref` único por chamada e provedor |

---

## 3. Relacionamentos entre Entidades

```text
Workspace (PostgreSQL workspaces)
  └── Voice Agent Ownership (resource_ownership: resource_type='agent')
        └── VoiceAgentTenant (tenant-manager.js: stsEngine = 'inworld' | 'cartesia')
              ├── inworldConfig (InworldConfig) ──► usado por InworldS2SBridge
              ├── cartesiaConfig (CartesiaConfig) ─► usado por CartesiaS2SBridge ('agent' | 'direct')
              └── Channel (connections.config.tenantId — WEBRTC / VOICE / SIP / WhatsApp)
                    └── VoiceCallSession (activeBridges[callId], snapshot imutável na chamada)
                          ├── CallRecorder (.wav dual-stream fail-open) + LiveMonitor (SSE)
                          ├── CallHistoryManager (callId, stsEngine, transcrição, hangupReason)
                          └── AiCostTracker (provider='inworld'|'cartesia') ─► tenant_billing_ledger
```

---

## 4. Máquina de Estados da Sessão (`VoiceCallSession`)

```text
INIT
  │ (mídia conectada via SIP/FreeSWITCH, WebRTC ou WhatsApp Calling; snapshot do tenant)
  ▼
CALIBRATING (Tom Sonar 425Hz por 500ms a -16dB + EnergyManager + seleção DSP/ECAPA/AEC)
  │
  ▼
CONNECTING_PROVIDER
  ├─ (credencial ausente/inválida ou agentId inexistente) ──► TERMINATING [auth_failed | agent_not_found]
  │ (handshake WS concluído: session.created/session.update na Inworld OU start/ack ou Ink+Sonic na Cartesia)
  ▼
GREETING (se greetingInstructions ou saudação configurada: mute temporário leitura + bargeinGraceSec)
  │ (término da saudação -> openCustomerChannel)
  ▼
LISTENING ◄──────────────────────────────────────────────────────────┐
  │ (interlocutor fala e completa turno; Inworld semantic_vad ou Cartesia turn.end) │
  ▼                                                                  │
SPEAKING (áudio do provedor entra no buffer PCM/ulaw -> canal)       │
  ├─ (interlocutor fala por cima e interruptResponse=true)           │
  │    └──► INTERRUPTED (< 300ms: limpa buffer saída + response.cancel / clear / AbortController) ──► LISTENING
  ├─ (tool call detectado: transferHuman / spam / custom tool)       │
  │    └──► EXECUTING_TOOL ──► (transfer_completed / spam_hangup ou continua diálogo) ──┘
  └─ (fim da fala do agente) ────────────────────────────────────────┘
  │
  ▼ (hangup cliente/agente, maxDurationSec atingido ou provider_disconnected)
TERMINATING (libera socket provedor, fecha CallRecorder, registra custo no aiCostTracker e hangupReason)
  │
  ▼
CLOSED
```
