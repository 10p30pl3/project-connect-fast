# Interface Contracts — Novos Canais de Agentes de Voz (`Inworld STS` e `Cartesia`)

**Feature**: `012-inworld-sts-agent` | **Date**: 2026-11-25

---

## 1. Contratos Compartilhados (`packages/shared/src/index.ts`)

Após atualizar `packages/shared/src/index.ts`, executar obrigatoriamente `npm run contracts -w @voll/shared` para regenerar os JSON Schemas consumidos pelo gateway (`apps/voice-gateway/utils/voll-contract.js`).

- `STS_ENGINES`: `['openai', 'openai_live', 'elevenlabs', 'pipeline', 'inworld', 'cartesia'] as const`
- `STS_ENGINE_LABEL`: inclui `'inworld': 'Inworld STS (Realtime)'` e `'cartesia': 'Cartesia (Line / Sonic + Ink)'`
- `INWORLD_TTS_MODELS`: `['inworld-tts-2', 'inworld-tts-2-flash', 'inworld-tts-1.5-max', 'inworld-tts-1.5-mini'] as const`
- `CARTESIA_MODES`: `['direct', 'agent'] as const`
- `CARTESIA_TTS_MODELS`: `['sonic-3.6', 'sonic-3', 'sonic-2', 'sonic-turbo'] as const`
- `CARTESIA_STT_MODELS`: `['ink-2', 'ink-whisper'] as const`
- `InworldConfigSchema`: valida `model`, `voiceId`, `ttsModel`, `speed`, `vadType`, `vadEagerness`, `interruptResponse`, além de campos opcionais `apiKey`, `hasApiKey`, `apiKeyMasked`.
- `CartesiaConfigSchema`: valida `mode`, `agentId` (obrigatório via `superRefine` quando `mode === 'agent'`), `voiceId`, `ttsModel`, `speed`, `emotion`, `sttModel`, `language`, `llmProvider`, `llmModel`, `llmBaseUrl`, `apiVersion`, `apiKey`/`hasApiKey`/`apiKeyMasked` e `llmApiKey`/`hasLlmApiKey`/`llmApiKeyMasked`.
- `DEFAULT_INWORLD_CONFIG` e `DEFAULT_CARTESIA_CONFIG`: constantes padrão exportadas para formulários, seed/testes e fallback do gateway.
- `VoiceAgentTenantSchema`: estendido com `inworldConfig: InworldConfigSchema.optional()` e `cartesiaConfig: CartesiaConfigSchema.optional()`.

---

## 2. API HTTP (`apps/api` ↔ `apps/voice-gateway`)

### 2.1 CRUD de Agentes de Voz (`POST /api/telephony/tenants`, `PUT /api/telephony/tenants/:id` ↔ `/v1/tenants`)

#### Exemplo Payload Inworld STS (`POST` / `PUT`)
```json
{
  "id": "atendente-inworld-pt",
  "name": "Atendente Inworld PT-BR",
  "stsEngine": "inworld",
  "instructions": "Você é um atendente cordial da Voll Solutions em português do Brasil.",
  "greetingInstructions": "Olá! Bem-vindo ao atendimento da Voll. Como posso ajudar?",
  "maxDurationSec": 180,
  "inworldConfig": {
    "model": "openai/gpt-4o-mini",
    "voiceId": "Clive",
    "ttsModel": "inworld-tts-2",
    "speed": 1.0,
    "vadType": "semantic_vad",
    "vadEagerness": "medium",
    "interruptResponse": true,
    "apiKey": "optional-base64-key"
  }
}
```

#### Exemplo Payload Cartesia — Modo Direto (`POST` / `PUT`)
```json
{
  "id": "atendente-cartesia-direto",
  "name": "Atendente Cartesia Sonic + Ink",
  "stsEngine": "cartesia",
  "instructions": "Responda de forma objetiva e natural em português do Brasil.",
  "greetingInstructions": "Olá! Aqui é a equipe de atendimento. Em que posso ajudar?",
  "maxDurationSec": 180,
  "cartesiaConfig": {
    "mode": "direct",
    "voiceId": "db6b0ed5-d5d3-463d-ae85-518a07d3c2b4",
    "ttsModel": "sonic-3.6",
    "speed": 1.0,
    "emotion": "neutral",
    "sttModel": "ink-2",
    "language": "pt",
    "llmProvider": "openai",
    "llmModel": "gpt-4o-mini",
    "apiVersion": "2026-08-14",
    "apiKey": "optional-cartesia-key"
  }
}
```

#### Exemplo Payload Cartesia — Modo Agente Gerenciado (`POST` / `PUT`)
```json
{
  "id": "atendente-cartesia-line",
  "name": "Atendente Cartesia Gerenciado",
  "stsEngine": "cartesia",
  "instructions": "Fallback de instruções locais caso necessário.",
  "cartesiaConfig": {
    "mode": "agent",
    "agentId": "agent_01j...",
    "apiVersion": "2026-08-14"
  }
}
```

- **Contrato de Redação (Resposta DTO & Logs)**:
  - Nenhuma leitura retorna `inworldConfig.apiKey`, `cartesiaConfig.apiKey` ou `cartesiaConfig.llmApiKey`.
  - Respostas retornam apenas `hasApiKey` / `apiKeyMasked` (ex.: `"••••ab12"`) e `hasLlmApiKey` / `llmApiKeyMasked`.
  - A auditoria em `apps/api/src/modules/telephony.ts` deve remover `inworldConfig.apiKey`, `cartesiaConfig.apiKey` e `cartesiaConfig.llmApiKey` antes de gravar no banco.

### 2.2 Teste de Saúde / Conectividade Unificado (`POST /api/telephony/tenants/provider-health` ↔ `POST /v1/tenants/provider-health`)

Autenticado (`manageGuard`), valida credenciais resolvidas (do agente ou fallback do ambiente) e conectividade com o provedor:

- **Request**:
```json
{
  "tenantId": "opcional-id-do-agente",
  "stsEngine": "inworld | cartesia",
  "inworldConfig": {},
  "cartesiaConfig": {}
}
```
- **Response (`200`)**:
```json
{
  "ok": true,
  "stsEngine": "cartesia",
  "latencyMs": 184,
  "checks": {
    "auth": { "ok": true, "details": "Credencial Cartesia válida" },
    "agent": { "ok": true, "details": "Agente ou pipeline pronto (sonic-3.6 + ink-2)" }
  }
}
```
- Em caso de falha: `ok: false` com código claro (`auth_failed`, `agent_not_found`, `llm_unreachable`, `timeout`, `upstream_error`) e mensagem em PT-BR sem expor segredos.

### 2.3 Prévia de Voz (`POST /api/telephony/voice-preview`)

Estende `apps/api/src/modules/telephony.ts` para aceitar:
- `engine: 'inworld'`: chama `POST https://api.inworld.ai/tts/v1/voice` com `Authorization: Basic <key>`, payload `{ text, voiceId, modelId, audioConfig: { audioEncoding: 'LINEAR16' } }` (ou MP3) e retorna áudio reproduzível (`audio/wav` ou `audio/mpeg`).
- `engine: 'cartesia'`: chama `POST https://api.cartesia.ai/tts/bytes` com `Authorization: Bearer <key>`, `Cartesia-Version`, `model_id`, `voice`, `transcript`, `output_format: { container: 'wav', encoding: 'pcm_s16le', sample_rate: 24000 }` e retorna `audio/wav`.
- Pode receber `tenantId` opcional para usar a chave já salva do agente sem expô-la ao navegador.

### 2.4 Extrato de Custos (`GET /v1/ai-costs/statement`)

`apps/api/src/modules/billing.ts` passa a consultar e sincronizar no `tenant_billing_ledger`:
- `GET /v1/ai-costs/statement?provider=inworld&limit=400`
- `GET /v1/ai-costs/statement?provider=cartesia&limit=400`

---

## 3. Contratos Externos dos Provedores (Referência de Integração no Gateway)

### 3.1 Inworld Realtime STS & REST TTS
- **WebSocket Realtime**: `wss://api.inworld.ai/api/v1/realtime/session?key=<callId>&protocol=realtime`
  - Header: `Authorization: Basic <apiKey>`
  - Fluxo: aguarda `session.created` → envia `session.update` (`session.type: "realtime"`, `model`, `instructions`, `output_modalities: ["audio", "text"]`, `audio.input.turn_detection`, `audio.output: { voice, model, speed }`, `tools`) → envia `input_audio_buffer.append` (PCM16 base64) e dispara saudação com `response.create` → consome `response.output_audio.delta`, transcrições, `input_audio_buffer.speech_started` (*barge-in* + `response.cancel`) e `function_call` (`transferHuman`, `spam`, tools customizadas).
- **REST TTS (Prévia/Saúde)**: `POST https://api.inworld.ai/tts/v1/voice` com payload plano (`text`, `voiceId`, `modelId`, `audioConfig`).

### 3.2 Cartesia (Managed Agent Line WS + Ink STT WS + Sonic TTS WS + REST Bytes)
- **Headers comuns**: `Authorization: Bearer <apiKey>` e `Cartesia-Version: <apiVersion>` (padrão `2026-08-14`).
- **Modo `agent`**: `wss://api.cartesia.ai/agents/stream/{agent_id}` — envia evento inicial `start`, aguarda `ack` (`stream_id`), envia `media_input` (base64 PCM16/μ-law), recebe `media_output`, `clear` (flush no *barge-in*), `transfer_call` / `end_call`.
- **Modo `direct`**:
  - STT **Ink**: `wss://api.cartesia.ai/stt/turns/websocket?model=ink-2&language=pt&encoding=pcm_s16le&sample_rate=16000` (consome eventos parciais e `turn.end`).
  - LLM: reutiliza `apps/voice-gateway/media/pipeline/llm-adapter.js` + `SentenceChunker`.
  - TTS **Sonic**: `wss://api.cartesia.ai/tts/websocket` (envia `{ model_id, transcript, voice: { mode: "id", id }, context_id, continue: true, output_format: { container: "raw", encoding: "pcm_mulaw", sample_rate: 8000 } }`; cancela contexto ativo no *barge-in*).
- **REST TTS (Prévia)**: `POST https://api.cartesia.ai/tts/bytes`.

---

## 4. Contratos de UI (`apps/web`)

- `apps/web/src/components/InworldConfigPanel.tsx` e `apps/web/src/components/CartesiaConfigPanel.tsx`:
  - Renderizam campos específicos em PT-BR de alta densidade com explicações exclusivamente em tooltips `(?)` (Princípio IV).
  - Credenciais utilizam input mascarado (mostra status `Configurada (••••XXXX)` via `hasApiKey`/`apiKeyMasked` e só envia novo valor se usuário alterar).
  - Botões diretos para **Testar conectividade** (`POST /telephony/tenants/provider-health`) e **Ouvir prévia** (`POST /telephony/voice-preview`).
- `TenantsTab.tsx`, `VoiceAgents.tsx`, `Channels.tsx`, `ExtensionsTab.tsx`, `CallsTab.tsx`, `ChannelFormModal.tsx`:
  - Aceitam `'inworld'` e `'cartesia'` no seletor/mapeamento de `stsEngine` e exibem badge com nome do motor e voz (ou `Agent ID` no modo Cartesia gerenciado).
