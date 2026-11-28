'use strict';

const { EventEmitter } = require('events');
const WsMediaBridge = require('./ws-media-bridge');
const { WhisperSession, whisperPool } = require('./whisper-client');
const { CallRecorder, formatDateTime } = require('../utils/call-recorder');
const EnergyManager = require('../utils/energy-manager');
const CrosstalkFilter = require('../utils/crosstalk-filter');
const FrameVad = require('../utils/frame-vad');
const aiCostTracker = require('../utils/ai-cost-tracker');
const {
  StatefulResampler24to8,
  StatefulResampler16to8,
  StatefulReconstructionFilter8k,
} = require('../utils/audio-resampler');
const { LiveMonitor } = require('../utils/live-monitor');
const { executeCustomTool } = require('../utils/tool-executor');
const { redactPii } = require('../utils/pii-redactor');

function deepFreezeClone(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  try {
    return JSON.parse(JSON.stringify(obj));
  } catch {
    return { ...obj };
  }
}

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

function formatDelayLabel(delayMs) {
  if (delayMs === null || delayMs === undefined || !Number.isFinite(delayMs)) return null;
  if (delayMs === 0) return 'Delay: < 1s';
  if (delayMs < 1000) return `Delay: ${Math.round(delayMs)}ms`;
  const sec = delayMs / 1000;
  return `Delay: ${sec >= 10 ? Math.round(sec) : sec.toFixed(1)}s`;
}

const DEFAULT_VOICE_TOOLS = [
  {
    type: 'function',
    name: 'transferHuman',
    description: 'Transfere a chamada para um atendente humano ou agenda atendimento.',
    parameters: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: 'Motivo da transferência' },
      },
    },
  },
  {
    type: 'function',
    name: 'spam',
    description:
      'Encerra a chamada SOMENTE quando o interlocutor confirmar explicitamente ser engano, trote ou não desejar atendimento. Nunca acione por ruído ou silêncio.',
    parameters: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: 'Motivo do encerramento' },
      },
    },
  },
];

/**
 * Base compartilhada para os bridges Inworld STS e Cartesia garantindo aderência integral ao
 * padrão acústico (`ai-sts-pipeline-standard.md`), gravação fail-open, LiveMonitor,
 * barge-in < 300ms, controles in-call, snapshot imutável por sessão e limites de duração.
 */
class StsBridgeBase extends EventEmitter {
  constructor(engineName, tenant = {}, sipHeaders = {}, options = {}) {
    super();
    this.stsEngine = engineName;
    // Snapshot congelado no início da chamada (FR-015)
    this.tenant = deepFreezeClone(tenant || {});
    this.sipHeaders = { ...(sipHeaders || {}) };
    this.options = options || {};

    this.callHistoryManager = options.callHistoryManager || null;
    this.costTracker = options.costTracker || aiCostTracker;
    this.toolExecutor = options.toolExecutor || null;

    this.endpoint = null;
    this.dialog = null;
    this.channelUuid = null;
    this.callId = null;
    this.caller = null;
    this.called = null;
    this.mediaBridge = null;
    this.recorder = null;
    this.whisperSession = null;
    this.liveMonitor = null;
    this.cleanupHandler = null;

    this.energyManager = new EnergyManager();
    this.resampler24to8 = new StatefulResampler24to8();
    this.resampler16to8 = new StatefulResampler16to8();
    this.reconFilter8k = new StatefulReconstructionFilter8k();

    this.crosstalkMode = String(
      this.sipHeaders['x-crosstalk-mode'] || this.tenant.crosstalkFilter?.mode || 'atual',
    ).toLowerCase();
    this.crosstalkRatio = Number(this.tenant.crosstalkFilter?.ratio ?? process.env.CROSSTALK_RATIO ?? 0.45);
    this.isDspFilterActive = this.crosstalkMode === 'atual' || this.crosstalkMode === 'dsp';
    this.isNeuralFilterActive = this.crosstalkMode === 'wespeaker' || this.crosstalkMode === 'ecapa';
    this.crosstalkFilter = this.isDspFilterActive ? new CrosstalkFilter({ ratio: this.crosstalkRatio, hangoverMs: 400 }) : null;
    this.frameVad = new FrameVad({
      minRms: Number(this.tenant?.bargeinMinRms || process.env.BARGEIN_MIN_RMS || 550),
      attackFrames: Number(this.tenant?.bargeinAttackFrames || process.env.BARGEIN_ATTACK_FRAMES || 3),
      noiseRatio: 2.8,
    });
    this._lastLocalBargeInActive = false;

    this.deviceMode = 'viva_voz';
    this.currentProfile = 'SILENCE';
    this.startedAt = null;
    this.isActive = false;
    this.isTerminated = false;
    this.isMuted = false;
    this.isOnHold = false;
    this.isAgentTalking = false;
    this.isSafetyExpiring = false;
    this.isGreetingInProgress = false;
    this.isMicMutedByGrace = false;
    this.graceCompleted = false;
    this.bargeinGraceSec = Number(this.tenant?.bargeinGraceSec ?? process.env.BARGEIN_GRACE_SEC ?? 1.5);
    this.greetingAudioBytes = 0;
    this.agentPlaybackStartTime = null;

    this.dtmfBuffer = '';
    this.dtmfTimer = null;
    this.warningDurationTimer = null;
    this.maxDurationTimer = null;
    this.greetingSafetyTimer = null;

    this.transcriptLog = [];
    this.lastTurn = null;
    this.lastClientTurnTime = null;
    this.hasHadClientTurn = false;
    this.speechStartAt = null;
    this._localSpeechActive = false;
    this._localSilenceFrames = 0;
    this._lastUserSpeechEndAt = null;
    this._lastMeasuredTurnDelayMs = null;
    this._pendingAgentTurnEntry = null;
    this.firstAudioLoggedTurn = -1;
    this.turnIndex = 0;
    this.turnMetrics = [];
    this.lastBargeInStopMs = null;

    this.isAmdEnabled = Boolean(this.tenant?.amd?.enabled);
    this.isSttEnabled = Boolean(this.tenant?.stt?.enabled);
    this.amdResult = this.isAmdEnabled ? 'EM_ANALISE' : 'N/A';
    this.failureStage = 'none';
    this.correlationId = null;

    this.handleDtmf = this.handleDtmf.bind(this);
  }

  setCleanupHandler(fn) {
    this.cleanupHandler = fn;
  }

  safeApi(cmd) {
    if (!this.endpoint || typeof this.endpoint.api !== 'function' || this.isTerminated) {
      return Promise.resolve(null);
    }
    return this.endpoint.api(cmd).catch(() => null);
  }

  isBargeinGraceActive() {
    if (this.graceCompleted) return false;
    if (this.isGreetingInProgress || this.isMicMutedByGrace) return true;
    if (!this.startedAt || this.bargeinGraceSec <= 0) return false;
    return (Date.now() - this.startedAt.getTime()) / 1000 < this.bargeinGraceSec;
  }

  canTriggerBargeIn() {
    if (this.isSafetyExpiring || this.isTerminated) return false;
    if (this.isGreetingInProgress || this.isMicMutedByGrace) return false;
    if (this.isBargeinGraceActive()) return false;
    return true;
  }

  async openCustomerChannel(reason = 'greeting_completed') {
    if (!this.isMicMutedByGrace && !this.isGreetingInProgress) return;
    this.isGreetingInProgress = false;
    this.isMicMutedByGrace = false;
    this.graceCompleted = true;
    if (this.greetingSafetyTimer) {
      clearTimeout(this.greetingSafetyTimer);
      this.greetingSafetyTimer = null;
    }
    if (this.endpoint && this.channelUuid && !this.isTerminated) {
      await this.safeApi(`uuid_audio ${this.channelUuid} stop read`);
      await this.safeApi(`uuid_audio ${this.channelUuid} stop`);
    }
    this.emit('greeting_completed', { callId: this.callId, reason });
  }

  async _beginGreetingGrace() {
    if (this.bargeinGraceSec <= 0 || this.tenant.skipInitialGreeting) return;
    this.isGreetingInProgress = true;
    this.isMicMutedByGrace = true;
    if (this.endpoint && this.channelUuid && !this.isTerminated) {
      await this.safeApi(`uuid_audio ${this.channelUuid} start read mute`);
    }
    const maxGraceMs = Math.max(1500, Math.round(this.bargeinGraceSec * 1000) + 1500);
    this.greetingSafetyTimer = setTimeout(() => {
      void this.openCustomerChannel('greeting_grace_timeout');
    }, maxGraceMs);
    if (typeof this.greetingSafetyTimer.unref === 'function') this.greetingSafetyTimer.unref();
  }

  async _initializeMediaAndAcoustic({ callId, endpoint = null, dialog = null, caller = null, called = null, mediaBridge = null }) {
    this.callId = callId || `${this.stsEngine}_${Date.now()}`;
    this.correlationId = this.callId;
    this.endpoint = endpoint;
    this.dialog = dialog;
    this.caller = caller;
    this.called = called;
    this.channelUuid = endpoint?.uuid || endpoint?.conn?.uuid || null;
    this.startedAt = new Date();
    this.isActive = true;
    this.isTerminated = false;

    this.liveMonitor = new LiveMonitor({ callId: this.callId });

    // Timers explícitos de duração máxima (Princípio VI)
    const maxDurationSec = Math.max(15, Number(this.tenant.maxDurationSec || process.env.MAX_CALL_DURATION_SEC || 180));
    if (maxDurationSec > 12) {
      this.warningDurationTimer = setTimeout(() => {
        if (!this.isTerminated) {
          this.isSafetyExpiring = true;
          this.emit('duration_warning', { callId: this.callId, remainingSec: 10 });
        }
      }, (maxDurationSec - 10) * 1000);
      if (typeof this.warningDurationTimer.unref === 'function') this.warningDurationTimer.unref();
    }
    this.maxDurationTimer = setTimeout(() => {
      if (!this.isTerminated) {
        this.failureStage = 'duration_cap';
        this.terminateCall('max_duration_reached');
      }
    }, maxDurationSec * 1000);
    if (typeof this.maxDurationTimer.unref === 'function') this.maxDurationTimer.unref();

    // Gravação estéreo dual-stream em modo fail-open (Princípio III)
    if (this.tenant.recording?.enabled !== false && !this.options.skipRecorder) {
      try {
        this.recorder = new CallRecorder({
          callId: this.callId,
          tenantId: this.tenant.id || 'default',
          recordingDir: this.tenant.recordingDir,
        });
        await this.recorder.start();
      } catch (recErr) {
        console.warn(`[${this.callId}] Aviso fail-open no CallRecorder:`, recErr.message);
        this.recorder = null;
      }
    }

    // Whisper AMD opcional (fail-open)
    if (this.isAmdEnabled && whisperPool && typeof whisperPool.getStats === 'function' && whisperPool.getStats().healthyNodes > 0) {
      try {
        this.whisperSession = new WhisperSession({ callId: this.callId, tenantId: this.tenant.id });
        this.whisperSession.start();
      } catch {
        this.whisperSession = null;
      }
    }

    if (mediaBridge) {
      this.mediaBridge = mediaBridge;
      if (this.recorder && typeof this.mediaBridge.setRecorder === 'function') {
        try { this.mediaBridge.setRecorder(this.recorder); } catch {}
      }
      if (typeof this.mediaBridge.start === 'function' && this.endpoint) {
        if (typeof this.mediaBridge.on === 'function') {
          this.mediaBridge.on('playback_ended', () => {
            this.isAgentTalking = false;
            if (this.isGreetingInProgress) {
              void this.openCustomerChannel('greeting_audio_done');
            }
          });
        }
        await this.mediaBridge.start({
          callId: this.callId,
          endpoint: this.endpoint,
          onAudio: (buf) => this._handleIncomingPcm8k(buf),
        });
      } else if (typeof this.mediaBridge.on === 'function') {
        this.mediaBridge.on('playback_ended', () => {
          this.isAgentTalking = false;
          if (this.isGreetingInProgress) {
            void this.openCustomerChannel('greeting_audio_done');
          }
        });
        this.mediaBridge.on('audio', (buf) => this._handleIncomingPcm8k(buf));
        this.mediaBridge.on('close', () => {
          if (!this.isTerminated) this.terminateCall('media_closed');
        });
      }
    } else if (this.endpoint) {
      this.mediaBridge = new WsMediaBridge();
      this.mediaBridge.on('playback_ended', () => {
        this.isAgentTalking = false;
        if (this.isGreetingInProgress) {
          void this.openCustomerChannel('greeting_audio_done');
        }
      });
      if (this.recorder && typeof this.mediaBridge.setRecorder === 'function') {
        try { this.mediaBridge.setRecorder(this.recorder); } catch {}
      }
      await this.mediaBridge.start({
        callId: this.callId,
        endpoint: this.endpoint,
        onAudio: (buf) => this._handleIncomingPcm8k(buf),
      });
    }

    if (this.endpoint && typeof this.endpoint.on === 'function') {
      try {
        this.endpoint.on('dtmf', this.handleDtmf);
      } catch {}
    }

    // Sonar 425Hz + ajuste acústico FreeSWITCH (quando em sessão ESL real)
    if (this.endpoint?.conn && this.channelUuid && !this.options.skipSonar) {
      await this.safeApi(`uuid_setvar ${this.channelUuid} noise_suppression false`);
      await this.safeApi(`uuid_setvar ${this.channelUuid} rtp_audio_in_level -3`);
      try {
        await this.endpoint.play('tone_stream://%(500,0,425)');
      } catch {}
    }
  }

  markUserSpeechStarted(ts = Date.now()) {
    this._localSpeechActive = true;
    this._localSilenceFrames = 0;
    this.speechStartAt = ts;
    this._lastMeasuredTurnDelayMs = null;
    this._pendingAgentTurnEntry = null;
    try {
      this.liveMonitor?.markUserSpeechStart(ts);
    } catch {}
  }

  markUserSpeechEnded(ts = Date.now(), endpointingMs = null) {
    this._localSpeechActive = false;
    this._localSilenceFrames = 0;
    this._lastUserSpeechEndAt = ts;
    this.speechStartAt = ts;
    this._lastMeasuredTurnDelayMs = null;
    this._pendingAgentTurnEntry = null;
    try {
      this.liveMonitor?.markUserSpeechEnd(ts, endpointingMs);
    } catch {}
  }

  markAgentFirstAudio(ts = Date.now()) {
    const refTs = this._lastUserSpeechEndAt || this.speechStartAt;
    if (!refTs || this.firstAudioLoggedTurn === this.turnIndex) return null;
    this.firstAudioLoggedTurn = this.turnIndex;
    const deltaMs = Math.max(0, Math.round(ts - refTs));
    if (this._pendingAgentTurnEntry) {
      this._pendingAgentTurnEntry.delayMs = deltaMs;
      this._pendingAgentTurnEntry.delayLabel = formatDelayLabel(deltaMs);
      this._pendingAgentTurnEntry = null;
      this._lastMeasuredTurnDelayMs = null;
    } else {
      this._lastMeasuredTurnDelayMs = deltaMs;
    }
    if (this.liveMonitor) {
      try {
        if (!this.liveMonitor._awaitingAiAfterUser) {
          this.liveMonitor.markUserSpeechEnd(refTs);
        }
        this.liveMonitor.markAiFirstAudio(ts);
      } catch {}
    }
    this.speechStartAt = null;
    this._lastUserSpeechEndAt = null;
    return this.recordLatencySample(deltaMs, this.lastBargeInStopMs);
  }

  _handleIncomingPcm8k(pcm8kBuffer) {
    if (this.isTerminated || !this.isActive || !pcm8kBuffer || pcm8kBuffer.length === 0) return;
    if (this.recorder && !this.recorder.isStopped && !this.recorder.isPaused) {
      try {
        this.recorder.writeUserChunk(pcm8kBuffer);
      } catch {}
    }
    try {
      this.liveMonitor?.pushCallerAudio(pcm8kBuffer);
    } catch {}
    try {
      this.energyManager?.processAudioChunk?.(pcm8kBuffer);
    } catch {}
    if (this.whisperSession) {
      try { this.whisperSession.pushAudio(pcm8kBuffer); } catch {}
    }

    if (this.isBargeinGraceActive()) {
      this._lastLocalBargeInActive = false;
      return;
    }

    // Avalia fala ativa local via CrosstalkFilter (DSP biométrico) ou FrameVad
    // para calibrar o voiceprint do titular e evitar falso barge-in por eco/ruído em viva-voz.
    let localBargeInActive = false;
    if (this.isDspFilterActive && this.crosstalkFilter) {
      try {
        const isPrimary = this.crosstalkFilter.process(pcm8kBuffer, this.isAgentTalking);
        localBargeInActive = Boolean(isPrimary && this.crosstalkFilter.isActivelySpeaking(this.isAgentTalking));
      } catch {}
    } else if (this.frameVad) {
      try {
        localBargeInActive = Boolean(this.frameVad.process(pcm8kBuffer));
      } catch {}
    }
    this._lastLocalBargeInActive = localBargeInActive;

    const rms = computePcm16Rms(pcm8kBuffer);
    const now = Date.now();
    if (rms >= 0.024) {
      if (!this._localSpeechActive) {
        this.markUserSpeechStarted(now);
      } else {
        this.speechStartAt = now;
        this._localSilenceFrames = 0;
      }
    } else if (this._localSpeechActive) {
      this._localSilenceFrames += 1;
      if (this._localSilenceFrames >= 10) {
        this.markUserSpeechEnded(this.speechStartAt || now);
      }
    }

    if (typeof this.onCustomerAudio === 'function') {
      this.onCustomerAudio(pcm8kBuffer, rms);
    }
  }

  _pushAgentPcm8k(pcm8k) {
    if (this.isTerminated || !pcm8k || pcm8k.length === 0) return;
    if (!this.isAgentTalking) {
      this.isAgentTalking = true;
      this.agentPlaybackStartTime = Date.now();
    }
    if (this.mediaBridge) {
      if (typeof this.mediaBridge.pushAudioChunk === 'function') {
        if (typeof this.mediaBridge.startPlaybackStream === 'function' && !this.mediaBridge.isPlaying) {
          this.mediaBridge.startPlaybackStream();
        }
        this.mediaBridge.pushAudioChunk(pcm8k);
      } else if (typeof this.mediaBridge.sendAudio === 'function') {
        this.mediaBridge.sendAudio(pcm8k);
      }
    }
    try { this.liveMonitor?.pushAgentAudio(pcm8k); } catch {}
    this.emit('audio_out', { callId: this.callId, bytes: pcm8k.length });
  }

  _endAgentPlayback() {
    if (this.mediaBridge && typeof this.mediaBridge.endPlaybackStream === 'function') {
      try { this.mediaBridge.endPlaybackStream(); } catch {}
    }
    if (this.mediaBridge && this.mediaBridge.isPlaying === true && typeof this.mediaBridge.on === 'function') {
      return;
    }
    this.isAgentTalking = false;
    if (this.isGreetingInProgress) {
      void this.openCustomerChannel('greeting_audio_done');
    }
  }

  _clearPlaybackBuffer() {
    this.isAgentTalking = false;
    this.resampler24to8?.reset?.();
    this.resampler16to8?.reset?.();
    this.reconFilter8k?.reset?.();
    this._resetAudioDsp?.();
    if (this.mediaBridge) {
      if (typeof this.mediaBridge.killAudio === 'function') this.mediaBridge.killAudio();
      if (typeof this.mediaBridge.clearAudioBuffer === 'function') this.mediaBridge.clearAudioBuffer();
      if (typeof this.mediaBridge.clearPlaybackBuffer === 'function') this.mediaBridge.clearPlaybackBuffer();
    }
  }

  recordLatencySample(timeToFirstAudioMs, bargeInStopMs = null) {
    this.turnIndex += 1;
    const sample = {
      turnIndex: this.turnIndex,
      timeToFirstAudioMs: Number.isFinite(timeToFirstAudioMs) ? Math.max(0, Math.round(timeToFirstAudioMs)) : null,
      bargeInStopMs: Number.isFinite(bargeInStopMs) ? Math.max(0, Math.round(bargeInStopMs)) : null,
      at: new Date().toISOString(),
    };
    this.turnMetrics.push(sample);
    try {
      this.callHistoryManager?.recordCallUpdate(this.callId, {
        latencyStats: this.getLatencySummary(),
      });
    } catch {}
    return sample;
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
      lastBargeInStopMs: this.lastBargeInStopMs,
    };
  }

  recordTranscriptTurn(speaker, text) {
    const cleanText = redactPii(String(text || '').trim(), Boolean(this.tenant?.piiRedactionEnabled));
    if (!cleanText) return null;

    const now = Date.now();
    if (
      this.lastTurn &&
      this.lastTurn.speaker === speaker &&
      this.lastTurn.text.toLowerCase() === cleanText.toLowerCase() &&
      now - this.lastTurn.time < 2500
    ) {
      return this.lastTurn.entry;
    }

    const role = speaker === 'Atendente' ? 'Atendente' : 'Cliente';
    const timestamp = formatDateTime();
    let delayMs = null;
    let delayLabel = null;
    let awaitingAudioForDelay = false;
    if (role === 'Cliente') {
      this.lastClientTurnTime = now;
      this.hasHadClientTurn = true;
      this._pendingAgentTurnEntry = null;
    } else {
      if (this._lastMeasuredTurnDelayMs !== null) {
        delayMs = this._lastMeasuredTurnDelayMs;
        this._lastMeasuredTurnDelayMs = null;
        this.lastClientTurnTime = null;
      } else if (this.lastClientTurnTime) {
        delayMs = Math.max(0, now - this.lastClientTurnTime);
        this.lastClientTurnTime = null;
        awaitingAudioForDelay = Boolean(this._lastUserSpeechEndAt || this.speechStartAt);
      }
      if (delayMs !== null) {
        delayLabel = formatDelayLabel(delayMs);
      } else if (!this.hasHadClientTurn) {
        delayLabel = 'Saudação';
      }
      this.hasHadClientTurn = true;
    }
    let entry = {
      timestamp,
      speaker: role,
      text: cleanText,
      delayMs,
      delayLabel,
      formatted: `[${timestamp}] ${role}: ${cleanText}`,
    };

    if (this.recorder && !this.recorder.isStopped && !this.recorder.isPaused) {
      try {
        const recEntry = this.recorder.addTranscript(role, cleanText, new Date(), { delayMs, delayLabel });
        if (recEntry) entry = recEntry;
      } catch {}
    }

    if (role === 'Atendente') {
      this._pendingAgentTurnEntry = awaitingAudioForDelay ? entry : null;
    }

    this.transcriptLog.push(entry);
    this.lastTurn = { speaker: role, text: cleanText, time: now, entry };

    try {
      this.callHistoryManager?.recordCallUpdate(this.callId, {
        transcriptTurnsCount: this.transcriptLog.length,
        lastTurn: entry,
      });
    } catch {}
    try {
      if (this.mediaBridge && typeof this.mediaBridge.sendEvent === 'function') {
        this.mediaBridge.sendEvent({
          type: 'transcript',
          speaker: role,
          text: cleanText,
          timestamp,
          delayMs,
          delayLabel,
        });
      }
    } catch {}
    return entry;
  }

  async _executeToolCall(toolName, args = {}) {
    this.emit('tool_call', { callId: this.callId, name: toolName, args });
    let result = { ok: true, status: 'executed' };

    if (typeof this.toolExecutor === 'function') {
      const res = await this.toolExecutor(toolName, args, { callId: this.callId, tenant: this.tenant });
      if (res && typeof res === 'object') result = res;
    } else if (this.toolExecutor && typeof this.toolExecutor.execute === 'function') {
      const res = await this.toolExecutor.execute(toolName, args, { callId: this.callId, tenant: this.tenant });
      if (res && typeof res === 'object') result = res;
    } else if (toolName === 'transferHuman') {
      this.emit('transfer_requested', { callId: this.callId, args });
      const target = args?.target || this.tenant?.transferConfig?.defaultTarget || null;
      if (target && this.endpoint && this.channelUuid) {
        try {
          await this.transfer(target, { mode: this.tenant?.transferConfig?.mode === 'warm' ? 'refer' : 'blind' });
          result = { ok: true, status: 'transferred', target };
        } catch (err) {
          result = { ok: false, status: 'transfer_failed', error: err instanceof Error ? err.message : String(err) };
        }
      } else {
        result = { ok: true, status: 'transfer_queued', reason: args?.reason || 'solicitado' };
      }
    } else if (toolName === 'spam') {
      result = { ok: true, status: 'spam_hangup', reason: args?.reason || 'spam' };
      const deadline = Date.now() + 3500;
      const waitPlaybackAndHangup = () => {
        if (this.isTerminated) return;
        if (this.isAgentTalking && Date.now() < deadline) {
          setTimeout(waitPlaybackAndHangup, 120).unref?.();
          return;
        }
        this.terminateCall('tool_spam');
      };
      setTimeout(waitPlaybackAndHangup, this.isAgentTalking ? 150 : 250).unref?.();
    } else {
      const customTool = (this.tenant?.tools || []).find((t) => t.name === toolName);
      if (customTool) {
        result = await executeCustomTool(customTool, args, {
          callId: this.callId,
          tenantId: this.tenant?.id,
          caller: this.caller,
          called: this.called,
        });
      }
    }
    return result;
  }

  switchCrosstalkFilter(newMode) {
    const targetMode = String(newMode || '').toLowerCase();
    if (!['atual', 'dsp', 'wespeaker', 'ecapa', 'none'].includes(targetMode)) return;
    this.crosstalkMode = targetMode;
    this.isDspFilterActive = targetMode === 'atual' || targetMode === 'dsp';
    this.isNeuralFilterActive = targetMode === 'wespeaker' || targetMode === 'ecapa';
    if (this.whisperSession) {
      try {
        this.whisperSession.setSpeakerFilter(this.isNeuralFilterActive ? targetMode : 'none');
      } catch {}
    }
  }

  handleDtmf(evt) {
    if (this.isTerminated || this.isBargeinGraceActive()) return;
    const digit = typeof evt === 'string' ? evt : evt?.dtmf || evt?.digit;
    if (!digit) return;
    if (this.isAgentTalking && typeof this.interruptAgent === 'function') {
      void Promise.resolve(this.interruptAgent('dtmf_input')).catch(() => {});
    }
    if (this.dtmfTimer) clearTimeout(this.dtmfTimer);
    if (digit === '#') {
      this.flushDtmfBuffer();
      return;
    }
    this.dtmfBuffer += String(digit);
    const debounceMs = this.tenant?.dtmf?.debounceMs || 1200;
    this.dtmfTimer = setTimeout(() => this.flushDtmfBuffer(), debounceMs);
  }

  flushDtmfBuffer() {
    if (this.dtmfTimer) {
      clearTimeout(this.dtmfTimer);
      this.dtmfTimer = null;
    }
    if (!this.dtmfBuffer || this.isTerminated) return;
    const digits = this.dtmfBuffer;
    this.dtmfBuffer = '';
    this.recordTranscriptTurn('Cliente', `[DTMF: ${digits}]`);
    if (typeof this.onDtmfDigits === 'function') {
      this.onDtmfDigits(digits);
    }
  }

  async transfer(target, { mode = 'blind', dialplan = 'XML', context = 'default' } = {}) {
    if (mode === 'refer' && this.dialog && typeof this.dialog.request === 'function') {
      const referTo = target.startsWith('sip:') || target.startsWith('<sip:') ? target : `<sip:${target}>`;
      await this.dialog.request({ method: 'REFER', headers: { 'Refer-To': referTo } });
      return { mode: 'refer', target: referTo };
    }
    if (!this.endpoint || !this.channelUuid) {
      throw new Error('Canal FreeSWITCH indisponível para transferência');
    }
    const cleanTarget = String(target).replace(/[^a-zA-Z0-9_+*#@.-]/g, '');
    await this.endpoint.api(`uuid_transfer ${this.channelUuid} ${cleanTarget} ${dialplan} ${context}`);
    return { mode: 'blind', target: cleanTarget, dialplan, context };
  }

  async sendDtmf(digits, direction = 'outbound') {
    const cleanDigits = String(digits).replace(/[^0-9A-D*#wW]/g, '');
    if (!cleanDigits) throw new Error('Nenhum dígito DTMF válido informado');
    if (direction === 'inbound') {
      for (const ch of cleanDigits) this.handleDtmf({ dtmf: ch });
      this.flushDtmfBuffer();
      return { direction: 'inbound', digits: cleanDigits };
    }
    if (!this.endpoint || !this.channelUuid) throw new Error('Canal FreeSWITCH indisponível para envio de DTMF');
    await this.endpoint.api(`uuid_send_dtmf ${this.channelUuid} ${cleanDigits}`);
    return { direction: 'outbound', digits: cleanDigits };
  }

  async playAudioFile(file) {
    if (!this.endpoint) throw new Error('Endpoint FreeSWITCH indisponível');
    await this.endpoint.play(file);
    return { file };
  }

  async setMute(muted) {
    this.isMuted = Boolean(muted);
    if (this.endpoint && this.channelUuid) {
      if (this.isMuted) await this.safeApi(`uuid_audio ${this.channelUuid} start read mute`);
      else await this.safeApi(`uuid_audio ${this.channelUuid} stop read`);
    }
    return { isMuted: this.isMuted };
  }

  mute(muted = true) {
    return this.setMute(muted);
  }

  async setHold(held) {
    this.isOnHold = Boolean(held);
    if (this.isOnHold && typeof this.interruptAgent === 'function') {
      void Promise.resolve(this.interruptAgent('hold')).catch(() => {});
    }
    if (this.endpoint && this.channelUuid) {
      const subCmd = this.isOnHold ? `${this.channelUuid}` : `off ${this.channelUuid}`;
      await this.safeApi(`uuid_hold ${subCmd}`);
    }
    return { isOnHold: this.isOnHold };
  }

  hold(onHold = true) {
    return this.setHold(onHold);
  }

  async controlRecording(action = 'start') {
    if (action === 'start') {
      if (!this.recorder || this.recorder.isStopped) {
        this.recorder = new CallRecorder({
          callId: this.callId,
          tenantId: this.tenant.id || 'default',
          recordingDir: this.tenant.recordingDir,
        });
        this.mediaBridge?.setRecorder?.(this.recorder);
        await this.recorder.start().catch(() => {});
      } else if (this.recorder.isPaused) {
        this.recorder.resume();
      }
      return { recordingActive: true, recordingPaused: false, fileName: this.recorder?.fileName || null };
    }
    if (action === 'pause') {
      if (this.recorder && this.recorder.isStarted && !this.recorder.isStopped) this.recorder.pause();
      return { recordingActive: false, recordingPaused: Boolean(this.recorder?.isPaused) };
    }
    if (action === 'resume') {
      if (this.recorder && this.recorder.isPaused) this.recorder.resume();
      return { recordingActive: Boolean(this.recorder && !this.recorder.isPaused), recordingPaused: false };
    }
    if (action === 'stop') {
      if (this.recorder && !this.recorder.isStopped) await this.recorder.stop().catch(() => {});
      return { recordingActive: false, recordingPaused: false };
    }
    throw new Error(`Ação de gravação inválida: ${action}`);
  }

  getCallInfo(includeTranscript = false) {
    const durationSec = this.startedAt ? Math.floor((Date.now() - this.startedAt.getTime()) / 1000) : 0;
    const latencySummary = this.getLatencySummary();
    const lmStats = this.liveMonitor ? this.liveMonitor.getStats() : null;
    const info = {
      callId: this.callId,
      channelUuid: this.channelUuid,
      tenantId: this.tenant?.id || 'default',
      caller: this.caller,
      called: this.called,
      durationSec,
      stsEngine: this.stsEngine,
      isMuted: this.isMuted,
      isOnHold: this.isOnHold,
      amdResult: this.amdResult,
      amdEnabled: Boolean(this.isAmdEnabled),
      sttEnabled: Boolean(this.isSttEnabled),
      recordingFile: this.recorder?.fileName || null,
      transcriptFile: this.recorder?.transcriptFileName || null,
      transcriptTurnsCount: this.transcriptLog.length,
      latencyStats: latencySummary,
      responseLatency: lmStats && lmStats.turnsCount > 0 ? lmStats : latencySummary,
      correlationId: this.correlationId || this.callId,
      failureStage: this.failureStage || 'none',
    };
    if (includeTranscript) info.transcript = this.transcriptLog;
    return info;
  }

  _clearAllTimers() {
    for (const key of ['warningDurationTimer', 'maxDurationTimer', 'greetingSafetyTimer', 'dtmfTimer']) {
      if (this[key]) {
        clearTimeout(this[key]);
        this[key] = null;
      }
    }
  }

  terminateCall(reason = 'normal_hangup') {
    if (this.isTerminated) {
      if (this.cleanupHandler) {
        const cb = this.cleanupHandler;
        this.cleanupHandler = null;
        try { cb(reason); } catch {}
      }
      return;
    }
    this.isTerminated = true;
    this.isActive = false;
    this._clearAllTimers();

    if (this.failureStage === 'none') {
      if (reason === 'max_duration_reached' || reason === 'safety_limit_3_minutes') {
        this.failureStage = 'duration_cap';
      } else if (String(reason).includes('inworld') || String(reason).includes('cartesia')) {
        this.failureStage = 'ai_provider';
      }
    }

    const durationSec = this.startedAt ? Math.max(0, Math.round((Date.now() - this.startedAt.getTime()) / 1000)) : 0;
    this.emit('ended', { callId: this.callId, reason, durationSec, stsEngine: this.stsEngine });

    if (this.dialog) {
      try { Promise.resolve(this.dialog.destroy()).catch(() => {}); } catch {}
      this.dialog = null;
    }
    if (this.endpoint) {
      try { this.endpoint.destroy(); } catch {}
      this.endpoint = null;
    }
    this.stop(reason).catch(() => {});

    if (this.cleanupHandler) {
      const cb = this.cleanupHandler;
      this.cleanupHandler = null;
      try { cb(reason); } catch {}
    }
  }

  async _stopCommon() {
    this.isTerminated = true;
    this.isActive = false;
    this._clearAllTimers();
    this._clearPlaybackBuffer();

    if (this.liveMonitor && typeof this.liveMonitor.stop === 'function') {
      try { this.liveMonitor.stop(); } catch {}
      this.liveMonitor = null;
    }
    if (this.endpoint && typeof this.endpoint.removeListener === 'function') {
      try { this.endpoint.removeListener('dtmf', this.handleDtmf); } catch {}
    }
    if (this.mediaBridge) {
      try {
        if (typeof this.mediaBridge.stop === 'function') await this.mediaBridge.stop();
        else if (typeof this.mediaBridge.close === 'function') this.mediaBridge.close();
      } catch {}
    }
    if (this.recorder) {
      try { await this.recorder.stop(); } catch {}
      this.recorder = null;
    }
    if (this.whisperSession) {
      try { this.whisperSession.stop(); } catch {}
      this.whisperSession = null;
    }
  }
}

module.exports = {
  StsBridgeBase,
  DEFAULT_VOICE_TOOLS,
  computePcm16Rms,
  deepFreezeClone,
  formatDelayLabel,
};
