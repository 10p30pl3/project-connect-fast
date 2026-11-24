'use strict';

/**
 * Adapters de Reconhecimento de Fala (STT) para o Pipeline Modular de Voz.
 * Suporta:
 * - whisper_local     : services/whisper (Faster-Whisper local, custo $0)
 * - whisper_live      : servidor WebSocket/HTTP compatível com WhisperLiveKit
 * - deepgram          : Deepgram Nova-2/3 HTTP/streaming (pt-BR telefonia)
 * - openai_compatible : POST {baseUrl}/audio/transcriptions (Speaches / OpenAI / Groq)
 */

function pcm16ToWavBuffer(pcmBuffer, sampleRate = 16000) {
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const dataSize = pcmBuffer.length;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataSize, 40);
  return Buffer.concat([header, pcmBuffer]);
}

function buildMultipartForm(wavBuffer, fields = {}) {
  const boundary = `----VollPipelineBoundary${Date.now().toString(16)}`;
  const parts = [];
  for (const [key, val] of Object.entries(fields)) {
    if (val === undefined || val === null || val === '') continue;
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${String(val)}\r\n`,
        'utf8',
      ),
    );
  }
  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="utterance.wav"\r\nContent-Type: audio/wav\r\n\r\n`,
      'utf8',
    ),
  );
  parts.push(wavBuffer);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat(parts),
  };
}

class WhisperLocalSttAdapter {
  constructor(cfg = {}) {
    this.provider = 'whisper_local';
    this.baseUrl = String(cfg.baseUrl || process.env.WHISPER_URL || 'http://127.0.0.1:8080').replace(/\/+$/, '');
    this.model = cfg.model || 'small';
    this.language = cfg.language || 'pt-BR';
  }

  async transcribe(pcm16Buffer, opts = {}) {
    const sampleRate = opts.sampleRate || 16000;
    const wav = pcm16ToWavBuffer(pcm16Buffer, sampleRate);
    const { contentType, body } = buildMultipartForm(wav, {
      model: this.model,
      language: this.language.split('-')[0],
    });

    let url = `${this.baseUrl}/v1/transcribe`;
    let res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': contentType },
      body,
      signal: opts.signal,
    });
    if (res.status === 404) {
      url = `${this.baseUrl}/v1/audio/transcriptions`;
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': contentType },
        body,
        signal: opts.signal,
      });
    }
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Whisper local HTTP ${res.status}: ${txt.slice(0, 180)}`);
    }
    const data = await res.json().catch(() => ({}));
    return {
      text: String(data.text || data.transcript || '').trim(),
      durationSec: pcm16Buffer.length / (sampleRate * 2),
      provider: this.provider,
    };
  }

  async checkHealth() {
    const started = Date.now();
    const res = await fetch(`${this.baseUrl}/healthz`, { signal: AbortSignal.timeout(4000) });
    return {
      ok: res.ok,
      provider: this.provider,
      latencyMs: Date.now() - started,
      details: res.ok ? `Whisper local online (${this.model})` : `HTTP ${res.status}`,
    };
  }
}

class WhisperLiveSttAdapter extends WhisperLocalSttAdapter {
  constructor(cfg = {}) {
    super(cfg);
    this.provider = 'whisper_live';
    this.baseUrl = String(cfg.baseUrl || process.env.WHISPER_LIVE_URL || process.env.WHISPER_URL || 'http://127.0.0.1:8080').replace(/\/+$/, '');
  }
}

class DeepgramSttAdapter {
  constructor(cfg = {}) {
    this.provider = 'deepgram';
    this.baseUrl = String(cfg.baseUrl || 'https://api.deepgram.com/v1').replace(/\/+$/, '');
    this.model = cfg.model || 'nova-2';
    this.language = cfg.language || 'pt-BR';
    this.apiKey = cfg.apiKey || process.env.DEEPGRAM_API_KEY || '';
  }

  async transcribe(pcm16Buffer, opts = {}) {
    if (!this.apiKey) throw new Error('DEEPGRAM_API_KEY não configurada para STT Deepgram.');
    const sampleRate = opts.sampleRate || 16000;
    const qs = new URLSearchParams({
      model: this.model,
      language: this.language,
      encoding: 'linear16',
      sample_rate: String(sampleRate),
      channels: '1',
      smart_format: 'true',
      punctuate: 'true',
    });
    const res = await fetch(`${this.baseUrl}/listen?${qs.toString()}`, {
      method: 'POST',
      headers: {
        Authorization: `Token ${this.apiKey}`,
        'Content-Type': 'audio/raw',
      },
      body: pcm16Buffer,
      signal: opts.signal,
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Deepgram HTTP ${res.status}: ${txt.slice(0, 180)}`);
    }
    const data = await res.json();
    const transcript = data?.results?.channels?.[0]?.alternatives?.[0]?.transcript || '';
    return {
      text: String(transcript).trim(),
      durationSec: pcm16Buffer.length / (sampleRate * 2),
      provider: this.provider,
    };
  }

  async checkHealth() {
    const started = Date.now();
    if (!this.apiKey) {
      return { ok: false, provider: this.provider, latencyMs: 0, details: 'API Key Deepgram ausente' };
    }
    const res = await fetch('https://api.deepgram.com/v1/projects', {
      headers: { Authorization: `Token ${this.apiKey}` },
      signal: AbortSignal.timeout(5000),
    });
    return {
      ok: res.ok,
      provider: this.provider,
      latencyMs: Date.now() - started,
      details: res.ok ? `Deepgram acessível (${this.model})` : `HTTP ${res.status}`,
    };
  }
}

class OpenAiCompatibleSttAdapter {
  constructor(cfg = {}) {
    this.provider = 'openai_compatible';
    this.baseUrl = String(cfg.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
    this.model = cfg.model || 'whisper-1';
    this.language = cfg.language || 'pt-BR';
    this.apiKey = cfg.apiKey || process.env.OPENAI_API_KEY || '';
  }

  async transcribe(pcm16Buffer, opts = {}) {
    const sampleRate = opts.sampleRate || 16000;
    const wav = pcm16ToWavBuffer(pcm16Buffer, sampleRate);
    const { contentType, body } = buildMultipartForm(wav, {
      model: this.model,
      language: this.language.split('-')[0],
    });
    const headers = { 'Content-Type': contentType };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    const res = await fetch(`${this.baseUrl}/audio/transcriptions`, {
      method: 'POST',
      headers,
      body,
      signal: opts.signal,
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`STT OpenAI-compat HTTP ${res.status}: ${txt.slice(0, 180)}`);
    }
    const data = await res.json();
    return {
      text: String(data.text || '').trim(),
      durationSec: pcm16Buffer.length / (sampleRate * 2),
      provider: this.provider,
    };
  }

  async checkHealth() {
    const started = Date.now();
    const headers = this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {};
    const res = await fetch(`${this.baseUrl}/models`, { headers, signal: AbortSignal.timeout(5000) });
    return {
      ok: res.ok,
      provider: this.provider,
      latencyMs: Date.now() - started,
      details: res.ok ? `STT OpenAI-compatible online (${this.model})` : `HTTP ${res.status}`,
    };
  }
}

function createSttAdapter(cfg = {}) {
  const provider = String(cfg.provider || 'whisper_local').toLowerCase();
  if (provider === 'deepgram') return new DeepgramSttAdapter(cfg);
  if (provider === 'whisper_live') return new WhisperLiveSttAdapter(cfg);
  if (provider === 'openai_compatible') return new OpenAiCompatibleSttAdapter(cfg);
  return new WhisperLocalSttAdapter(cfg);
}

module.exports = {
  createSttAdapter,
  WhisperLocalSttAdapter,
  WhisperLiveSttAdapter,
  DeepgramSttAdapter,
  OpenAiCompatibleSttAdapter,
  pcm16ToWavBuffer,
};
