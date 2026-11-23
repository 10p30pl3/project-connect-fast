# Interface Contracts — Pipeline Modular de Voz (`011-modular-voice-pipeline`)

**Feature**: `011-modular-voice-pipeline` | **Date**: 2026-11-23

---

## 1. Contratos Compartilhados (`packages/shared/src/index.ts`)

Após atualizar `packages/shared/src/index.ts`, executar `npm run contracts -w @voll/shared` (Princípio I da Constituição).

- `STS_ENGINES`: `['openai', 'openai_live', 'elevenlabs', 'pipeline'] as const`
- `PIPELINE_STT_PROVIDERS`: `['whisper_local', 'whisper_live', 'deepgram', 'openai_compatible'] as const`
- `PIPELINE_LLM_PROVIDERS`: `['openai', 'ollama', 'vllm', 'gemini', 'groq', 'openai_compatible'] as const`
- `PIPELINE_TTS_PROVIDERS`: `['kokoro', 'piper', 'elevenlabs', 'openai_compatible'] as const`
- `VoicePipelineConfigSchema`: valida `stt`, `llm`, `tts`, `bargeInEnabled`, `sentenceMinChars`, `vadSilenceMs`.
- `DEFAULT_MODULAR_PIPELINE_PRESET`: constante exportada com `{ stt: { provider: 'whisper_local', model: 'small', language: 'pt-BR' }, llm: { provider: 'openai', model: 'gpt-4o-mini', temperature: 0.4, maxTokens: 220 }, tts: { provider: 'kokoro', voiceId: 'pf_dora', speed: 1.0 } }`.

---

## 2. API HTTP (`apps/api` ↔ `apps/voice-gateway`)

### 2.1 CRUD de Agentes de Voz (`POST /api/telephony/tenants`, `PUT /api/telephony/tenants/:id`)
Aceita opcionalmente:
```json
{
  "stsEngine": "pipeline",
  "pipelineConfig": {
    "stt": { "provider": "whisper_local", "model": "small", "language": "pt-BR", "baseUrl": "http://localhost:8080" },
    "llm": { "provider": "openai", "model": "gpt-4o-mini", "temperature": 0.4, "maxTokens": 220 },
    "tts": { "provider": "kokoro", "voiceId": "pf_dora", "speed": 1.0, "baseUrl": "http://localhost:8880" },
    "bargeInEnabled": true,
    "sentenceMinChars": 18,
    "vadSilenceMs": 320
  }
}
```
- **Resposta (DTO mascarado):** nunca retorna `stt.apiKey`, `llm.apiKey` ou `tts.apiKey`; retorna `hasSttApiKey`, `hasLlmApiKey`, `hasTtsApiKey` e versões mascaradas (`••••XXXX`).

### 2.2 Teste de Saúde por Camada (`POST /api/telephony/tenants/pipeline-health`)
Autenticado (`CAN.admin`). Testa conectividade e latência individualmente de `stt`, `llm` e `tts`:
- **Request:** `{ pipelineConfig: VoicePipelineConfig }` (ou `{ tenantId: string }`)
- **Response (`200`):**
```json
{
  "ok": true,
  "layers": {
    "stt": { "ok": true, "provider": "whisper_local", "latencyMs": 42, "details": "Whisper online (small)" },
    "llm": { "ok": true, "provider": "openai", "latencyMs": 215, "details": "gpt-4o-mini acessível" },
    "tts": { "ok": true, "provider": "kokoro", "latencyMs": 168, "details": "Kokoro-82M online (pf_dora)" }
  }
}
```

### 2.3 Prévia de Voz Modular (`POST /api/telephony/voice-preview`)
Estende o endpoint existente de prévia de voz para aceitar `provider: 'kokoro' | 'piper' | 'openai_compatible'`, `baseUrl`, `voiceId`, `speed` e `text` (padrão em pt-BR: `"Olá! Sou o assistente virtual da Voll. Como posso ajudar você hoje?"`), retornando áudio `audio/wav` ou `audio/mpeg`.

---

## 3. Microserviço TTS Open Source (`services/tts`, porta `8880`)

### 3.1 `GET /healthz`
```json
{
  "ok": true,
  "engines": { "kokoro": true, "piper": true },
  "defaultEngine": "kokoro",
  "defaultVoice": "pf_dora"
}
```

### 3.2 `GET /v1/voices`
```json
{
  "voices": [
    { "id": "pf_dora", "name": "Dora (PT-BR Feminina · Kokoro-82M)", "engine": "kokoro", "language": "pt-BR" },
    { "id": "pm_alex", "name": "Alex (PT-BR Masculina · Kokoro-82M)", "engine": "kokoro", "language": "pt-BR" },
    { "id": "pt_BR-faber-medium", "name": "Faber (PT-BR Masculina · Piper)", "engine": "piper", "language": "pt-BR" }
  ]
}
```

### 3.3 `POST /v1/audio/speech` (OpenAI-Compatible)
- **Request:**
```json
{
  "model": "kokoro",
  "voice": "pf_dora",
  "input": "Olá! Tudo bem? Posso agendar uma demonstração para você hoje.",
  "response_format": "pcm",
  "speed": 1.0,
  "sample_rate": 24000
}
```
- **Response (`200`):** stream binário `audio/pcm` (16-bit signed LE mono) ou `audio/wav` quando `response_format: "wav"`, com cabeçalho `X-Synthesis-Ms` informando o tempo de geração.
