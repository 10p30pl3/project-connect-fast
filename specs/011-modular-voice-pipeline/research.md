# Phase 0 Research — Pipeline Modular de Voz (Open Source, Alta Performance e Baixo Custo)

**Feature**: `011-modular-voice-pipeline` | **Date**: 2026-11-23

## 1. Arquitetura de Latência Equivalente à Nuvem (Orçamento de Latência por Turno)

- **Decision**: Adotar um pipeline **assíncrono em cascata com streaming frase-a-frase** (`FrameVAD → SttAdapter → LlmAdapter [SSE] → SentenceChunker → TtsAdapter [PCM/ulaw streaming]`), com *barge-in* determinístico por `AbortController` compartilhado por turno.
- **Rationale**:
  - A meta **SC-001** exige *time-to-first-audio* (TTFA) ≤ **1,2 s (p50)** e ≤ **1,8 s (p95)**.
  - Orçamento alvo no canal padrão exemplo (`Whisper Local + GPT-4o mini + Kokoro-82M`):
    - **Endpointing / VAD (fim de fala):** ~250–300 ms (`FrameVAD` + silêncio configurável).
    - **STT (`Whisper Local` / `Faster-Whisper small` ou `large-v3-turbo` em GPU / `WhisperLiveKit`):** ~180–320 ms pós-pausa.
    - **LLM (`gpt-4o-mini` SSE ou `Ollama/vLLM Qwen 2.5 7B`):** ~200–350 ms até a 1ª cláusula/frase (`TTFT` + ~8–12 tokens).
    - **TTS (`Kokoro-82M ONNX` em CPU/GPU ou `Piper`):** ~150–280 ms para sintetizar a 1ª frase curta e emitir os primeiros frames PCM/8kHz.
    - **Total estimado (p50):** **~780 ms – 1.150 ms** (dentro da meta ≤ 1,2 s e comparável a S2S em nuvem de ~700–1.000 ms).
  - Sem streaming frase-a-frase (esperando a resposta completa do LLM antes do TTS), o TTFA saltaria para 2,5–4,5 s, inviabilizando paridade conversacional.
- **Alternatives considered**:
  - *Processamento em lote por turno completo (STT → aguarda LLM inteiro → TTS inteiro)*: rejeitado por violar SC-001.
  - *Framework externo monolítico (ex.: Pipecat / LiveKit Agents em processo separado)*: rejeitado nesta fase para evitar duplicar o plano de mídia FreeSWITCH/Drachtio/WebRTC já maduro em `apps/voice-gateway` e preservar `CallRecorder`, `ToolExecutor`, `aiCostTracker` e `live-monitor`.

---

## 2. Seleção de Provedores Open Source para Português do Brasil (PT-BR)

### 2.1 Síntese de Voz (TTS)
- **Decision**: Criar o microserviço `services/tts` (Python/FastAPI, perfil Docker `voice`, porta `8880`) suportando **Kokoro-82M (`kokoro-onnx`)** como motor padrão PT-BR (`pf_dora` feminina, `pm_alex` masculina) e **Piper (`pt_BR` ONNX)** como alternativa ultra-rápida para CPU restrita, expondo interface compatível com OpenAI (`/v1/audio/speech` + `/v1/voices` + `/healthz`).
- **Rationale**:
  - **Kokoro-82M** possui licença **Apache 2.0** (uso comercial sem restrição), 82M parâmetros (executa rápido até em CPU com ONNX Runtime, ~150–280 ms por frase curta) e vozes nativas em português do Brasil com excelente naturalidade.
  - **Piper** entrega latência ainda menor em hardware modesto/edge sem GPU.
  - Expor `/v1/audio/speech` (OpenAI-compatible) permite que o mesmo `OpenAiCompatibleTtsAdapter` do `voice-gateway` consuma Kokoro, Piper, Speaches ou qualquer servidor TTS open source futuro sem novo código.
- **Alternatives considered**:
  - *Coqui XTTS-v2*: descartado como padrão por licença restritiva (CPML) e alto peso (~1B+ parâmetros, TTFA alto mesmo em GPU).
  - *Fish Speech*: pesos mais recentes possuem licenças não-comerciais (CC-BY-NC-SA) e exigem GPU dedicada; pode ser plugado opcionalmente via `openai_compatible` pelo usuário se desejar.
  - *Chatterbox (Resemble AI)*: projeto arquivado/sem manutenção ativa.

### 2.2 Reconhecimento de Fala (STT)
- **Decision**: Suportar **4 adapters STT** sob uma interface comum (`SttAdapter`):
  1. `whisper_local` (padrão do canal exemplo): reutiliza `services/whisper` (`Faster-Whisper` MIT, já presente em `docker-compose.yml` na porta `8080`) via cliente HTTP/WS existente em `apps/voice-gateway/media/whisper-client.js`.
  2. `whisper_live`: WebSocket streaming compatível com **WhisperLiveKit** (Faster-Whisper em streaming contínuo com VAD integrado).
  3. `deepgram`: WebSocket streaming `wss://api.deepgram.com/v1/listen` (`nova-2` / `nova-3`, `language=pt-BR`, `encoding=linear16|mulaw`) para clientes que desejem máxima resiliência em telefonia ruidosa 8kHz.
  4. `openai_compatible`: endpoint HTTP `/v1/audio/transcriptions` (compatível com Speaches, Faster-Whisper-Server, Groq Whisper e OpenAI Whisper).
- **Rationale**: Reaproveita o investimento já existente em `services/whisper`, garante custo zero de API externa no modo open source e oferece opção cloud de ultra-baixa latência (Deepgram) na mesma tela.
- **Alternatives considered**:
  - *Vosk*: acurácia inferior em PT-BR conversacional com gírias e empréstimos em inglês.
  - *NVIDIA Parakeet*: otimizado primariamente para inglês; suporte PT-BR nativo inferior ao Whisper.

### 2.3 Modelo de Linguagem (LLM)
- **Decision**: Implementar um único **`OpenAiCompatibleLlmAdapter`** (`POST {baseUrl}/chat/completions` com `stream: true` + `tools`), atendendo nativamente:
  - `openai` (`gpt-4o-mini` — padrão do canal exemplo, `gpt-4.1-mini`)
  - `ollama` (ex.: `http://localhost:11434/v1` — `qwen2.5:7b`, `llama3.3`, `gemma3`)
  - `vllm` / `openai_compatible` (qualquer servidor local vLLM / SGLang / LiteLLM)
  - `gemini` (endpoint OpenAI-compatible do Google AI Studio)
  - `groq` (`https://api.groq.com/openai/v1` — ultra-baixa latência)
- **Rationale**: O protocolo OpenAI Chat Completions SSE é o padrão de facto de todo o ecossistema open source (Ollama, vLLM, SGLang, llama.cpp) e cloud (OpenAI, Groq, Gemini). Um único adapter enxuto reduz bugs, garante suporte uniforme a *tool calling* (`transferHuman`, `spam`) e contabiliza `usage.prompt_tokens` / `usage.completion_tokens` em `aiCostTracker`.

---

## 3. Modelo de Redução de Custo (Validação SC-002)

- **Decision**: Registrar custo separado por componente (`sttCostUsd`, `llmCostUsd`, `ttsCostUsd`) em `aiCostTracker`, tratando componentes locais/open source (`whisper_local`, `whisper_live`, `kokoro`, `piper`, `ollama`, `vllm`) com custo variável de API externa igual a `0.00`.
- **Rationale**:
  - Referência S2S em nuvem (`OpenAI Realtime` / `ElevenLabs S2S`): ~US\$ 0,06–0,18/minuto em chamadas de voz.
  - Canal padrão exemplo (`Whisper Local` = \$0 + `Kokoro-82M` = \$0 + `OpenAI gpt-4o-mini` ~1.500 tokens/min ≈ US\$ 0,0005–0,0015/min): **redução superior a 95% em custo direto de API externa** (superando com folga a meta de ≥ 80% de SC-002).
  - Stack 100% open source (`Whisper Local` + `Ollama/vLLM` + `Kokoro-82M`): **100% de redução em APIs externas** (restam apenas custos fixos de infraestrutura própria).

---

## 4. Canal e Agente Padrão Exemplo Idempotente

- **Decision**: Provisionar:
  1. Agente padrão exemplo `pipeline-whisper-kokoro-4omini` em `apps/voice-gateway/utils/tenant-manager.js` (`stsEngine: 'pipeline'`, STT `whisper_local`, LLM `openai / gpt-4o-mini`, TTS `kokoro / pf_dora`).
  2. Canal padrão exemplo `Canal Modular Exemplo · Whisper + Kokoro-82M + GPT-4o mini` (`channel_type = 'WEBRTC'`, `provider = 'WEBRTC_NATIVE'`, `webrtcMode = 'BOTH'`, `tenantId = 'pipeline-whisper-kokoro-4omini'`) de forma idempotente em `apps/api/src/db/seed.ts` (e respeitando exclusão manual via flag `defaultModularDismissed` / verificação análoga à do canal WebRTC padrão já testada em `webrtc-channel.test.ts`).
- **Rationale**: Permite testar em menos de 30 segundos diretamente no navegador (`/webrtc-demo`) ou via WhatsApp Calling sem precisar configurar tronco SIP, mantendo o agente reutilizável em canais `VOICE` (SIP/discador) também.
