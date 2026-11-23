# Data Model — Pipeline Modular de Voz (`011-modular-voice-pipeline`)

**Feature**: `011-modular-voice-pipeline` | **Date**: 2026-11-23

> Nota: Nenhuma nova tabela SQL ou migration destrutiva é necessária. Os dados de configuração modular vivem nos JSONs já existentes de `tenants` (no `voice-gateway`) e `connections.config` (PostgreSQL JSONB), governados por contratos Zod explícitos em `packages/shared/src/index.ts`.

---

## 1. Entidades e Schemas

### 1.1 `VoicePipelineConfig` (anexado ao Tenant / Agente de Voz quando `stsEngine === 'pipeline'`)

| Campo | Tipo | Obrigatório | Padrão | Regras de Validação / Segurança |
| :--- | :--- | :--- | :--- | :--- |
| `stt.provider` | Enum | Sim | `'whisper_local'` | `'whisper_local' \| 'whisper_live' \| 'deepgram' \| 'openai_compatible'` |
| `stt.baseUrl` | string (URL) | Não | `WHISPER_URL` | Obrigatório apenas para `whisper_live` ou `openai_compatible` quando não há env padrão |
| `stt.model` | string | Não | `'small'` | Ex.: `'small'`, `'large-v3-turbo'`, `'nova-2'`, `'whisper-1'` |
| `stt.language` | string | Não | `'pt-BR'` | Código BCP-47 / ISO-639 (`'pt-BR'`, `'pt'`, `'en'`, `'es'`) |
| `stt.apiKey` | string | Não | `undefined` | Segredo mascarado em DTO (`hasSttApiKey`, `sttApiKeyMasked`), nunca logado em texto puro |
| `llm.provider` | Enum | Sim | `'openai'` | `'openai' \| 'ollama' \| 'vllm' \| 'gemini' \| 'groq' \| 'openai_compatible'` |
| `llm.baseUrl` | string (URL) | Não | conforme provedor | Ex.: `http://localhost:11434/v1` (Ollama), `https://api.openai.com/v1` |
| `llm.model` | string | Sim | `'gpt-4o-mini'` | Ex.: `'gpt-4o-mini'`, `'qwen2.5:7b'`, `'llama3.3'` |
| `llm.temperature` | number | Não | `0.4` | Intervalo `0.0` – `1.5` |
| `llm.maxTokens` | integer | Não | `220` | Intervalo `32` – `1024` (respostas curtas para baixa latência vocal) |
| `llm.apiKey` | string | Não | `undefined` | Segredo mascarado em DTO (`hasLlmApiKey`, `llmApiKeyMasked`), fallback para env global |
| `tts.provider` | Enum | Sim | `'kokoro'` | `'kokoro' \| 'piper' \| 'elevenlabs' \| 'openai_compatible'` |
| `tts.baseUrl` | string (URL) | Não | `TTS_KOKORO_URL` | Ex.: `http://localhost:8880` |
| `tts.voiceId` | string | Sim | `'pf_dora'` | Ex.: `'pf_dora'`, `'pm_alex'`, `'pt_BR-faber-medium'`, voice ID ElevenLabs |
| `tts.speed` | number | Não | `1.0` | Intervalo `0.5` – `2.0` |
| `tts.apiKey` | string | Não | `undefined` | Segredo mascarado em DTO (`hasTtsApiKey`, `ttsApiKeyMasked`) |
| `bargeInEnabled` | boolean | Não | `true` | Quando `true`, fala do interlocutor aborta LLM/TTS imediatamente |
| `sentenceMinChars` | integer | Não | `18` | Mínimo de caracteres antes de quebrar frase em pontuação (evita micro-chunks robotizados) |
| `vadSilenceMs` | integer | Não | `320` | Silêncio (150–1500 ms) para fechar turno de fala no `FrameVAD` |

---

### 1.2 Agente Padrão Exemplo (`pipeline-whisper-kokoro-4omini`)

Registrado em `apps/voice-gateway/utils/tenant-manager.js`:

- `id`: `'pipeline-whisper-kokoro-4omini'`
- `name`: `'Agente Modular · Whisper Local + Kokoro-82M + GPT-4o mini'`
- `stsEngine`: `'pipeline'`
- `pipelineConfig`:
  - `stt`: `{ provider: 'whisper_local', model: 'small', language: 'pt-BR' }`
  - `llm`: `{ provider: 'openai', model: 'gpt-4o-mini', temperature: 0.4, maxTokens: 220 }`
  - `tts`: `{ provider: 'kokoro', voiceId: 'pf_dora', speed: 1.0 }`
  - `bargeInEnabled`: `true`
  - `sentenceMinChars`: `18`
  - `vadSilenceMs`: `320`

---

### 1.3 Canal Padrão Exemplo (em `connections`)

Provisionado de forma idempotente em `apps/api/src/db/seed.ts`:

- `name`: `'Canal Modular Exemplo · Whisper + Kokoro-82M + GPT-4o mini'`
- `channel_type`: `'WEBRTC'`
- `provider`: `'WEBRTC_NATIVE'`
- `active`: `true`
- `config` (JSONB):
  - `webrtcMode`: `'BOTH'`
  - `publicWidgetKey`: `'wrtc_<random_hex>'`
  - `allowedOrigins`: `[]`
  - `whatsappVerifyToken`: `'wtok_<random_hex>'`
  - `tenantId`: `'pipeline-whisper-kokoro-4omini'`
  - `pipelinePreset`: `'whisper_local+gpt-4o-mini+kokoro_82m'`

---

### 1.4 Telemetria de Turno Modular (`ModularTurnMetrics`)

Emitida ao `callHistoryManager`, `live-monitor` e `aiCostTracker` a cada turno concluído ou interrompido:

| Campo | Tipo | Descrição |
| :--- | :--- | :--- |
| `callId` | string | ID de correlação da chamada |
| `turnIndex` | integer | Índice sequencial do turno (1, 2, 3...) |
| `sttProvider` / `llmProvider` / `ttsProvider` | string | Provedores efetivos do turno |
| `sttLatencyMs` | number | Tempo do fim da fala (`vadSilenceMs`) até texto final do STT |
| `llmFirstSentenceMs` | number | Tempo do envio ao LLM até fechamento da 1ª frase |
| `ttsFirstAudioMs` | number | Tempo do envio da 1ª frase ao TTS até o 1º frame PCM/8kHz |
| `timeToFirstAudioMs` | number | Latência total percebida (`sttLatencyMs + llmFirstSentenceMs + ttsFirstAudioMs`) |
| `bargeInTriggered` | boolean | Se o turno foi interrompido pelo interlocutor |
| `bargeInStopMs` | number \| null | Tempo entre detecção de fala e limpeza do buffer de saída |
| `promptTokens` / `completionTokens` | integer | Tokens reportados pelo LLM |
| `estimatedCostUsd` | object | `{ stt: number, llm: number, tts: number, total: number }` (componentes locais = `0`) |

---

## 2. Máquina de Estados do Turno Modular

```text
IDLE
  │ (FrameVAD detecta fala do cliente)
  ▼
LISTENING ──(barge-in se SPEAKING)──► aborta AbortController do turno anterior + limpa buffer TTS
  │ (silêncio >= vadSilenceMs)
  ▼
TRANSCRIBING (SttAdapter retorna texto final; se vazio/ruído → volta para IDLE)
  │ (texto válido em pt-BR)
  ▼
THINKING_AND_SPEAKING (LlmAdapter SSE → SentenceChunker → fila sequencial TtsAdapter → áudio 8kHz)
  ├─ (tool_call detectado) ──► ToolExecutor (transferHuman / spam) ──► encerra ou continua turno
  ├─ (cliente fala por cima e bargeInEnabled) ──► ABORTED → LISTENING (< 300ms)
  └─ (último frame TTS reproduzido) ──► IDLE
```
