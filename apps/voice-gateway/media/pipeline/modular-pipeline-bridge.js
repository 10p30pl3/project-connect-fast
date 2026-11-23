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
const liveMonitor = require('../../utils/live-monitor');
const { SentenceChunker } = require('./sentence-chunker');
const { createSttAdapter } = require('./stt-adapters');
const { createLlmAdapter } = require('./llm-adapter');
const { createTtsAdapter } = require('./tts-adapters');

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
      description: 'Encerra a chamada quando for engano, teste inválido ou serviço não oferecido.',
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

function resamplePcm16(pcmBuf, fromRate, toRate) {
  if (!pcmBuf || !pcmBuf.length || fromRate === toRate) return pcmBuf;
  if (fromRate === 8000 && toRate === 16000 && typeof audioResampler.upsample8kTo16k === 'function') {
    return audioResampler.upsample8kTo16k(pcmBuf);
  }
  if (fromRate === 24000 && toRate === 8000 && typeof audioResampler.downsample24kTo8k === 'function') {
    return audioResampler.downsample24kTo8k(pcmBuf);
  }
  if (fromRate === 16000 && toRate === 8000 && typeof audioResampler.downsample16kTo8k === 'function') {
    return audioResampler.downsample16kTo8k(pcmBuf);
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
      sentenceMinChars: Number(pc.sentenceMinChars) || 18,
      vadSilenceMs: Number(pc.vadSilenceMs) || 320,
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
    this.vadRmsThreshold = Number(options.vadRmsThreshold) || 0.018;
    this.minSpeechMs = Number(options.minSpeechMs) || 180;
    this.lastBargeInTriggered = false;
    this.lastBargeInStopMs = null;

    // Histórico conversacional
    const systemPrompt =
      tenant.instructions ||
      tenant.systemPrompt ||
      'Você é um assistente de voz prestativo e objetivo. Responda em português do Brasil em frases curtas e naturais.';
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
    this.mediaBridge = mediaBridge;
    this.isActive = true;
    this.startedAt = Date.now();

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

    if (this.mediaBridge && typeof this.mediaBridge.on === 'function') {
      this.mediaBridge.on('audio', (buf) => this.handleIncomingAudio(buf));
      this.mediaBridge.on('close', () => {
        if (this.isActive) this.terminateCall('media_closed');
      });
    }

    // Saudação inicial opcional se configurada no tenant
    if (this.tenant.greetingInstructions && !this.tenant.skipInitialGreeting) {
      void this._speakText(String(this.tenant.greetingInstructions), this.turnGeneration, null).catch(() => {});
    }

    return { ok: true, callId: this.callId, engine: 'pipeline' };
  }

  /**
   * Recebe áudio PCM16 8kHz do cliente (RTP / WebRTC / WS).
   */
  handleIncomingAudio(pcm8kBuffer, frameDurationMs = 20) {
    if (!this.isActive || !pcm8kBuffer || pcm8kBuffer.length === 0) return;

    const rms = computePcm16Rms(pcm8kBuffer);
    const isSpeech = rms >= this.vadRmsThreshold;

    if (isSpeech) {
      if (this.state === 'THINKING_AND_SPEAKING' && this.pipelineConfig.bargeInEnabled) {
        this.triggerBargeIn('vad_speech');
      }
      if (this.state === 'IDLE') {
        this.state = 'LISTENING';
      }
      this.speechFrames.push(pcm8kBuffer);
      this.speechMs += frameDurationMs;
      this.silenceMs = 0;
      return;
    }

    if (this.state === 'LISTENING') {
      this.speechFrames.push(pcm8kBuffer);
      this.silenceMs += frameDurationMs;
      if (this.silenceMs >= this.pipelineConfig.vadSilenceMs) {
        const frames = this.speechFrames;
        const spokenMs = this.speechMs;
        this.speechFrames = [];
        this.speechMs = 0;
        this.silenceMs = 0;

        if (spokenMs < this.minSpeechMs) {
          // Ruído curto / clique de linha — descarta sem chamar STT/LLM
          this.state = 'IDLE';
          return;
        }

        const pcm8kUtterance = Buffer.concat(frames);
        void this.processUtterance(pcm8kUtterance, 8000).catch((err) => {
          this.emit('error', err);
          if (this.isActive) this.state = 'IDLE';
        });
      }
    }
  }

  /**
   * Interrupção imediata pelo interlocutor (barge-in < 300ms).
   */
  triggerBargeIn(reason = 'local_vad') {
    const t0 = Date.now();
    this.turnGeneration += 1;
    if (this.activeAbortController) {
      try {
        this.activeAbortController.abort(new Error(`barge_in:${reason}`));
      } catch {}
      this.activeAbortController = null;
    }
    if (this.mediaBridge && typeof this.mediaBridge.clearAudioBuffer === 'function') {
      this.mediaBridge.clearAudioBuffer();
    }
    this.lastBargeInTriggered = true;
    this.lastBargeInStopMs = Date.now() - t0;
    this.state = 'LISTENING';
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
    if (!userText) {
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
        const synthesized = await this._speakText(sentence, gen, abortController.signal);
        if (synthesized) {
          ttsTotalChars += synthesized.characters || sentence.length;
          if (ttsFirstAudioMs === null) {
            ttsFirstAudioMs = Date.now() - ttsReqStart;
            timeToFirstAudioMs = Date.now() - turnStartMs;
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
    if (assistantText) {
      this.messages.push({ role: 'assistant', content: assistantText });
      this.transcript.push({ speaker: 'agent', text: assistantText, at: new Date().toISOString() });
      this.emit('transcript', { callId: this.callId, speaker: 'agent', text: assistantText });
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
      if (liveMonitor && typeof liveMonitor.emitEvent === 'function') {
        liveMonitor.emitEvent(this.callId, 'pipeline_turn_metrics', metrics);
      }
    } catch {}

    if (this.activeAbortController === abortController) {
      this.activeAbortController = null;
    }
    if (this.isActive && gen === this.turnGeneration) {
      this.state = 'IDLE';
    }
    return metrics;
  }

  async _speakText(sentence, gen, signal) {
    if (!sentence || !this.isActive || gen !== this.turnGeneration) return null;
    const res = await this.ttsAdapter.synthesize(sentence, { format: 'pcm', sampleRate: 24000, signal });
    if (!this.isActive || gen !== this.turnGeneration || signal?.aborted) return null;

    const pcm8k = resamplePcm16(res.audio, res.sampleRate || 24000, 8000);
    if (this.mediaBridge && typeof this.mediaBridge.sendAudio === 'function') {
      this.mediaBridge.sendAudio(pcm8k);
    }
    this.emit('audio_out', { callId: this.callId, sentence, bytes: pcm8k.length, generation: gen });
    return res;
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
    if (this.activeAbortController) {
      try {
        this.activeAbortController.abort(new Error(`call_terminated:${reason}`));
      } catch {}
      this.activeAbortController = null;
    }
    if (this.mediaBridge) {
      try {
        if (typeof this.mediaBridge.clearAudioBuffer === 'function') this.mediaBridge.clearAudioBuffer();
        if (typeof this.mediaBridge.close === 'function') this.mediaBridge.close();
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

  stop(reason = 'stopped') {
    this.terminateCall(reason);
  }
}

module.exports = { ModularPipelineBridge, computePcm16Rms, resamplePcm16 };
