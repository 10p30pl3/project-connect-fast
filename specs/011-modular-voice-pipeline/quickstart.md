# Quickstart & Validation Guide — Pipeline Modular de Voz (`011-modular-voice-pipeline`)

**Feature**: `011-modular-voice-pipeline` | **Date**: 2026-11-23

## Pré-requisitos

1. Node.js 20+ e dependências instaladas (`npm install`).
2. Docker Compose (para subir `db`, `whisper` na porta `8080` e `tts` Kokoro-82M na porta `8880`).
3. Variáveis no `.env`:
   - `OPENAI_API_KEY` (usada pelo LLM `gpt-4o-mini` do canal padrão exemplo; dispensável se usar `Ollama`/`vLLM` local).
   - `WHISPER_URL=http://localhost:8080`
   - `TTS_KOKORO_URL=http://localhost:8880`

---

## Cenário 1 — Verificação de Contratos, Tipos e Testes Automatizados

```bash
npm run contracts:check -w @voll/shared
npm run typecheck -w @voll/shared
npm run typecheck -w apps/api
npm run check:gateway
npm test -w apps/voice-gateway
npm test -w apps/api
```

**Resultado esperado:**
- Contratos sincronizados em `packages/shared/contracts`.
- Testes unitários do `ModularPipelineBridge` validando streaming frase-a-frase, *barge-in* (< 300 ms), *tool calling* (`transferHuman` / `spam`) e roteamento em `createAiBridge()`.
- Testes da API validando mascaramento de credenciais por camada, healthcheck por camada e criação idempotente do canal padrão exemplo.

---

## Cenário 2 — Subir Serviços Open Source (Whisper Local + Kokoro-82M)

```bash
docker compose --profile voice up -d whisper tts
curl -s http://localhost:8080/healthz
curl -s http://localhost:8880/healthz
curl -s http://localhost:8880/v1/voices
```

**Resultado esperado:**
- `whisper` saudável em `:8080` e `tts` saudável em `:8880` listando `pf_dora` e `pm_alex` (`pt-BR`).

---

## Cenário 3 — Testar o Canal Padrão Exemplo em < 30 segundos (US1 / SC-001 / SC-003)

1. Abrir **Canais & Integrações** (`/canais`).
2. Confirmar a presença do **`Canal Modular Exemplo · Whisper + Kokoro-82M + GPT-4o mini`** com os badges `STT: Whisper Local`, `LLM: gpt-4o-mini` e `TTS: Kokoro-82M`.
3. Abrir a chamada de teste via WebRTC Demo (`/webrtc-demo`) vinculada ao canal exemplo.
4. Falar uma pergunta em português do Brasil (ex.: *"Quero saber como funcionam os planos da Voll"*):
   - Verificar que o áudio da voz `pf_dora` inicia em **≤ 1,2 s** após a pausa.
5. Interromper o agente falando no meio da frase (*barge-in*):
   - Verificar corte imediato do áudio (< 300 ms) e resposta coerente à nova fala.
6. Consultar o histórico/telemetria da chamada e conferir `sttLatencyMs`, `llmFirstSentenceMs`, `ttsFirstAudioMs`, `timeToFirstAudioMs` e custo zero de API externa para STT/TTS.

---

## Cenário 4 — Criar Agente 100% Open Source Personalizado (US2 / SC-002)

1. Abrir **Agentes de Voz** (`/agentes-de-voz`) → **Novo Agente** → selecionar motor **Pipeline Modular**.
2. Configurar **STT** = `Whisper Local`, **LLM** = `Ollama` (`qwen2.5:7b` em `http://localhost:11434/v1`), **TTS** = `Kokoro-82M` (`pm_alex`) ou `Piper` (`pt_BR-faber-medium`).
3. Clicar em **Testar saúde das camadas** e **Ouvir prévia da voz**.
4. Salvar e vincular a um novo canal; validar chamada com custo de API externa igual a **US\$ 0,00/min**.
