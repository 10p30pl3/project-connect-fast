'use strict';

const WebSocket = require('ws');
const aiProviderManager = require('../utils/ai-provider-manager');
const { buildInworldSessionUpdate } = require('../utils/openai-session-params');
const { upsample8to16 } = require('../utils/audio-resampler');
const { StsBridgeBase, DEFAULT_VOICE_TOOLS } = require('./sts-bridge-base');

/**
 * InworldS2SBridge — Motor Inworld Realtime Speech-to-Speech (`stsEngine: 'inworld'`).
 * Conecta em `wss://api.inworld.ai/api/v1/realtime/session` com `Authorization: Basic`,
 * `semantic_vad` para barge-in (< 300ms), `inworld-tts-2` e execução de tools operacionais.
 */
class InworldS2SBridge extends StsBridgeBase {
  constructor(tenant = {}, sipHeaders = {}, options = {}) {
    super('inworld', tenant, sipHeaders, options);
    this.WebSocketClass = options.WebSocketClass || WebSocket;
    this.inworldSocket = null;
    this.inworldConnected = false;
    this.inworldReady = false;
    this.greetingSent = false;
    this.greetingDelivered = false;
    this.toolsFallbackApplied = false;
    this.costRecorded = false;
    this.lastUsage = null;
    this.ttsCharacters = 0;
    this.bargeInConsecutiveFrames = 0;
    this.hasActiveInworldResponse = false;
    this.outputSampleRate = 24000;
    this._pcmByteCarry = Buffer.alloc(0);
    this._hpPrevIn = 0;
    this._hpPrevOut = 0;
    this._gateEnv = 0;
  }

  _resetAudioDsp() {
    this.resampler24to8?.reset?.();
    this.resampler16to8?.reset?.();
    this.reconFilter8k?.reset?.();
    this._pcmByteCarry = Buffer.alloc(0);
    this._hpPrevIn = 0;
    this._hpPrevOut = 0;
    this._gateEnv = 0;
  }

  _conditionTelephonyPcm8k(pcm8k) {
    if (!pcm8k || pcm8k.length < 2) return Buffer.alloc(0);
    const samples = pcm8k.length >> 1;
    const out = Buffer.allocUnsafe(samples * 2);
    let hpIn = this._hpPrevIn;
    let hpOut = this._hpPrevOut;
    let env = this._gateEnv;

    for (let i = 0; i < samples; i++) {
      const x = pcm8k.readInt16LE(i * 2);
      // Passa-alta 1a ordem (~100Hz @ 8kHz) remove DC/rumble sub-sonico antes do u-law
      const hp = x - hpIn + 0.92 * hpOut;
      hpIn = x;
      hpOut = hp;

      const absHp = Math.abs(hp);
      env = absHp > env ? env * 0.7 + absHp * 0.3 : env * 0.96 + absHp * 0.04;

      let y = 0;
      if (env >= 45) {
        y = hp * 1.25;
        // Soft-limiter suave acima de 26000 para evitar clipping
        if (y > 26000) {
          y = 26000 + (y - 26000) / (1 + (y - 26000) / 6767);
        } else if (y < -26000) {
          y = -26000 + (y + 26000) / (1 + (-y - 26000) / 6767);
        }
        if (y > 32767) y = 32767;
        else if (y < -32768) y = -32768;
      }
      out.writeInt16LE(Math.round(y), i * 2);
    }

    this._hpPrevIn = hpIn;
    this._hpPrevOut = hpOut;
    this._gateEnv = env;
    return out;
  }

  getCredentials() {
    const rawProv = aiProviderManager.getRaw('inworld') || {};
    const cfg = this.tenant?.inworldConfig || {};
    const apiKey = String(cfg.apiKey || rawProv.apiKey || process.env.INWORLD_API_KEY || '').trim();
    const baseWsUrl = this.options.wsUrl || 'wss://api.inworld.ai/api/v1/realtime/session';
    return {
      apiKey,
      baseWsUrl,
      model: String(cfg.model || 'openai/gpt-4o-mini'),
      ttsModel: String(cfg.ttsModel || 'inworld-tts-2'),
      voiceId: String(cfg.voiceId || this.tenant.voice || 'Clive'),
      interruptResponse: cfg.interruptResponse !== false,
    };
  }

  _buildToolsList() {
    const customTools = Array.isArray(this.tenant?.tools)
      ? this.tenant.tools.map((t) => ({
          type: 'function',
          name: t.name,
          description: t.description || t.name,
          parameters: t.parameters || { type: 'object', properties: {} },
        }))
      : [];
    return [...DEFAULT_VOICE_TOOLS, ...customTools];
  }

  async start(params = {}) {
    await this._initializeMediaAndAcoustic(params);
    if (this.isTerminated) return { ok: false, callId: this.callId, engine: 'inworld' };

    const { apiKey } = this.getCredentials();
    if (!apiKey) {
      this.failureStage = 'ai_provider';
      this.terminateCall('inworld_auth_failed');
      return { ok: false, callId: this.callId, engine: 'inworld', error: 'inworld_auth_failed' };
    }

    await this._connectInworld();
    return { ok: !this.isTerminated, callId: this.callId, engine: 'inworld' };
  }

  _connectInworld() {
    const { apiKey, baseWsUrl, model, ttsModel, voiceId } = this.getCredentials();
    const sep = baseWsUrl.includes('?') ? '&' : '?';
    const url = `${baseWsUrl}${sep}key=${encodeURIComponent(this.callId)}&protocol=realtime`;

    return new Promise((resolve) => {
      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        resolve(ok);
      };

      const timeout = setTimeout(() => {
        if (!settled) {
          this.failureStage = 'ai_provider';
          this.terminateCall('inworld_connect_timeout');
          done(false);
        }
      }, Number(this.options.connectTimeoutMs || 6000));
      if (typeof timeout.unref === 'function') timeout.unref();

      try {
        this.inworldSocket = new this.WebSocketClass(url, {
          headers: { Authorization: `Basic ${apiKey}` },
        });
      } catch (err) {
        clearTimeout(timeout);
        this.failureStage = 'ai_provider';
        this.terminateCall('inworld_connection_failed');
        done(false);
        return;
      }

      this.inworldSocket.on('open', () => {
        this.inworldConnected = true;
        console.log(`[${this.callId}] 🌐 WebSocket Inworld conectado (${model} | ${ttsModel} | Voz: ${voiceId})`);
        const sessionUpdate = buildInworldSessionUpdate(this.tenant, { tools: this._buildToolsList() });
        this._sendEvent(sessionUpdate);
        this.inworldReady = true;
        clearTimeout(timeout);
        this._maybeSendGreeting();
        done(true);
      });

      this.inworldSocket.on('message', (raw) => {
        this._handleServerMessage(raw);
      });

      this.inworldSocket.on('error', (err) => {
        clearTimeout(timeout);
        console.error(`[${this.callId}] 🔴 Erro WebSocket Inworld:`, err?.message || err);
        if (!this.inworldReady) {
          this.failureStage = 'ai_provider';
          this.terminateCall('inworld_connection_failed');
          done(false);
        }
      });

      this.inworldSocket.on('close', (code) => {
        clearTimeout(timeout);
        this.inworldConnected = false;
        this.inworldReady = false;
        this.hasActiveInworldResponse = false;
        if (!this.isTerminated) {
          this.failureStage = 'ai_provider';
          this.terminateCall(code === 1008 || code === 4401 ? 'inworld_auth_failed' : 'inworld_disconnected');
        }
        done(false);
      });
    });
  }

  _sendEvent(payload) {
    if (!this.inworldSocket || this.inworldSocket.readyState !== 1) return false;
    try {
      this.inworldSocket.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  _maybeSendGreeting() {
    if (this.greetingSent || this.tenant.skipInitialGreeting || this.isTerminated) return;
    const greeting = String(this.tenant.greetingInstructions || '').trim();
    if (!greeting && this.tenant.firstMessageMode === 'assistant-waits-for-user') return;
    this.greetingSent = true;
    void this._beginGreetingGrace();
    const promptText =
      greeting || 'Olá! Aqui é o assistente virtual da Voll. Como posso ajudar você hoje?';
    const instructions = /^(diga|cumprimente|fale|responda)\b/i.test(greeting)
      ? greeting
      : `Cumprimente o cliente imediatamente dizendo exatamente ou de forma equivalente: "${promptText}"`;
    this._sendEvent({
      type: 'response.create',
      response: {
        instructions,
      },
    });
  }

  onCustomerAudio(pcm8k, rms) {
    if (!this.inworldReady || this.isMuted || this.isOnHold) return;
    const { interruptResponse } = this.getCredentials();

    // Barge-in local rápido (< 300ms) com filtro biométrico/VAD para evitar cortes por eco em viva-voz
    const hasFilter = Boolean((this.isDspFilterActive && this.crosstalkFilter) || this.frameVad);
    const speechQualified = hasFilter ? this._lastLocalBargeInActive : true;
    const requiredFrames = Number(this.tenant?.bargeinAttackFrames || process.env.BARGEIN_ATTACK_FRAMES || 3);
    if (this.isAgentTalking && interruptResponse && this.canTriggerBargeIn() && speechQualified && rms >= 0.05) {
      this.bargeInConsecutiveFrames += 1;
      if (this.bargeInConsecutiveFrames >= requiredFrames) {
        this.bargeInConsecutiveFrames = 0;
        void this.interruptAgent('local_vad');
      }
    } else {
      this.bargeInConsecutiveFrames = 0;
    }

    const pcm16k = upsample8to16(pcm8k);
    this._sendEvent({
      type: 'input_audio_buffer.append',
      audio: pcm16k.toString('base64'),
    });
  }

  onDtmfDigits(digits) {
    this._sendEvent({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: `[DTMF digitado pelo cliente: ${digits}]` }],
      },
    });
    this._sendEvent({ type: 'response.create' });
  }

  interruptAgent(reason = 'barge_in') {
    const t0 = Date.now();
    this._clearPlaybackBuffer();
    if (this.hasActiveInworldResponse) {
      this.hasActiveInworldResponse = false;
      this._sendEvent({ type: 'response.cancel' });
    }
    this.lastBargeInStopMs = Math.max(0, Date.now() - t0);
    this.emit('barge_in', { callId: this.callId, reason, stopMs: this.lastBargeInStopMs });
    return { interrupted: true, stopMs: this.lastBargeInStopMs };
  }

  say(text, { role = 'user', interrupt = true, triggerResponse = true } = {}) {
    if (!text || this.isTerminated) return { role, interrupt, triggerResponse };
    if (interrupt && this.isAgentTalking) {
      this.interruptAgent('say_interrupt');
    }
    this._sendEvent({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role,
        content: [{ type: 'input_text', text: String(text) }],
      },
    });
    if (triggerResponse) {
      this._sendEvent({ type: 'response.create' });
    }
    return { role, interrupt, triggerResponse };
  }

  _handleServerMessage(raw) {
    if (this.isTerminated) return;
    let msg;
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    const { interruptResponse } = this.getCredentials();

    if (msg.type === 'session.created' || msg.type === 'session.updated') {
      const rate = Number(msg.session?.audio?.output?.format?.rate);
      if (rate === 8000 || rate === 16000 || rate === 24000) {
        this.outputSampleRate = rate;
      }
      return;
    }

    if (msg.type === 'response.created') {
      this.hasActiveInworldResponse = true;
      this._resetAudioDsp();
      return;
    }

    if (msg.type === 'response.cancelled') {
      this.hasActiveInworldResponse = false;
      this._clearPlaybackBuffer();
      return;
    }

    if (msg.type === 'input_audio_buffer.speech_started') {
      this.markUserSpeechStarted(Date.now());
      if (this.isAgentTalking && interruptResponse && this.canTriggerBargeIn()) {
        this.interruptAgent('inworld_semantic_vad');
      }
      return;
    }

    if (msg.type === 'input_audio_buffer.speech_stopped') {
      this.markUserSpeechEnded(Date.now());
      return;
    }

    if (msg.type === 'response.output_audio.delta' || msg.type === 'response.audio.delta') {
      const b64 = msg.delta || '';
      if (!b64) return;
      this.hasActiveInworldResponse = true;
      this.greetingDelivered = true;
      let pcm = Buffer.from(b64, 'base64');
      if (this._pcmByteCarry.length > 0) {
        pcm = Buffer.concat([this._pcmByteCarry, pcm]);
        this._pcmByteCarry = Buffer.alloc(0);
      }
      if ((pcm.length & 1) !== 0) {
        this._pcmByteCarry = Buffer.from(pcm.subarray(pcm.length - 1));
        pcm = pcm.subarray(0, pcm.length - 1);
      }
      if (pcm.length < 2) return;

      const rate = Number(msg.sample_rate || this.outputSampleRate || 24000);
      const pcm8k = rate === 16000
        ? this.resampler16to8.process(pcm)
        : rate === 8000
          ? this.reconFilter8k.process(pcm)
          : this.resampler24to8.process(pcm);
      const conditioned = this._conditionTelephonyPcm8k(pcm8k);

      this.markAgentFirstAudio(Date.now());
      this._pushAgentPcm8k(conditioned);
      return;
    }

    if (msg.type === 'response.output_audio.done' || msg.type === 'response.audio.done' || msg.type === 'response.done') {
      if (msg.type === 'response.done') {
        this.hasActiveInworldResponse = false;
      }
      if (msg.response?.usage) {
        this.lastUsage = msg.response.usage;
      }
      this._endAgentPlayback();
      const outputItems = Array.isArray(msg.response?.output) ? msg.response.output : [];
      for (const item of outputItems) {
        if (item?.type === 'function_call' && item.name) {
          let parsed = {};
          try { parsed = item.arguments ? JSON.parse(item.arguments) : {}; } catch {}
          void this._handleToolCallAndRespond(item.name, item.call_id, parsed);
        }
      }
      return;
    }

    if (msg.type === 'conversation.item.input_audio_transcription.completed') {
      if (msg.transcript) this.recordTranscriptTurn('Cliente', msg.transcript);
      return;
    }

    if (msg.type === 'response.output_audio_transcript.done' || msg.type === 'response.audio_transcript.done') {
      if (msg.transcript) {
        this.ttsCharacters += String(msg.transcript).length;
        this.recordTranscriptTurn('Atendente', msg.transcript);
      }
      return;
    }

    if (msg.type === 'response.function_call_arguments.done') {
      let parsed = {};
      try { parsed = msg.arguments ? JSON.parse(msg.arguments) : {}; } catch {}
      void this._handleToolCallAndRespond(msg.name, msg.call_id, parsed);
      return;
    }

    if (msg.type === 'error') {
      console.error(`[${this.callId}] 🔴 Evento de erro Inworld:`, JSON.stringify(msg.error || msg));
      const errMsg = String(msg.error?.message || '').toLowerCase();
      if (
        !this.toolsFallbackApplied &&
        (errMsg.includes('tool calling') || (msg.error?.code === 'invalid_request' && errMsg.includes('billing')))
      ) {
        this.toolsFallbackApplied = true;
        console.warn(`[${this.callId}] ⚠️ Plano Inworld sem suporte a tool calling — reconfigurando sessão sem tools e retomando atendimento.`);
        this._clearPlaybackBuffer();
        this._resetAudioDsp();
        this._sendEvent(buildInworldSessionUpdate(this.tenant, { tools: [], clearTools: true }));
        if (!this.greetingDelivered && !this.tenant.skipInitialGreeting) {
          this.greetingSent = false;
          this._maybeSendGreeting();
        }
        return;
      }
      if (!this.inworldReady) {
        this.failureStage = 'ai_provider';
        this.terminateCall('inworld_provider_error');
      }
    }
  }

  async _handleToolCallAndRespond(name, callId, args = {}) {
    const output = await this._executeToolCall(name, args);
    if (this.isTerminated) return;
    if (callId) {
      this._sendEvent({
        type: 'conversation.item.create',
        item: {
          type: 'function_call_output',
          call_id: callId,
          output: JSON.stringify(output),
        },
      });
      if (name !== 'spam') {
        this._sendEvent({ type: 'response.create' });
      }
    }
  }

  async stop() {
    if (!this.costRecorded && this.startedAt) {
      this.costRecorded = true;
      try {
        const durationSec = Math.max(1, Math.floor((Date.now() - this.startedAt.getTime()) / 1000));
        const { ttsModel } = this.getCredentials();
        this.costTracker.recordUsage({
          callId: this.callId,
          tenantId: this.tenant?.id || 'default',
          provider: 'inworld',
          model: ttsModel,
          usage: {
            durationSec,
            ttsCharacters: this.ttsCharacters,
            ...(this.lastUsage || {}),
          },
        });
        const aiUsage = this.costTracker.getCostByCallId(this.callId);
        if (aiUsage && this.callHistoryManager) {
          this.callHistoryManager.recordCallUpdate(this.callId, {
            costUsd: aiUsage.costUsd,
            totalTokens: aiUsage.totalTokens,
          });
        }
      } catch {}
    }

    if (this.inworldSocket) {
      try { this.inworldSocket.close(); } catch {}
      this.inworldSocket = null;
    }
    this.inworldConnected = false;
    this.inworldReady = false;
    await this._stopCommon();
  }
}

module.exports = InworldS2SBridge;
