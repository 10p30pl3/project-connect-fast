'use strict';

const WebSocket = require('ws');
const aiProviderManager = require('../utils/ai-provider-manager');
const { buildGeminiLiveSetup } = require('../utils/openai-session-params');
const { upsample8to16 } = require('../utils/audio-resampler');
const { StsBridgeBase, DEFAULT_VOICE_TOOLS } = require('./sts-bridge-base');

/**
 * GeminiLiveBridge — Motor Google Gemini Live Native Audio (`stsEngine: 'gemini_live'`).
 * Conecta via BidiGenerateContent WebSocket (`gemini-3.1-flash-live-preview` padrão)
 * com áudio bidirecional PCM (in 16kHz / out 24kHz), transcrição, barge-in nativo e function calling.
 */
class GeminiLiveBridge extends StsBridgeBase {
  constructor(tenant = {}, sipHeaders = {}, options = {}) {
    super('gemini_live', tenant, sipHeaders, options);
    this.WebSocketClass = options.WebSocketClass || WebSocket;
    this.geminiSocket = null;
    this.geminiConnected = false;
    this.geminiReady = false;
    this.greetingSent = false;
    this.costRecorded = false;

    this.promptTokens = 0;
    this.responseTokens = 0;
    this.totalTokens = 0;
    this.bargeInConsecutiveFrames = 0;

    this.pendingInputTranscript = '';
    this.pendingOutputTranscript = '';
    this.cancelledToolCallIds = new Set();
  }

  getCredentials() {
    const rawProv = aiProviderManager.getRaw('gemini') || {};
    const cfg = this.tenant?.geminiLiveConfig || {};
    const apiKey = String(
      cfg.apiKey || rawProv.apiKey || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '',
    ).trim();
    const baseWsUrl =
      this.options.wsUrl ||
      'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
    return {
      apiKey,
      baseWsUrl,
      model: String(cfg.model || 'gemini-3.1-flash-live-preview').trim(),
      voiceName: String(cfg.voiceName || this.tenant.voice || 'Aoede').trim(),
      temperature: Number.isFinite(Number(cfg.temperature)) ? Number(cfg.temperature) : 0.7,
      thinkingLevel: String(cfg.thinkingLevel || 'minimal').trim(),
      googleSearch: Boolean(cfg.googleSearch),
    };
  }

  _buildToolsList() {
    const customTools = Array.isArray(this.tenant?.tools)
      ? this.tenant.tools.map((t) => ({
          name: t.name,
          description: t.description || t.name,
          parameters: t.parameters || { type: 'object', properties: {} },
        }))
      : [];
    const baseTools = DEFAULT_VOICE_TOOLS.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));
    return [...baseTools, ...customTools];
  }

  async start(params = {}) {
    await this._initializeMediaAndAcoustic(params);
    if (this.isTerminated) return { ok: false, callId: this.callId, engine: 'gemini_live' };

    const { apiKey } = this.getCredentials();
    if (!apiKey) {
      this.failureStage = 'ai_provider';
      this.terminateCall('gemini_auth_failed');
      return { ok: false, callId: this.callId, engine: 'gemini_live', error: 'gemini_auth_failed' };
    }

    await this._connectGemini();
    return { ok: !this.isTerminated, callId: this.callId, engine: 'gemini_live' };
  }

  _connectGemini() {
    const { apiKey, baseWsUrl, model, voiceName } = this.getCredentials();
    const sep = baseWsUrl.includes('?') ? '&' : '?';
    const url = `${baseWsUrl}${sep}key=${encodeURIComponent(apiKey)}`;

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
          this.terminateCall('gemini_connect_timeout');
          done(false);
        }
      }, Number(this.options.connectTimeoutMs || 7000));
      if (typeof timeout.unref === 'function') timeout.unref();

      try {
        this.geminiSocket = new this.WebSocketClass(url);
      } catch {
        clearTimeout(timeout);
        this.failureStage = 'ai_provider';
        this.terminateCall('gemini_connection_failed');
        done(false);
        return;
      }

      this.geminiSocket.on('open', () => {
        this.geminiConnected = true;
        console.log(`[${this.callId}] 🌟 WebSocket Gemini Live conectado (${model} | Voz: ${voiceName})`);
        const setupPayload = buildGeminiLiveSetup(this.tenant, { tools: this._buildToolsList() });
        this._sendEvent(setupPayload);
      });

      this.geminiSocket.on('message', (raw) => {
        this._handleServerMessage(raw, () => {
          clearTimeout(timeout);
          done(true);
        });
      });

      this.geminiSocket.on('unexpected-response', (_req, upRes) => {
        clearTimeout(timeout);
        const statusCode = upRes?.statusCode || 502;
        console.error(`[${this.callId}] 🔴 Handshake Gemini Live rejeitado (HTTP ${statusCode})`);
        this.failureStage = 'ai_provider';
        this.terminateCall(statusCode === 401 || statusCode === 403 ? 'gemini_auth_failed' : 'gemini_connection_failed');
        done(false);
      });

      this.geminiSocket.on('error', (err) => {
        clearTimeout(timeout);
        console.error(`[${this.callId}] 🔴 Erro WebSocket Gemini Live:`, err?.message || err);
        if (!this.geminiReady) {
          this.failureStage = 'ai_provider';
          this.terminateCall('gemini_connection_failed');
          done(false);
        }
      });

      this.geminiSocket.on('close', (code) => {
        clearTimeout(timeout);
        this.geminiConnected = false;
        this.geminiReady = false;
        if (!this.isTerminated) {
          this.failureStage = 'ai_provider';
          const isAuth = code === 1008 || code === 4401;
          this.terminateCall(isAuth ? 'gemini_auth_failed' : 'gemini_disconnected');
        }
        done(false);
      });
    });
  }

  _sendEvent(payload) {
    if (!this.geminiSocket || this.geminiSocket.readyState !== 1) return false;
    try {
      this.geminiSocket.send(JSON.stringify(payload));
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
      greeting || 'Olá! Sou o assistente virtual da Voll Solutions com voz Gemini Live. Como posso ajudar você hoje?';
    const text = /^(diga|cumprimente|fale|responda)\b/i.test(greeting)
      ? greeting
      : `Cumprimente o cliente imediatamente dizendo exatamente ou de forma equivalente: "${promptText}"`;
    // Gemini 3.1 Flash Live requer realtimeInput.text para inputs durante sessão ativa
    this._sendEvent({
      realtimeInput: {
        text,
      },
    });
  }

  onCustomerAudio(pcm8k, rms) {
    if (!this.geminiReady || this.isMuted || this.isOnHold) return;

    const hasFilter = Boolean((this.isDspFilterActive && this.crosstalkFilter) || this.frameVad);
    const speechQualified = hasFilter ? this._lastLocalBargeInActive : true;
    const requiredFrames = Number(this.tenant?.bargeinAttackFrames || process.env.BARGEIN_ATTACK_FRAMES || 3);
    if (this.isAgentTalking && this.canTriggerBargeIn() && speechQualified && rms >= 0.05) {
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
      realtimeInput: {
        audio: {
          data: pcm16k.toString('base64'),
          mimeType: 'audio/pcm;rate=16000',
        },
      },
    });
  }

  onDtmfDigits(digits) {
    if (!this.geminiReady || this.isTerminated) return;
    this._sendEvent({
      realtimeInput: {
        text: `[DTMF digitado pelo cliente: ${digits}]`,
      },
    });
  }

  interruptAgent(reason = 'barge_in') {
    const t0 = Date.now();
    this._clearPlaybackBuffer();
    this.lastBargeInStopMs = Math.max(0, Date.now() - t0);
    this.emit('barge_in', { callId: this.callId, reason, stopMs: this.lastBargeInStopMs });
    return { interrupted: true, stopMs: this.lastBargeInStopMs };
  }

  say(text, { interrupt = true } = {}) {
    if (!text || this.isTerminated) return { text, interrupt };
    if (interrupt && this.isAgentTalking) {
      this.interruptAgent('say_interrupt');
    }
    this._sendEvent({
      realtimeInput: {
        text: String(text),
      },
    });
    return { text, interrupt };
  }

  _flushPendingTranscripts() {
    if (this.pendingInputTranscript.trim()) {
      this.recordTranscriptTurn('Cliente', this.pendingInputTranscript.trim());
      this.pendingInputTranscript = '';
    }
    if (this.pendingOutputTranscript.trim()) {
      this.recordTranscriptTurn('Atendente', this.pendingOutputTranscript.trim());
      this.pendingOutputTranscript = '';
    }
  }

  _handleServerMessage(raw, onSetupComplete) {
    if (this.isTerminated) return;
    let msg;
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.setupComplete !== undefined) {
      this.geminiReady = true;
      if (typeof onSetupComplete === 'function') onSetupComplete();
      this._maybeSendGreeting();
      return;
    }

    if (msg.usageMetadata && typeof msg.usageMetadata === 'object') {
      const u = msg.usageMetadata;
      if (Number.isFinite(Number(u.promptTokenCount))) {
        this.promptTokens += Number(u.promptTokenCount);
      }
      if (Number.isFinite(Number(u.responseTokenCount))) {
        this.responseTokens += Number(u.responseTokenCount);
      }
      if (Number.isFinite(Number(u.totalTokenCount))) {
        this.totalTokens = Math.max(this.totalTokens, Number(u.totalTokenCount));
      }
    }

    if (msg.toolCallCancellation?.ids && Array.isArray(msg.toolCallCancellation.ids)) {
      for (const id of msg.toolCallCancellation.ids) {
        if (id) this.cancelledToolCallIds.add(String(id));
      }
    }

    if (msg.toolCall?.functionCalls && Array.isArray(msg.toolCall.functionCalls)) {
      void this._handleToolCalls(msg.toolCall.functionCalls);
    }

    const sc = msg.serverContent;
    if (sc && typeof sc === 'object') {
      if (sc.interrupted) {
        this.interruptAgent('gemini_vad_interrupted');
      }

      if (sc.inputTranscription?.text) {
        this.pendingInputTranscript += String(sc.inputTranscription.text);
        if (!this.speechStartAt) this.markUserSpeechStarted(Date.now());
      }

      if (sc.outputTranscription?.text) {
        if (this.pendingInputTranscript.trim()) {
          this.recordTranscriptTurn('Cliente', this.pendingInputTranscript.trim());
          this.pendingInputTranscript = '';
        }
        this.pendingOutputTranscript += String(sc.outputTranscription.text);
      }

      const parts = sc.modelTurn?.parts;
      if (Array.isArray(parts)) {
        for (const part of parts) {
          const inline = part?.inlineData;
          if (inline?.data && String(inline.mimeType || '').startsWith('audio/pcm')) {
            if (this.pendingInputTranscript.trim()) {
              this.recordTranscriptTurn('Cliente', this.pendingInputTranscript.trim());
              this.pendingInputTranscript = '';
            }
            const pcm = Buffer.from(inline.data, 'base64');
            const rateMatch = String(inline.mimeType).match(/rate=(\d+)/i);
            const rate = rateMatch ? Number(rateMatch[1]) : 24000;
            const pcm8k = rate === 16000
              ? this.resampler16to8.process(pcm)
              : rate === 8000
                ? pcm
                : this.resampler24to8.process(pcm);
            const smoothed = this.reconFilter8k.process(pcm8k);
            this.markAgentFirstAudio(Date.now());
            this._pushAgentPcm8k(smoothed);
          }
        }
      }

      if (sc.turnComplete) {
        this._flushPendingTranscripts();
        this._endAgentPlayback();
      }
    }

    if (msg.error) {
      console.error(`[${this.callId}] 🔴 Erro Gemini Live:`, JSON.stringify(msg.error));
      if (!this.geminiReady) {
        this.failureStage = 'ai_provider';
        this.terminateCall('gemini_provider_error');
      }
    }
  }

  async _handleToolCalls(functionCalls) {
    const responses = [];
    for (const fc of functionCalls) {
      const id = String(fc?.id || '');
      const name = String(fc?.name || '').trim();
      if (!name || (id && this.cancelledToolCallIds.has(id))) continue;
      const args = fc.args && typeof fc.args === 'object' ? fc.args : {};
      const result = await this._executeToolCall(name, args);
      if (this.isTerminated) return;
      responses.push({
        id,
        name,
        response: { result },
      });
    }
    if (responses.length > 0 && !this.isTerminated) {
      this._sendEvent({
        toolResponse: {
          functionResponses: responses,
        },
      });
    }
  }

  async stop() {
    this._flushPendingTranscripts();

    if (!this.costRecorded && this.startedAt) {
      this.costRecorded = true;
      try {
        const durationSec = Math.max(1, Math.floor((Date.now() - this.startedAt.getTime()) / 1000));
        const { model } = this.getCredentials();
        this.costTracker.recordUsage({
          callId: this.callId,
          tenantId: this.tenant?.id || 'default',
          provider: 'gemini',
          model,
          usage: {
            durationSec,
            input_tokens: this.promptTokens || Math.round(durationSec * 25),
            output_tokens: this.responseTokens || Math.round(durationSec * 25),
            total_tokens: this.totalTokens || this.promptTokens + this.responseTokens || Math.round(durationSec * 50),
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

    if (this.geminiSocket) {
      try { this.geminiSocket.close(); } catch {}
      this.geminiSocket = null;
    }
    this.geminiConnected = false;
    this.geminiReady = false;
    await this._stopCommon();
  }
}

module.exports = GeminiLiveBridge;
