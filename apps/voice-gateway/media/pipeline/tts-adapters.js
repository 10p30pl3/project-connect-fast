'use strict';

/**
 * Adapters de Síntese de Voz (TTS) para o Pipeline Modular de Voz.
 * Suporta:
 * - kokoro            : services/tts Kokoro-82M (PT-BR pf_dora / pm_alex, Apache 2.0, custo $0)
 * - edge              : services/tts Edge TTS Neural PT-BR (Francisca / Thalita / Antonio, grátis)
 * - piper             : services/tts Piper (PT-BR ONNX ultra-rápido em CPU, custo $0)
 * - elevenlabs        : ElevenLabs Flash v2.5 (ulaw_8000 / pcm_16000)
 * - openai_compatible : POST {baseUrl}/v1/audio/speech
 */

class OpenAiCompatibleTtsAdapter {
  constructor(cfg = {}) {
    this.provider = String(cfg.provider || 'kokoro').toLowerCase();
    const defaultUrl =
      this.provider === 'piper'
        ? (process.env.TTS_PIPER_URL || process.env.TTS_KOKORO_URL || 'http://127.0.0.1:8880')
        : this.provider === 'edge'
          ? (process.env.TTS_EDGE_URL || process.env.TTS_KOKORO_URL || 'http://127.0.0.1:8880')
          : (process.env.TTS_KOKORO_URL || 'http://127.0.0.1:8880');
    const defaultVoice =
      this.provider === 'piper'
        ? 'pt_BR-faber-medium'
        : this.provider === 'edge'
          ? 'pt-BR-FranciscaNeural'
          : 'pf_dora';
    this.baseUrl = String(cfg.baseUrl || defaultUrl).replace(/\/+$/, '');
    this.voiceId = String(cfg.voiceId || defaultVoice).trim();
    this.speed = Number.isFinite(Number(cfg.speed)) ? Number(cfg.speed) : 1.0;
    this.apiKey = cfg.apiKey || '';
  }

  /**
   * Sintetiza uma frase e retorna buffer PCM16 (ou WAV) + sampleRate.
   */
  async synthesize(text, opts = {}) {
    const format = opts.format || 'pcm';
    const headers = { 'Content-Type': 'application/json' };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    const endpoint = this.baseUrl.endsWith('/v1')
      ? `${this.baseUrl}/audio/speech`
      : `${this.baseUrl}/v1/audio/speech`;

    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: this.provider === 'openai_compatible' ? 'tts-1' : this.provider,
        voice: this.voiceId,
        input: text,
        response_format: format,
        speed: this.speed,
        sample_rate: opts.sampleRate || 24000,
      }),
      signal: opts.signal,
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`TTS (${this.provider}) HTTP ${res.status}: ${txt.slice(0, 180)}`);
    }
    const audioBuffer = Buffer.from(await res.arrayBuffer());
    const sampleRate = Number(res.headers.get('x-sample-rate')) || opts.sampleRate || 24000;
    return {
      audio: audioBuffer,
      sampleRate,
      format,
      characters: text.length,
      provider: this.provider,
    };
  }

  async checkHealth() {
    const started = Date.now();
    const healthUrl = this.baseUrl.endsWith('/v1')
      ? `${this.baseUrl.slice(0, -3)}/healthz`
      : `${this.baseUrl}/healthz`;
    const res = await fetch(healthUrl, { signal: AbortSignal.timeout(4000) });
    return {
      ok: res.ok,
      provider: this.provider,
      latencyMs: Date.now() - started,
      details: res.ok ? `${this.provider} online (${this.voiceId})` : `HTTP ${res.status}`,
    };
  }
}

class ElevenLabsTtsAdapter {
  constructor(cfg = {}, tenant = {}) {
    this.provider = 'elevenlabs';
    this.voiceId = String(cfg.voiceId || tenant.elevenlabsVoiceId || '21m00Tcm4TlvDq8ikWAM').trim();
    this.modelId = cfg.model || 'eleven_flash_v2_5';
    this.speed = Number.isFinite(Number(cfg.speed)) ? Number(cfg.speed) : 1.0;
    this.apiKey = cfg.apiKey || tenant.elevenlabsApiKey || process.env.ELEVENLABS_API_KEY || '';
  }

  async synthesize(text, opts = {}) {
    if (!this.apiKey) throw new Error('ELEVENLABS_API_KEY não configurada para TTS ElevenLabs.');
    const format = opts.format === 'wav' ? 'mp3_44100_128' : 'pcm_16000';
    const res = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(this.voiceId)}?output_format=${format}`,
      {
        method: 'POST',
        headers: {
          'xi-api-key': this.apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          text,
          model_id: this.modelId,
          voice_settings: { stability: 0.5, similarity_boost: 0.75, speed: this.speed },
        }),
        signal: opts.signal,
      },
    );
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`ElevenLabs TTS HTTP ${res.status}: ${txt.slice(0, 180)}`);
    }
    const audioBuffer = Buffer.from(await res.arrayBuffer());
    return {
      audio: audioBuffer,
      sampleRate: format === 'pcm_16000' ? 16000 : 44100,
      format: format === 'pcm_16000' ? 'pcm' : 'mp3',
      characters: text.length,
      provider: this.provider,
    };
  }

  async checkHealth() {
    const started = Date.now();
    if (!this.apiKey) {
      return { ok: false, provider: this.provider, latencyMs: 0, details: 'API Key ElevenLabs ausente' };
    }
    const res = await fetch('https://api.elevenlabs.io/v1/user', {
      headers: { 'xi-api-key': this.apiKey },
      signal: AbortSignal.timeout(5000),
    });
    return {
      ok: res.ok,
      provider: this.provider,
      latencyMs: Date.now() - started,
      details: res.ok ? `ElevenLabs acessível (${this.modelId})` : `HTTP ${res.status}`,
    };
  }
}

function createTtsAdapter(cfg = {}, tenant = {}) {
  const provider = String(cfg.provider || 'kokoro').toLowerCase();
  if (provider === 'elevenlabs') return new ElevenLabsTtsAdapter(cfg, tenant);
  return new OpenAiCompatibleTtsAdapter({ ...cfg, provider });
}

module.exports = {
  createTtsAdapter,
  OpenAiCompatibleTtsAdapter,
  ElevenLabsTtsAdapter,
};
