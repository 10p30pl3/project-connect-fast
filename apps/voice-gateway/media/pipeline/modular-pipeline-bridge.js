'use strict';

/**
 * ModularPipelineBridge — Motor de voz modular (STT -> LLM SSE -> SentenceChunker -> TTS)
 * focado em paridade de latência com modelos de nuvem e baixo custo com modelos open source.
 *
 * Recursos:
 * - Streaming frase-a-frase (baixa latência TTFA <= 1.2s p50)
 * - Barge-in determinístico (< 300ms) com token de geração anti-rajada e AbortController
 * - Supressão de silêncio/ruído curto antes de acionar STT/LLM
 * - Tool calling em streaming (transferHuman, spam, ferramentas customizadas)
 * - Enforcement de maxDurationSec com limpeza determinística de todos os recursos
 * - Telemetria por turno (ModularTurnMetrics) e custo por camada (aiCostTracker)
 */
const { EventEmitter } = require('events');
const audioResampler = require('../../utils/audio-resampler');
const aiCostTracker = require('../../utils/ai-cost-tracker');
const { LiveMonitor } = require('../../utils/live-monitor');
const WsMediaBridge = require('../ws-media-bridge');
const { SentenceChunker } = require('./sentence-chunker');
const { createSttAdapter } = require('./stt-adapters');
const { createLlmAdapter } = require('./llm-adapter');
const { createTtsAdapter } = require('./tts-adapters');
const { formatDelayLabel } = require('../sts-bridge-base');

const GREETING_AUDIO_CACHE = new Map();

const DEFAULT_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'transferHuman',
      description: 'Transfere a chamada para um atendente humano ou agenda demonstração.',
      parameters: {
        type: 'object',
        properties: {
          reason: { type: 'string', description: 'Motivo da transferência' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'spam',
      description:
        'Encerra a chamada SOMENTE quando o interlocutor confirmar explicitamente ser engano, trote ou não desejar atendimento. NUNCA acione por ruído, silêncio ou frase confusa/repetida.',
      parameters: {
        type: 'object',
        properties: {
          reason: { type: 'string', description: 'Motivo do encerramento' },
        },
      },
    },
  },
];

function computePcm16Rms(buf) {
  if (!buf || buf.length < 2) return 0;
  let sumSq = 0;
  const samples = Math.floor(buf.length / 2);
  for (let i = 0; i < samples; i++) {
    const s = buf.readInt16LE(i * 2) / 32768;
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / samples);
}

function resamplePcm16(pcmBuf, fromRate, toRate, resamplers = null) {
  if (!pcmBuf || !pcmBuf.length || fromRate === toRate) return pcmBuf;
  if (fromRate === 8000 && toRate === 16000 && typeof audioResampler.upsample8to16 === 'function') {
    return audioResampler.upsample8to16(pcmBuf);
  }
  if (fromRate === 24000 && toRate === 8000 && typeof audioResampler.StatefulResampler24to8 === 'function') {
    const r24 = resamplers?.r24to8 || new audioResampler.StatefulResampler24to8();
    return r24.process(pcmBuf);
  }
  if (fromRate === 16000 && toRate === 8000 && typeof audioResampler.StatefulResampler16to8 === 'function') {
    const r16 = resamplers?.r16to8 || new audioResampler.StatefulResampler16to8();
    return r16.process(pcmBuf);
  }
  // Fallback linear resampler (mono PCM16 LE)
  const inSamples = Math.floor(pcmBuf.length / 2);
  const outSamples = Math.max(1, Math.round((inSamples * toRate) / fromRate));
  const out = Buffer.alloc(outSamples * 2);
  const ratio = inSamples / outSamples;
  for (let i = 0; i < outSamples; i++) {
    const srcPos = i * ratio;
    const idx = Math.min(inSamples - 1, Math.floor(srcPos));
    const nextIdx = Math.min(inSamples - 1, idx + 1);
    const frac = srcPos - idx;
    const v0 = pcmBuf.readInt16LE(idx * 2);
    const v1 = pcmBuf.readInt16LE(nextIdx * 2);
    out.writeInt16LE(Math.round(v0 + (v1 - v0) * frac), i * 2);
  }
  return out;
}

class ModularPipelineBridge extends EventEmitter {
  constructor(tenant = {}, sipHeaders = {}, options = {}) {
    super();
    this.tenant = tenant;
    this.sipHeaders = sipHeaders;
    this.callHistoryManager = options.callHistoryManager || null;
    this.toolExecutor = options.toolExecutor || null;
    this.costTracker = options.costTracker || aiCostTracker;

    const pc = tenant.pipelineConfig || {};
    this.pipelineConfig = {
      stt: pc.stt || { provider: 'whisper_local', model: 'small', language: 'pt-BR' },
      llm: pc.llm || { provider: 'openai', model: 'gpt-4o-mini', temperature: 0.4, maxTokens: 220 },
      tts: pc.tts || { provider: 'kokoro', voiceId: 'pf_dora', speed: 1.0 },
      bargeInEnabled: pc.bargeInEnabled !== false,
      sentenceMinChars: Math.min(Number(pc.sentenceMinChars) || 12, 18),
      vadSilenceMs: Math.max(450, Number(pc.vadSilenceMs) || 520),
    };

    this.sttAdapter = options.sttAdapter || createSttAdapter(this.pipelineConfig.stt);
    this.llmAdapter = options.llmAdapter || createLlmAdapter(this.pipelineConfig.llm, tenant);
    this.ttsAdapter = options.ttsAdapter || createTtsAdapter(this.pipelineConfig.tts, tenant);

    this.callId = null;
    this.caller = null;
    this.called = null;
    this.endpoint = null;
    this.dialog = null;
    this.mediaBridge = null;
    this.cleanupHandler = null;
    this.isActive = false;
    this.startedAt = null;
    this.maxDurationTimer = null;

    // Estado de fala / VAD / barge-in
    this.state = 'IDLE'; // IDLE | LISTENING | TRANSCRIBING | THINKING_AND_SPEAKING
    this.turnIndex = 0;
    this.turnGeneration = 0;
    this.activeAbortController = null;
    this.speechFrames = [];
    this.speechMs = 0;
    this.silenceMs = 0;
    this.vadRmsThreshold = Number(options.vadRmsThreshold) || 0.024;
    this.maxUtteranceMs = Number(options.maxUtteranceMs) || 6000;
    this.transferDelayMs = Number(options.transferDelayMs ?? 2200);
    this.bargeInConsecutiveFrames = 0;
    this.speechConsecutiveFrames = 0;
    this.minSpeechMs = Number(options.minSpeechMs) || 180;
    this.lastBargeInTriggered = false;
    this.lastBargeInStopMs = null;
    this.liveMonitor = null;
    this.resamplers = {
      r24to8: new audioResampler.StatefulResampler24to8(),
      r16to8: new audioResampler.StatefulResampler16to8(),
    };

    // Histórico conversacional
    const basePrompt =
      tenant.instructions ||
      tenant.systemPrompt ||
      'Você é um assistente de voz prestativo e objetivo. Responda em português do Brasil em frases curtas e naturais.';
    const systemPrompt = basePrompt.includes('[DIRETRIZ DE VOZ]')
      ? basePrompt
      : `${basePrompt}\n\n[DIRETRIZ DE VOZ] Responda em português do Brasil de forma natural, direta e objetiva (1 a 2 frases curtas por turno). Responda primeiro à pergunta real do cliente antes de sugerir demonstração e comece sempre por uma frase curta.`;
    this.messages = [{ role: 'system', content: systemPrompt }];
    this.turnMetrics = [];
    this.transcript = [];
  }

  setCleanupHandler(fn) {
    this.cleanupHandler = fn;
  }

  async start({ callId, endpoint = null, dialog = null, caller = null, called = null, mediaBridge = null }) {
    this.callId = callId || `pipe_${Date.now()}`;
    this.endpoint = endpoint;
    this.dialog = dialog;
    this.caller = caller;
    this.called = called;
    this.channelUuid = endpoint?.uuid || endpoint?.conn?.uuid || null;
    this.isActive = true;
    this.startedAt = Date.now();
    this.liveMonitor = new LiveMonitor({ callId: this.callId });

    console.log(
      `[${this.callId}] 🎙️ [PIPELINE MODULAR] Iniciando chamada | STT=${this.pipelineConfig.stt.provider} | LLM=${this.pipelineConfig.llm.provider}/${this.pipelineConfig.llm.model} | TTS=${this.pipelineConfig.tts.provider}/${this.pipelineConfig.tts.voiceId}`,
    );

    if (this.endpoint?.conn && this.channelUuid) {
      try {
        this.endpoint.conn.api(`uuid_setvar ${this.channelUuid} noise_suppression false`);
      } catch {}
    }

    // Limite explícito de duração máxima da chamada (Princípio VI)
    const maxDurationSec = Number(this.tenant.maxDurationSec || process.env.MAX_CALL_DURATION_SEC || 900);
    if (maxDurationSec > 0 && Number.isFinite(maxDurationSec)) {
      this.maxDurationTimer = setTimeout(() => {
        if (this.isActive) {
          this.terminateCall('max_duration_reached');
        }
      }, maxDurationSec * 1000);
      if (typeof this.maxDurationTimer.unref === 'function') this.maxDurationTimer.unref();
    }

    // Se for chamada SIP/FreeSWITCH sem mediaBridge injetado, cria WsMediaBridge e inicia uuid_audio_fork
    if (mediaBridge) {
      this.mediaBridge = mediaBridge;
      if (typeof this.mediaBridge.start === 'function' && this.endpoint) {
        await this.mediaBridge.start({
          callId: this.callId,
          endpoint: this.endpoint,
          onAudio: (buf) => this.handleIncomingAudio(buf),
        });
      } else if (typeof this.mediaBridge.on === 'function') {
        this.mediaBridge.on('audio', (buf) => this.handleIncomingAudio(buf));
        this.mediaBridge.on('close', () => {
          if (this.isActive) this.terminateCall('media_closed');
        });
      }
    } else if (this.endpoint) {
      this.mediaBridge = new WsMediaBridge();
      await this.mediaBridge.start({
        callId: this.callId,
        endpoint: this.endpoint,
        onAudio: (buf) => this.handleIncomingAudio(buf),
      });
    }

    // Saudação inicial (fala com Kokoro-82M / TTS configurado assim que o canal de mídia estiver pronto)
    if (!this.tenant.skipInitialGreeting) {
      const greetingText =
        (this.tenant.greetingInstructions && String(this.tenant.greetingInstructions).trim()) ||
        'Olá! Sou o assistente modular da Voll. Como posso ajudar você hoje?';
      // Evita enviar prompt meta ("Diga olá...") literalmente para o TTS se for instrução longa
      const speakableGreeting =
        greetingText.length > 140 || /\[|saudação|diga|cumprimente/i.test(greetingText)
          ? 'Olá! Sou o assistente modular da Voll. Como posso ajudar você hoje?'
          : greetingText;
      const cacheKey = `${this.pipelineConfig.tts.provider}:${this.pipelineConfig.tts.voiceId}:${speakableGreeting}`;
      if (this.isActive) {
        await this._waitForMediaReady(1500);
      }
      if (!this.isActive) return;
      this.state = 'THINKING_AND_SPEAKING';
      this.transcript.push({
        speaker: 'agent',
        text: speakableGreeting,
        at: new Date().toISOString(),
        delayMs: null,
        delayLabel: 'Saudação',
      });
      void this._speakText(speakableGreeting, this.turnGeneration, null, { endStream: true, cacheKey })
        .catch((err) => console.error(`[${this.callId}] ❌ [PIPELINE MODULAR] Erro na saudação TTS:`, err.message))
        .finally(() => {
          if (this.isActive && this.state === 'THINKING_AND_SPEAKING') this.state = 'IDLE';
        });
    }

    return { ok: true, callId: this.callId, engine: 'pipeline' };
  }

  /**
   * Recebe áudio PCM16 8kHz do cliente (RTP / WebRTC / WS).
   */
  handleIncomingAudio(pcm8kBuffer, frameDurationMs = 20) {
    if (!this.isActive || !pcm8kBuffer || pcm8kBuffer.length === 0) return;

    this.liveMonitor?.pushCallerAudio(pcm8kBuffer);

    const rms = computePcm16Rms(pcm8kBuffer);
    const isAgentSpeaking = this.state === 'THINKING_AND_SPEAKING' || Boolean(this.mediaBridge?.isPlaying);

    if (isAgentSpeaking) {
      if (this.pipelineConfig.bargeInEnabled && rms >= this.vadRmsThreshold * 2.5) {
        this.bargeInConsecutiveFrames += 1;
        if (this.bargeInConsecutiveFrames >= 3) {
          console.log(`[${this.callId}] 🛑 [PIPELINE BARGE-IN] Interrupção detectada (rms=${rms.toFixed(4)})`);
          this.triggerBargeIn('vad_speech');
          this.speechConsecutiveFrames = 2;
          this.speechFrames.push(pcm8kBuffer);
          this.speechMs += frameDurationMs;
          this.silenceMs = 0;
        }
      } else {
        this.bargeInConsecutiveFrames = 0;
      }
      return;
    }

    const isSpeech = rms >= this.vadRmsThreshold;

    if (isSpeech) {
      this.bargeInConsecutiveFrames = 0;
      this.speechConsecutiveFrames += 1;
      if (this.state === 'IDLE' && (this.speechConsecutiveFrames >= 2 || frameDurationMs >= 40)) {
        this.state = 'LISTENING';
        this.liveMonitor?.markUserSpeechStart();
      }
      if (this.state === 'LISTENING') {
        this.speechFrames.push(pcm8kBuffer);
        this.speechMs += frameDurationMs;
        if (this.speechConsecutiveFrames >= 2) {
          this.silenceMs = 0;
        }
        if (this.speechMs >= this.maxUtteranceMs) {
          this._flushListeningUtterance();
        }
      }
      return;
    }

    this.speechConsecutiveFrames = 0;
    this.bargeInConsecutiveFrames = 0;
    if (this.state === 'LISTENING') {
      this.speechFrames.push(pcm8kBuffer);
      this.silenceMs += frameDurationMs;
      if (this.silenceMs >= this.pipelineConfig.vadSilenceMs || this.speechMs >= this.maxUtteranceMs) {
        this._flushListeningUtterance();
      }
    }
  }

  _flushListeningUtterance() {
    const frames = this.speechFrames;
    const spokenMs = this.speechMs;
    this.speechFrames = [];
    this.speechMs = 0;
    this.silenceMs = 0;
    this.speechConsecutiveFrames = 0;

    if (spokenMs < this.minSpeechMs || frames.length === 0) {
      console.log(
        `[${this.callId}] 🔇 [PIPELINE VAD] Descartando ruído curto (${spokenMs}ms < ${this.minSpeechMs}ms)`,
      );
      this.state = 'IDLE';
      return;
    }

    this.liveMonitor?.markUserSpeechEnd(Date.now(), this.pipelineConfig.vadSilenceMs);
    const pcm8kUtterance = Buffer.concat(frames);
    void this.processUtterance(pcm8kUtterance, 8000).catch((err) => {
      this.emit('error', err);
      if (this.isActive) this.state = 'IDLE';
    });
  }

  /**
   * Interrupção imediata pelo interlocutor (barge-in < 300ms).
   */
  triggerBargeIn(reason = 'local_vad') {
    const t0 = Date.now();
    this.turnGeneration += 1;
    this.bargeInConsecutiveFrames = 0;
    this.speechConsecutiveFrames = 0;
    this.resamplers?.r24to8?.reset?.();
    this.resamplers?.r16to8?.reset?.();
    if (this.activeAbortController) {
      try {
        this.activeAbortController.abort(new Error(`barge_in:${reason}`));
      } catch {}
      this.activeAbortController = null;
    }
    if (this.mediaBridge) {
      if (typeof this.mediaBridge.killAudio === 'function') this.mediaBridge.killAudio();
      if (typeof this.mediaBridge.clearAudioBuffer === 'function') this.mediaBridge.clearAudioBuffer();
    }
    this.lastBargeInTriggered = true;
    this.lastBargeInStopMs = Date.now() - t0;
    this.state = 'LISTENING';
    this.liveMonitor?.markUserSpeechStart();
    this.emit('barge_in', { callId: this.callId, reason, stopMs: this.lastBargeInStopMs, generation: this.turnGeneration });
    return this.lastBargeInStopMs;
  }

  /**
   * Processa uma fala completa do interlocutor: STT -> LLM SSE -> SentenceChunker -> TTS streaming.
   */
  async processUtterance(pcmBuffer, inputSampleRate = 8000) {
    if (!this.isActive) return null;

    // Cancela qualquer turno anterior em andamento (proteção contra rajadas)
    if (this.activeAbortController) {
      try {
        this.activeAbortController.abort(new Error('superseded_by_new_utterance'));
      } catch {}
    }

    const gen = ++this.turnGeneration;
    const turnIndex = ++this.turnIndex;
    const abortController = new AbortController();
    this.activeAbortController = abortController;
    this.state = 'TRANSCRIBING';

    const turnStartMs = Date.now();
    const pcm16k = resamplePcm16(pcmBuffer, inputSampleRate, 16000);

    // 1. STT
    let sttRes;
    try {
      sttRes = await this.sttAdapter.transcribe(pcm16k, { sampleRate: 16000, signal: abortController.signal });
    } catch (err) {
      if (abortController.signal.aborted || gen !== this.turnGeneration) return null;
      throw err;
    }
    const sttLatencyMs = Date.now() - turnStartMs;

    if (abortController.signal.aborted || gen !== this.turnGeneration || !this.isActive) {
      return null;
    }

    const userText = String(sttRes?.text || '').trim();
    if (!userText || isWhisperHallucination(userText)) {
      if (userText) {
        console.log(
          `[${this.callId}] 🔇 [PIPELINE STT] Descartando possível alucinação/ruído: "${userText.slice(0, 80)}"`
        );
      }
      this.state = 'IDLE';
      return null;
    }

    this.transcript.push({ speaker: 'customer', text: userText, at: new Date().toISOString() });
    this.messages.push({ role: 'user', content: userText });
    this.emit('transcript', { callId: this.callId, speaker: 'customer', text: userText });

    // 2. LLM Streaming + 3. TTS fila sequencial frase-a-frase
    this.state = 'THINKING_AND_SPEAKING';
    const llmStartMs = Date.now();
    const chunker = new SentenceChunker({ sentenceMinChars: this.pipelineConfig.sentenceMinChars });

    let llmFirstSentenceMs = null;
    let ttsFirstAudioMs = null;
    let timeToFirstAudioMs = null;
    let ttsTotalChars = 0;

    // Fila sequencial para manter ordem exata das frases no áudio de saída
    let ttsChain = Promise.resolve();
    const enqueueSentence = (sentence) => {
      if (!sentence || abortController.signal.aborted || gen !== this.turnGeneration) return;
      if (llmFirstSentenceMs === null) {
        llmFirstSentenceMs = Date.now() - llmStartMs;
      }
      ttsChain = ttsChain.then(async () => {
        if (abortController.signal.aborted || gen !== this.turnGeneration || !this.isActive) return;
        const ttsReqStart = Date.now();
        const synthesized = await this._speakText(sentence, gen, abortController.signal, { endStream: false });
        if (synthesized) {
          ttsTotalChars += synthesized.characters || sentence.length;
          if (ttsFirstAudioMs === null) {
            ttsFirstAudioMs = Date.now() - ttsReqStart;
            timeToFirstAudioMs = Date.now() - turnStartMs;
            this.liveMonitor?.markAiFirstAudio();
          }
        }
      });
    };

    let llmRes;
    try {
      const tools = Array.isArray(this.tenant.tools) && this.tenant.tools.length > 0 ? this.tenant.tools : DEFAULT_TOOLS;
      llmRes = await this.llmAdapter.streamChat(this.messages, {
        tools,
        signal: abortController.signal,
        onTextDelta: (delta) => {
          if (abortController.signal.aborted || gen !== this.turnGeneration) return;
          const sentences = chunker.push(delta);
          for (const s of sentences) enqueueSentence(s);
        },
      });
      for (const tail of chunker.flush()) {
        enqueueSentence(tail);
      }
      await ttsChain;
      if (this.mediaBridge && typeof this.mediaBridge.endPlaybackStream === 'function') {
        this.mediaBridge.endPlaybackStream();
      }
    } catch (err) {
      if (abortController.signal.aborted || gen !== this.turnGeneration) {
        return null;
      }
      throw err;
    }

    if (abortController.signal.aborted || gen !== this.turnGeneration || !this.isActive) {
      return null;
    }

    const assistantText = String(llmRes?.text || '').trim();
    const turnDelayMs = timeToFirstAudioMs ?? (Date.now() - turnStartMs);
    if (assistantText) {
      this.messages.push({ role: 'assistant', content: assistantText });
      this.transcript.push({
        speaker: 'agent',
        text: assistantText,
        at: new Date().toISOString(),
        delayMs: turnDelayMs,
        delayLabel: formatDelayLabel(turnDelayMs),
      });
      this.emit('transcript', { callId: this.callId, speaker: 'agent', text: assistantText, delayMs: turnDelayMs });
    }

    // 4. Tool calling (transferHuman, spam, etc.)
    const executedTools = [];
    if (Array.isArray(llmRes?.toolCalls) && llmRes.toolCalls.length > 0) {
      for (const tc of llmRes.toolCalls) {
        let parsedArgs = {};
        try {
          parsedArgs = tc.arguments ? JSON.parse(tc.arguments) : {};
        } catch {}
        executedTools.push({ name: tc.name, args: parsedArgs });
        await this._executeTool(tc.name, parsedArgs);
      }
    }

    if (
      !assistantText &&
      executedTools.some((t) => t.name === 'transferHuman') &&
      this.isActive &&
      gen === this.turnGeneration
    ) {
      const target =
        this.tenant.transferExtension || this.tenant.transferTarget || process.env.TRANSFER_EXTENSION || '';
      const fallbackText = target
        ? 'Claro, vou transferir você para um atendente agora.'
        : 'No momento não há um ramal de transferência configurado, mas posso continuar te ajudando por aqui.';
      const ttsReqStart = Date.now();
      const synthesized = await this._speakText(fallbackText, gen, abortController.signal, { endStream: true });
      if (synthesized) {
        ttsTotalChars += synthesized.characters || fallbackText.length;
        if (ttsFirstAudioMs === null) {
          ttsFirstAudioMs = Date.now() - ttsReqStart;
          timeToFirstAudioMs = Date.now() - turnStartMs;
          this.liveMonitor?.markAiFirstAudio();
        }
      }
      const fallbackDelayMs = timeToFirstAudioMs ?? (Date.now() - turnStartMs);
      this.messages.push({ role: 'assistant', content: fallbackText });
      this.transcript.push({
        speaker: 'agent',
        text: fallbackText,
        at: new Date().toISOString(),
        delayMs: fallbackDelayMs,
        delayLabel: formatDelayLabel(fallbackDelayMs),
      });
      this.emit('transcript', { callId: this.callId, speaker: 'agent', text: fallbackText, delayMs: fallbackDelayMs });

      const transferUuid = this.mediaBridge?.channelUuid || this.channelUuid;
      const apiCaller =
        typeof this.endpoint?.api === 'function'
          ? this.endpoint
          : typeof this.endpoint?.conn?.api === 'function'
            ? this.endpoint.conn
            : null;
      if (target && apiCaller && transferUuid) {
        const cleanTarget = String(target).replace(/[^a-zA-Z0-9_+#*-]/g, '');
        if (cleanTarget) {
          console.log(`[${this.callId}] 🔀 [PIPELINE TRANSFER] Transferindo para ${cleanTarget}`);
          const delayMs = Number.isFinite(this.transferDelayMs) ? this.transferDelayMs : 2200;
          const xferTimer = setTimeout(() => {
            if (!this.isActive) return;
            Promise.resolve(apiCaller.api(`uuid_transfer ${transferUuid} ${cleanTarget} XML default`)).catch(
              () => {},
            );
          }, delayMs);
          xferTimer.unref?.();
        }
      }
    }

    // 5. Contabilização de custo e métricas por turno (Princípio VII)
    const promptTokens = Number(llmRes?.usage?.promptTokens || 0);
    const completionTokens = Number(llmRes?.usage?.completionTokens || 0);
    const effectiveSttProvider = this.sttAdapter?.provider || this.pipelineConfig.stt.provider;
    const effectiveLlmProvider = this.llmAdapter?.provider || this.pipelineConfig.llm.provider;
    const effectiveTtsProvider = this.ttsAdapter?.provider || this.pipelineConfig.tts.provider;

    const estimatedCostUsd =
      typeof this.costTracker?.recordModularPipelineTurn === 'function'
        ? this.costTracker.recordModularPipelineTurn({
            callId: this.callId,
            tenantId: this.tenant.id || 'default',
            sttProvider: effectiveSttProvider,
            sttDurationSec: sttRes?.durationSec || 0,
            llmProvider: effectiveLlmProvider,
            llmModel: this.pipelineConfig.llm.model,
            promptTokens,
            completionTokens,
            ttsProvider: effectiveTtsProvider,
            ttsCharacters: ttsTotalChars,
          })
        : { stt: 0, llm: 0, tts: 0, total: 0 };

    const metrics = {
      callId: this.callId,
      turnIndex,
      sttProvider: effectiveSttProvider,
      llmProvider: effectiveLlmProvider,
      ttsProvider: effectiveTtsProvider,
      sttLatencyMs,
      llmFirstSentenceMs: llmFirstSentenceMs ?? 0,
      ttsFirstAudioMs: ttsFirstAudioMs ?? 0,
      timeToFirstAudioMs: timeToFirstAudioMs ?? (Date.now() - turnStartMs),
      bargeInTriggered: this.lastBargeInTriggered,
      bargeInStopMs: this.lastBargeInStopMs,
      promptTokens,
      completionTokens,
      estimatedCostUsd,
      executedTools,
    };

    this.lastBargeInTriggered = false;
    this.lastBargeInStopMs = null;
    this.turnMetrics.push(metrics);
    this.emit('turn_metrics', metrics);

    try {
      this.callHistoryManager?.recordCallUpdate?.(this.callId, {
        latencyStats: this.getLatencySummary(),
        transcriptTurnsCount: this.transcript.length,
      });
    } catch {}

    console.log(
      `[${this.callId}] ⏱️ [PIPELINE LATENCY] stt=${sttLatencyMs}ms | llm1st=${llmFirstSentenceMs ?? 0}ms | tts1st=${ttsFirstAudioMs ?? 0}ms | TTFA=${timeToFirstAudioMs ?? 0}ms`,
    );

    if (this.activeAbortController === abortController) {
      this.activeAbortController = null;
    }
    if (this.isActive && gen === this.turnGeneration) {
      this.state = 'IDLE';
    }
    return metrics;
  }

  async _speakText(sentence, gen, signal, { endStream = false, cacheKey = null } = {}) {
    if (!sentence || !this.isActive || gen !== this.turnGeneration) return null;

    let pcm8k = null;
    let res = null;
    if (cacheKey && GREETING_AUDIO_CACHE.has(cacheKey)) {
      pcm8k = GREETING_AUDIO_CACHE.get(cacheKey);
      res = { audio: pcm8k, sampleRate: 8000, format: 'pcm', characters: sentence.length, cached: true };
    } else {
      res = await this.ttsAdapter.synthesize(sentence, { format: 'pcm', sampleRate: 24000, signal });
      if (!this.isActive || gen !== this.turnGeneration || signal?.aborted) return null;
      pcm8k = resamplePcm16(res.audio, res.sampleRate || 24000, 8000, this.resamplers);
      if (cacheKey && pcm8k && pcm8k.length > 0) {
        GREETING_AUDIO_CACHE.set(cacheKey, pcm8k);
      }
    }

    if (this.mediaBridge) {
      if (typeof this.mediaBridge.pushAudioChunk === 'function') {
        if (typeof this.mediaBridge.startPlaybackStream === 'function' && !this.mediaBridge.isPlaying) {
          this.mediaBridge.startPlaybackStream();
        }
        this.mediaBridge.pushAudioChunk(pcm8k);
        if (endStream && typeof this.mediaBridge.endPlaybackStream === 'function') {
          this.mediaBridge.endPlaybackStream();
        }
      } else if (typeof this.mediaBridge.sendAudio === 'function') {
        this.mediaBridge.sendAudio(pcm8k);
      }
    }
    this.liveMonitor?.pushAgentAudio(pcm8k);
    console.log(`[${this.callId}] 🔊 [PIPELINE TTS] "${sentence}" (${pcm8k.length}B @ 8kHz${res?.cached ? ', cached' : ''})`);
    this.emit('audio_out', { callId: this.callId, sentence, bytes: pcm8k.length, generation: gen });
    return res;
  }

  getLatencySummary() {
    const lmStats = this.liveMonitor ? this.liveMonitor.getStats() : null;
    const valid = this.turnMetrics.map((m) => m.timeToFirstAudioMs).filter((n) => Number.isFinite(n));
    const sorted = [...valid].sort((a, b) => a - b);
    const avg = valid.length ? Math.round(valid.reduce((a, b) => a + b, 0) / valid.length) : null;
    const p50 = valid.length ? sorted[Math.floor(sorted.length / 2)] : null;
    const max = valid.length ? sorted[sorted.length - 1] : null;
    const last = valid.length ? valid[valid.length - 1] : null;
    const useLm = Boolean(lmStats && lmStats.turnsCount > 0);
    return {
      lastMs: useLm ? lmStats.lastMs : last,
      avgMs: useLm ? lmStats.avgMs : avg,
      p50Ms: useLm ? lmStats.p50Ms : p50,
      maxMs: useLm ? lmStats.maxMs : max,
      turnsCount: useLm ? lmStats.turnsCount : valid.length,
      history: useLm ? lmStats.history : [],
      turnsMeasured: valid.length,
      avgTimeToFirstAudioMs: avg,
      maxTimeToFirstAudioMs: max,
    };
  }

  getCallInfo(includeTranscript = false) {
    const durationSec = this.startedAt ? Math.floor((Date.now() - this.startedAt) / 1000) : 0;
    const latencySummary = this.getLatencySummary();
    const lmStats = this.liveMonitor ? this.liveMonitor.getStats() : null;
    return {
      callId: this.callId,
      channelUuid: this.channelUuid,
      tenantId: this.tenant?.id || 'default',
      caller: this.caller,
      called: this.called,
      durationSec,
      stsEngine: 'pipeline',
      turnsCount: this.turnMetrics.length,
      pipelineMetrics: this.turnMetrics,
      latencyStats: latencySummary,
      responseLatency: lmStats && lmStats.turnsCount > 0 ? lmStats : latencySummary,
      ...(includeTranscript ? { transcript: this.transcript } : {}),
    };
  }

  async _executeTool(name, args = {}) {
    this.emit('tool_call', { callId: this.callId, name, args });
    if (typeof this.toolExecutor === 'function') {
      await this.toolExecutor(name, args, { callId: this.callId, tenant: this.tenant });
    } else if (this.toolExecutor && typeof this.toolExecutor.execute === 'function') {
      await this.toolExecutor.execute(name, args, { callId: this.callId, tenant: this.tenant });
    }
    if (name === 'spam') {
      this.terminateCall('tool_spam');
    } else if (name === 'transferHuman') {
      this.emit('transfer_requested', { callId: this.callId, args });
    }
  }

  terminateCall(reason = 'normal') {
    if (!this.isActive) return;
    this.isActive = false;
    this.turnGeneration += 1;

    if (this.maxDurationTimer) {
      clearTimeout(this.maxDurationTimer);
      this.maxDurationTimer = null;
    }
    if (this.liveMonitor && typeof this.liveMonitor.stop === 'function') {
      try {
        this.liveMonitor.stop();
      } catch {}
    }
    if (this.activeAbortController) {
      try {
        this.activeAbortController.abort(new Error(`call_terminated:${reason}`));
      } catch {}
      this.activeAbortController = null;
    }
    if (this.mediaBridge) {
      try {
        if (typeof this.mediaBridge.killAudio === 'function') this.mediaBridge.killAudio();
        if (typeof this.mediaBridge.clearAudioBuffer === 'function') this.mediaBridge.clearAudioBuffer();
        if (typeof this.mediaBridge.stop === 'function') void Promise.resolve(this.mediaBridge.stop()).catch(() => {});
        else if (typeof this.mediaBridge.close === 'function') this.mediaBridge.close();
      } catch {}
    }

    const durationSec = this.startedAt ? Math.round((Date.now() - this.startedAt) / 1000) : 0;
    this.emit('ended', {
      callId: this.callId,
      reason,
      durationSec,
      turnsCount: this.turnMetrics.length,
      turnMetrics: this.turnMetrics,
    });

    if (this.callHistoryManager && typeof this.callHistoryManager.recordCall === 'function') {
      try {
        this.callHistoryManager.recordCall({
          callId: this.callId,
          tenantId: this.tenant.id || 'default',
          caller: this.caller,
          called: this.called,
          durationSec,
          hangupReason: reason,
          engine: 'pipeline',
          pipelineMetrics: this.turnMetrics,
          transcript: this.transcript,
        });
      } catch {}
    }

    if (typeof this.cleanupHandler === 'function') {
      try {
        this.cleanupHandler(reason);
      } catch {}
    }
  }

  /**
   * Aguarda a abertura do WebSocket de áudio do mod_audio_fork antes de enviar
   * chunks da saudação em cache, evitando descarte silencioso dos primeiros pacotes.
   */
  _waitForMediaReady(timeoutMs = 1500) {
    if (!this.isActive || !this.mediaBridge || this.mediaBridge.stopped) {
      return Promise.resolve();
    }
    if (this.mediaBridge.socket?.readyState === 1) {
      return Promise.resolve();
    }
    if (!('socket' in this.mediaBridge) || typeof this.mediaBridge.once !== 'function') {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.mediaBridge?.removeListener?.('connected', done);
        this.mediaBridge?.removeListener?.('stopped', done);
        this.mediaBridge?.removeListener?.('close', done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      timer.unref?.();
      this.mediaBridge.once('connected', done);
      this.mediaBridge.once('stopped', done);
      this.mediaBridge.once('close', done);
    });
  }

  stop(reason = 'stopped') {
    this.terminateCall(reason);
  }
}

const WHISPER_SILENCE_PHRASES = [
  'legendas pela comunidade',
  'amara.org',
  'legendado por',
  'obrigado por assistir',
  'obrigada por assistir',
  'até o próximo vídeo',
  'se inscreva',
  'inscreva-se',
  'curta e compartilhe',
  'subtitles by',
  'thanks for watching',
  'sous-titres',
  '[música]',
  '[aplausos]',
  '[risos]',
];

/**
 * Detecta alucinações típicas do Whisper em silêncio/ruído de linha (loops
 * repetitivos como "O que é o que é..." ou frases padrão de legenda).
 */
function isWhisperHallucination(text) {
  const clean = String(text || '').trim();
  if (!clean || !/[\p{L}\p{N}]/u.test(clean)) return true;

  const lower = clean.toLowerCase();
  if (WHISPER_SILENCE_PHRASES.some((phrase) => lower.includes(phrase))) {
    return true;
  }

  const words = lower.match(/[\p{L}\p{N}]+/gu) || [];
  if (words.length === 0) return true;
  if (words.length >= 6 && new Set(words).size / words.length < 0.35) {
    return true;
  }

  for (let n = 1; n <= 3; n++) {
    if (words.length < n * 4) continue;
    for (let i = 0; i <= words.length - n * 4; i++) {
      const gram = words.slice(i, i + n).join(' ');
      let repeats = 1;
      while (i + (repeats + 1) * n <= words.length) {
        const nextGram = words.slice(i + repeats * n, i + (repeats + 1) * n).join(' ');
        if (nextGram !== gram) break;
        repeats++;
        if (repeats >= 4) return true;
      }
    }
  }

  return false;
}

module.exports = { ModularPipelineBridge, computePcm16Rms, resamplePcm16, isWhisperHallucination };
