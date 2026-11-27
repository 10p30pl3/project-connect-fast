'use strict';

const WebSocket = require('ws');
const aiProviderManager = require('../utils/ai-provider-manager');
const { createLlmAdapter } = require('./pipeline/llm-adapter');
const { SentenceChunker } = require('./pipeline/sentence-chunker');
const { upsample8to16, linear16ToMulaw, mulawToLinear16 } = require('../utils/audio-resampler');
const { StsBridgeBase, DEFAULT_VOICE_TOOLS } = require('./sts-bridge-base');

/**
 * CartesiaS2SBridge — Motor Cartesia dual-mode (`stsEngine: 'cartesia'`):
 * - mode === 'agent': Agente Gerenciado Cartesia Line (`wss://api.cartesia.ai/agents/stream/{agent_id}`)
 * - mode === 'direct': Pipeline Cartesia nativo (Ink STT -> LlmAdapter SSE + SentenceChunker -> Sonic TTS)
 */
class CartesiaS2SBridge extends StsBridgeBase {
  constructor(tenant = {}, sipHeaders = {}, options = {}) {
    super('cartesia', tenant, sipHeaders, options);
    this.WebSocketClass = options.WebSocketClass || WebSocket;
    this.customLlmAdapter = options.llmAdapter || null;

    this.agentSocket = null;
    this.sttSocket = null;
    this.ttsSocket = null;

    this.streamReady = false;
    this.streamId = null;
    this.costRecorded = false;
    this.greetingSent = false;

    this.turnGeneration = 0;
    this.activeAbortController = null;
    this.activeContextId = null;
    this.promptTokens = 0;
    this.completionTokens = 0;
    this.ttsCharacters = 0;
    this.bargeInConsecutiveFrames = 0;

    const basePrompt =
      this.tenant.instructions ||
      this.tenant.systemPrompt ||
      'Você é um assistente de voz cordial e objetivo. Responda em português do Brasil em 1 a 2 frases curtas.';
    this.messages = [{ role: 'system', content: basePrompt }];
  }

  getCredentials() {
    const rawProv = aiProviderManager.getRaw('cartesia') || {};
    const cfg = this.tenant?.cartesiaConfig || {};
    const apiKey = String(cfg.apiKey || rawProv.apiKey || process.env.CARTESIA_API_KEY || '').trim();
    const apiVersion = String(cfg.apiVersion || process.env.CARTESIA_API_VERSION || '2026-08-14').trim();
    const mode = cfg.mode === 'agent' || (cfg.mode !== 'direct' && cfg.agentId) ? 'agent' : 'direct';
    return {
      apiKey,
      apiVersion,
      mode,
      agentId: cfg.agentId ? String(cfg.agentId).trim() : '',
      voiceId: String(cfg.voiceId || 'db6b0ed5-d5d3-463d-ae85-518a07d3c2b4').trim(),
      ttsModel: String(cfg.ttsModel || 'sonic-3.6').trim(),
      speed: Number(cfg.speed ?? 1.0),
      emotion: cfg.emotion || 'neutral',
      sttModel: String(cfg.sttModel || 'ink-2').trim(),
      language: String(cfg.language || 'pt').trim(),
      llmProvider: String(cfg.llmProvider || 'openai').trim(),
      llmModel: String(cfg.llmModel || 'gpt-4o-mini').trim(),
      llmBaseUrl: String(cfg.llmBaseUrl || '').trim(),
      llmApiKey: String(cfg.llmApiKey || '').trim(),
    };
  }

  _buildOpenAiTools() {
    const custom = Array.isArray(this.tenant?.tools)
      ? this.tenant.tools.map((t) => ({
          type: 'function',
          function: {
            name: t.name,
            description: t.description || t.name,
            parameters: t.parameters || { type: 'object', properties: {} },
          },
        }))
      : [];
    const base = DEFAULT_VOICE_TOOLS.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
    return [...base, ...custom];
  }

  async start(params = {}) {
    await this._initializeMediaAndAcoustic(params);
    if (this.isTerminated) return { ok: false, callId: this.callId, engine: 'cartesia' };

    const creds = this.getCredentials();
    if (!creds.apiKey) {
      this.failureStage = 'ai_provider';
      this.terminateCall('cartesia_auth_failed');
      return { ok: false, callId: this.callId, engine: 'cartesia', error: 'cartesia_auth_failed' };
    }

    if (creds.mode === 'agent') {
      if (!creds.agentId) {
        this.failureStage = 'ai_provider';
        this.terminateCall('cartesia_agent_not_found');
        return { ok: false, callId: this.callId, engine: 'cartesia', error: 'cartesia_agent_not_found' };
      }
      await this._connectManagedAgent(creds);
    } else {
      await this._connectDirectMode(creds);
    }

    return { ok: !this.isTerminated, callId: this.callId, engine: 'cartesia', mode: creds.mode };
  }

  _openSocket(url, headers) {
    return new this.WebSocketClass(url, { headers });
  }

  _sanitizeId(raw) {
    return String(raw || 'call').replace(/[^a-zA-Z0-9_-]/g, '_');
  }

  _makeContextId(suffix) {
    return `${this._sanitizeId(this.callId)}-${suffix}`;
  }

  // =========================================================================
  // MODO A: Agente Gerenciado Cartesia Line
  // =========================================================================
  _connectManagedAgent(creds) {
    const baseUrl = this.options.agentWsUrl || `wss://api.cartesia.ai/agents/stream/${encodeURIComponent(creds.agentId)}`;
    const headers = {
      Authorization: `Bearer ${creds.apiKey}`,
      'Cartesia-Version': creds.apiVersion,
    };

    return new Promise((resolve) => {
      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        resolve(ok);
      };
      const timer = setTimeout(() => {
        if (!settled) {
          this.failureStage = 'ai_provider';
          this.terminateCall('cartesia_connect_timeout');
          done(false);
        }
      }, Number(this.options.connectTimeoutMs || 6000));
      if (typeof timer.unref === 'function') timer.unref();

      try {
        this.agentSocket = this._openSocket(baseUrl, headers);
      } catch {
        clearTimeout(timer);
        this.failureStage = 'ai_provider';
        this.terminateCall('cartesia_connection_failed');
        done(false);
        return;
      }

      this.agentSocket.on('open', () => {
        this.streamId = this._sanitizeId(this.callId);
        this._sendAgent({
          event: 'start',
          stream_id: this.streamId,
          config: {
            input_format: 'pcm_mulaw',
            output_format: 'pcm_mulaw',
            sample_rate: 8000,
          },
          metadata: {
            callId: this.callId,
            caller: this.caller,
            called: this.called,
            language: creds.language,
          },
        });
      });

      this.agentSocket.on('message', (raw) => {
        let msg;
        try {
          msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
        } catch {
          return;
        }
        if (msg.event === 'error' || msg.type === 'error' || msg.error || Number(msg.status_code) >= 400) {
          console.error(`[${this.callId}] 🔴 Erro Cartesia Agent:`, JSON.stringify(msg));
          return;
        }
        if (msg.event === 'ack') {
          clearTimeout(timer);
          this.streamReady = true;
          this.streamId = msg.stream_id || this.streamId || this.callId;
          done(true);
          return;
        }
        if (msg.event === 'media_output') {
          const b64 = msg.media?.payload || msg.audio || '';
          if (!b64) return;
          const rawBuf = Buffer.from(b64, 'base64');
          const fmt = String(msg.media?.format || 'pcm_mulaw');
          const pcm8k = fmt === 'pcm_s16le'
            ? (Number(msg.media?.sample_rate || 16000) === 24000 ? this.resampler24to8.process(rawBuf) : this.resampler16to8.process(rawBuf))
            : mulawToLinear16(rawBuf);
          if (this.speechStartAt && this.firstAudioLoggedTurn !== this.turnIndex) {
            this.firstAudioLoggedTurn = this.turnIndex;
            this.recordLatencySample(Date.now() - this.speechStartAt, this.lastBargeInStopMs);
            this.speechStartAt = null;
          }
          this._pushAgentPcm8k(pcm8k);
          return;
        }
        if (msg.event === 'clear') {
          const t0 = Date.now();
          this._clearPlaybackBuffer();
          this.lastBargeInStopMs = Math.max(0, Date.now() - t0);
          this.emit('barge_in', { callId: this.callId, reason: 'cartesia_clear', stopMs: this.lastBargeInStopMs });
          return;
        }
        if (msg.event === 'transcript' && msg.text) {
          this.recordTranscriptTurn(msg.role === 'user' ? 'Cliente' : 'Atendente', msg.text);
          return;
        }
        if (msg.event === 'transfer_call') {
          void this._executeToolCall('transferHuman', { target: msg.target, reason: msg.reason });
          return;
        }
        if (msg.event === 'end_call') {
          this.terminateCall(msg.reason || 'cartesia_agent_ended');
          return;
        }
        if (msg.event === 'tool_call' && msg.name) {
          void this._executeToolCall(msg.name, msg.arguments || {});
        }
      });

      this.agentSocket.on('error', () => {
        clearTimeout(timer);
        if (!this.streamReady) {
          this.failureStage = 'ai_provider';
          this.terminateCall('cartesia_connection_failed');
          done(false);
        }
      });

      this.agentSocket.on('close', (code) => {
        clearTimeout(timer);
        this.streamReady = false;
        if (!this.isTerminated) {
          this.failureStage = 'ai_provider';
          const reason = code === 4401 ? 'cartesia_auth_failed' : code === 4404 ? 'cartesia_agent_not_found' : 'cartesia_disconnected';
          this.terminateCall(reason);
        }
        done(false);
      });
    });
  }

  _sendAgent(payload) {
    if (!this.agentSocket || this.agentSocket.readyState !== 1) return false;
    try {
      this.agentSocket.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  _buildSttWsUrl(creds = this.getCredentials()) {
    const lang = creds.language === 'auto' ? 'pt' : creds.language;
    if (creds.sttModel === 'ink-whisper') {
      return `wss://api.cartesia.ai/stt/websocket?model=ink-whisper&language=${encodeURIComponent(lang)}&encoding=pcm_s16le&sample_rate=16000&min_volume=0.05&max_silence_duration_secs=0.5`;
    }
    return `wss://api.cartesia.ai/stt/turns/websocket?model=${encodeURIComponent(creds.sttModel)}&language=${encodeURIComponent(lang)}&encoding=pcm_s16le&sample_rate=16000`;
  }

  // =========================================================================
  // MODO B: Cartesia Direto (Ink STT -> LlmAdapter SSE + SentenceChunker -> Sonic TTS)
  // =========================================================================
  async _connectDirectMode(creds) {
    this.llmAdapter = this.customLlmAdapter || createLlmAdapter(
      {
        provider: creds.llmProvider,
        model: creds.llmModel,
        baseUrl: creds.llmBaseUrl,
        apiKey: creds.llmApiKey,
        temperature: 0.4,
        maxTokens: 220,
      },
      this.tenant,
    );

    const headers = {
      Authorization: `Bearer ${creds.apiKey}`,
      'X-API-Key': creds.apiKey,
      'Cartesia-Version': creds.apiVersion,
    };

    const defaultStt = this._buildSttWsUrl(creds);
    const defaultTts = `wss://api.cartesia.ai/tts/websocket?cartesia_version=${encodeURIComponent(creds.apiVersion)}`;
    const sttUrl = this.options.sttWsUrl || defaultStt;
    const ttsUrl = this.options.ttsWsUrl || defaultTts;

    await Promise.all([
      this._connectInkStt(sttUrl, headers),
      this._connectSonicTts(ttsUrl, headers),
    ]);

    if (!this.isTerminated && this.sttSocket && this.ttsSocket) {
      this.streamReady = true;
      this._maybeSendDirectGreeting(creds);
    }
  }

  _connectInkStt(url, headers) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (ok) => {
        if (!settled) { settled = true; resolve(ok); }
      };
      try {
        this.sttSocket = this._openSocket(url, headers);
      } catch {
        this.terminateCall('cartesia_stt_failed');
        done(false);
        return;
      }
      this.sttSocket.on('open', () => done(true));
      this.sttSocket.on('message', (raw) => {
        if (this.isTerminated) return;
        let msg;
        try { msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8')); } catch { return; }
        if (msg.type === 'error' || msg.error || Number(msg.status_code) >= 400) {
          console.error(`[${this.callId}] 🔴 Erro Cartesia Ink STT:`, JSON.stringify(msg));
          return;
        }
        let text = '';
        if (msg.type === 'turn.end' && msg.transcript) {
          text = String(msg.transcript).trim();
        } else if (msg.type === 'transcript' && msg.is_final === true && msg.text) {
          text = String(msg.text).trim();
        }
        if (!text || !/[\p{L}\p{N}].*[\p{L}\p{N}]/u.test(text)) return;
        if (this.isBargeinGraceActive()) return;

        this.speechStartAt = Date.now();
        this.recordTranscriptTurn('Cliente', text);
        void this._runDirectTurn(text);
      });
      this.sttSocket.on('unexpected-response', (_req, upRes) => {
        const statusCode = upRes?.statusCode || 502;
        console.error(`[${this.callId}] 🔴 Handshake Cartesia Ink STT rejeitado (HTTP ${statusCode})`);
        if (!settled) {
          this.terminateCall('cartesia_stt_failed');
          done(false);
        }
      });
      this.sttSocket.on('error', (err) => {
        console.error(`[${this.callId}] 🔴 Erro WS Cartesia Ink STT:`, err?.message || err);
        if (!settled) {
          this.terminateCall('cartesia_stt_failed');
          done(false);
        }
      });
      this.sttSocket.on('close', (code, reason) => {
        const reasonStr = reason ? reason.toString('utf8') : '';
        if (!this.isTerminated) {
          console.warn(`[${this.callId}] ⚠️ Cartesia Ink STT fechado inesperadamente (WS ${code}${reasonStr ? `: ${reasonStr}` : ''})`);
          this.terminateCall('cartesia_stt_disconnected');
        }
        done(false);
      });
    });
  }

  _connectSonicTts(url, headers) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (ok) => {
        if (!settled) { settled = true; resolve(ok); }
      };
      try {
        this.ttsSocket = this._openSocket(url, headers);
      } catch {
        this.terminateCall('cartesia_tts_failed');
        done(false);
        return;
      }
      this.ttsSocket.on('open', () => done(true));
      this.ttsSocket.on('message', (raw) => {
        if (this.isTerminated) return;
        let msg;
        try { msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8')); } catch { return; }
        if (msg.type === 'error' || msg.error || Number(msg.status_code) >= 400) {
          console.error(`[${this.callId}] 🔴 Erro Cartesia Sonic TTS:`, JSON.stringify(msg));
        }
        if (msg.context_id && this.activeContextId && msg.context_id !== this.activeContextId) {
          // Descarta chunks obsoletos pós-barge-in
          return;
        }
        if ((msg.type === 'chunk' || msg.data) && msg.data) {
          const rawAudio = Buffer.from(msg.data, 'base64');
          const pcm8k = mulawToLinear16(rawAudio);
          if (this.speechStartAt && this.firstAudioLoggedTurn !== this.turnIndex) {
            this.firstAudioLoggedTurn = this.turnIndex;
            this.recordLatencySample(Date.now() - this.speechStartAt, this.lastBargeInStopMs);
            this.speechStartAt = null;
          }
          this._pushAgentPcm8k(pcm8k);
        }
        if (msg.done) {
          this._endAgentPlayback();
        }
      });
      this.ttsSocket.on('unexpected-response', (_req, upRes) => {
        const statusCode = upRes?.statusCode || 502;
        console.error(`[${this.callId}] 🔴 Handshake Cartesia Sonic TTS rejeitado (HTTP ${statusCode})`);
        if (!settled) {
          this.terminateCall('cartesia_tts_failed');
          done(false);
        }
      });
      this.ttsSocket.on('error', (err) => {
        console.error(`[${this.callId}] 🔴 Erro WS Cartesia Sonic TTS:`, err?.message || err);
        if (!settled) {
          this.terminateCall('cartesia_tts_failed');
          done(false);
        }
      });
      this.ttsSocket.on('close', (code, reason) => {
        const reasonStr = reason ? reason.toString('utf8') : '';
        if (!this.isTerminated) {
          console.warn(`[${this.callId}] ⚠️ Cartesia Sonic TTS fechado inesperadamente (WS ${code}${reasonStr ? `: ${reasonStr}` : ''})`);
          this.terminateCall('cartesia_tts_disconnected');
        }
        done(false);
      });
    });
  }

  _maybeSendDirectGreeting(creds) {
    if (this.greetingSent || this.tenant.skipInitialGreeting || this.isTerminated) return;
    const greeting = String(this.tenant.greetingInstructions || '').trim();
    if (!greeting && this.tenant.firstMessageMode === 'assistant-waits-for-user') return;
    this.greetingSent = true;
    let text = greeting || 'Olá! Aqui é o atendimento inteligente da Voll. Como posso ajudar hoje?';
    if (greeting && /^(diga|cumprimente|fale|responda)\b/i.test(greeting)) {
      const match = greeting.match(/['"“]([^'"”]{4,})['"”]/);
      if (match?.[1]) text = match[1].trim();
    }
    void this._beginGreetingGrace();
    const ctxId = this._makeContextId(`g-${++this.turnGeneration}`);
    this._sendSonicChunk(text, ctxId, false, creds);
    this.recordTranscriptTurn('Atendente', text);
  }

  _sendSonicChunk(sentence, contextId, cont = false, creds = this.getCredentials()) {
    if (!this.ttsSocket || this.ttsSocket.readyState !== 1 || !sentence) return;
    this.activeContextId = contextId;
    this.ttsCharacters += sentence.length;
    try {
      this.ttsSocket.send(
        JSON.stringify({
          model_id: creds.ttsModel,
          transcript: sentence,
          voice: { mode: 'id', id: creds.voiceId },
          language: creds.language === 'auto' ? 'pt' : creds.language,
          context_id: contextId,
          continue: cont,
          output_format: {
            container: 'raw',
            encoding: 'pcm_mulaw',
            sample_rate: 8000,
          },
        }),
      );
    } catch {}
  }

  async _runDirectTurn(userText) {
    if (this.isTerminated) return;
    if (this.activeAbortController) {
      try { this.activeAbortController.abort(new Error('superseded_turn')); } catch {}
    }
    const gen = ++this.turnGeneration;
    const contextId = this._makeContextId(`t-${gen}`);
    this.activeContextId = contextId;
    this.activeAbortController = new AbortController();
    const { signal } = this.activeAbortController;

    this.messages.push({ role: 'user', content: userText });
    const chunker = new SentenceChunker({ sentenceMinChars: 14 });
    const creds = this.getCredentials();

    try {
      const llmRes = await this.llmAdapter.streamChat(this.messages, {
        tools: this._buildOpenAiTools(),
        signal,
        onTextDelta: (delta) => {
          if (this.isTerminated || gen !== this.turnGeneration || signal.aborted) return;
          const sentences = chunker.push(delta);
          for (const sentence of sentences) {
            this._sendSonicChunk(`${sentence} `, contextId, true, creds);
          }
        },
      });
      if (this.isTerminated || gen !== this.turnGeneration || signal.aborted) return;

      const tailChunks = chunker.flush();
      if (tailChunks.length > 0) {
        for (let i = 0; i < tailChunks.length; i += 1) {
          this._sendSonicChunk(tailChunks[i], contextId, i < tailChunks.length - 1, creds);
        }
      } else if (llmRes.text) {
        this._sendSonicChunk(' ', contextId, false, creds);
      }

      this.promptTokens += Number(llmRes.usage?.promptTokens || 0);
      this.completionTokens += Number(llmRes.usage?.completionTokens || 0);
      if (llmRes.text) {
        this.messages.push({ role: 'assistant', content: llmRes.text });
        this.recordTranscriptTurn('Atendente', llmRes.text);
      }

      if (Array.isArray(llmRes.toolCalls) && llmRes.toolCalls.length > 0) {
        for (const tc of llmRes.toolCalls) {
          let args = {};
          try { args = tc.arguments ? JSON.parse(tc.arguments) : {}; } catch {}
          console.log(`[${this.callId}] 🛠️ Tool Cartesia executada (${tc.name}):`, JSON.stringify(args));
          await this._executeToolCall(tc.name, args);
        }
      }
    } catch (err) {
      if (!signal.aborted && !this.isTerminated) {
        console.error(`[${this.callId}] 🔴 Erro no turno Cartesia Direct:`, err?.message || err);
      }
    }
  }

  onCustomerAudio(pcm8k, rms) {
    if (!this.streamReady || this.isMuted || this.isOnHold) return;
    const creds = this.getCredentials();

    if (creds.mode === 'agent') {
      const mulaw = linear16ToMulaw(pcm8k);
      this._sendAgent({
        event: 'media_input',
        stream_id: this.streamId || this.callId,
        media: { payload: mulaw.toString('base64') },
      });
      return;
    }

    if (this.isAgentTalking && this.canTriggerBargeIn() && rms >= 0.05) {
      this.bargeInConsecutiveFrames += 1;
      if (this.bargeInConsecutiveFrames >= 2) {
        this.bargeInConsecutiveFrames = 0;
        void this.interruptAgent('local_vad');
      }
    } else {
      this.bargeInConsecutiveFrames = 0;
    }

    if (this.sttSocket && this.sttSocket.readyState === 1) {
      try {
        const audio16k = this.isBargeinGraceActive() ? Buffer.alloc(pcm8k.length * 2) : upsample8to16(pcm8k);
        this.sttSocket.send(audio16k);
      } catch {}
    }
  }

  onDtmfDigits(digits) {
    const creds = this.getCredentials();
    if (creds.mode === 'agent') {
      this._sendAgent({ event: 'dtmf', stream_id: this.streamId, digits });
    } else {
      void this._runDirectTurn(`[DTMF digitado pelo cliente: ${digits}]`);
    }
  }

  interruptAgent(reason = 'barge_in') {
    const t0 = Date.now();
    this.turnGeneration += 1;
    const prevContextId = this.activeContextId;
    this.activeContextId = null;
    if (this.activeAbortController) {
      try { this.activeAbortController.abort(new Error(`barge_in:${reason}`)); } catch {}
      this.activeAbortController = null;
    }
    if (this.ttsSocket && this.ttsSocket.readyState === 1 && prevContextId) {
      try {
        this.ttsSocket.send(JSON.stringify({ context_id: prevContextId, cancel: true }));
      } catch {}
    }
    this._clearPlaybackBuffer();
    this.lastBargeInStopMs = Math.max(0, Date.now() - t0);
    this.emit('barge_in', { callId: this.callId, reason, stopMs: this.lastBargeInStopMs });
    return { interrupted: true, stopMs: this.lastBargeInStopMs };
  }

  say(text, { interrupt = true } = {}) {
    if (!text || this.isTerminated) return { text, interrupt };
    if (interrupt && this.isAgentTalking) this.interruptAgent('say_interrupt');
    const creds = this.getCredentials();
    if (creds.mode === 'agent') {
      this._sendAgent({ event: 'user_message', stream_id: this.streamId, text: String(text) });
    } else {
      const ctxId = this._makeContextId(`say-${++this.turnGeneration}`);
      this._sendSonicChunk(String(text), ctxId, false, creds);
      this.recordTranscriptTurn('Atendente', String(text));
    }
    return { text, interrupt };
  }

  async stop() {
    if (this.activeAbortController) {
      try { this.activeAbortController.abort(new Error('bridge_stopped')); } catch {}
      this.activeAbortController = null;
    }

    if (!this.costRecorded && this.startedAt) {
      this.costRecorded = true;
      try {
        const durationSec = Math.max(1, Math.floor((Date.now() - this.startedAt.getTime()) / 1000));
        const creds = this.getCredentials();
        this.costTracker.recordUsage({
          callId: this.callId,
          tenantId: this.tenant?.id || 'default',
          provider: 'cartesia',
          model: creds.mode === 'agent' ? 'cartesia-line-agent' : `${creds.sttModel}+${creds.ttsModel}`,
          usage: {
            mode: creds.mode,
            durationSec,
            promptTokens: this.promptTokens,
            completionTokens: this.completionTokens,
            ttsCharacters: this.ttsCharacters,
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

    for (const sockKey of ['agentSocket', 'sttSocket', 'ttsSocket']) {
      if (this[sockKey]) {
        try { this[sockKey].close(); } catch {}
        this[sockKey] = null;
      }
    }
    this.streamReady = false;
    await this._stopCommon();
  }
}

module.exports = CartesiaS2SBridge;
