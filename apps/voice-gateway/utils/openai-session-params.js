'use strict';

const VALID_ENGINES = new Set(['openai', 'openai_live', 'elevenlabs', 'pipeline', 'inworld', 'cartesia', 'gemini_live']);

function normalizeStsEngine(raw, fallback = 'openai') {
  const val = String(raw || '').trim().toLowerCase();
  if (val === 'gemini' || val === 'google') return 'gemini_live';
  if (VALID_ENGINES.has(val)) return val;
  return VALID_ENGINES.has(fallback) ? fallback : 'openai';
}

function clampNumber(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * Monta o payload `session.update` compatível com OpenAI Realtime / OpenAI Live API,
 * aplicando parâmetros de VAD, transcrição, voz, velocidade, temperatura e limite de tokens.
 */
function buildOpenAiSessionUpdate(tenant = {}, opts = {}) {
  const engine = normalizeStsEngine(tenant.stsEngine);
  const useG711 = Boolean(opts.useG711);
  const vadThreshold = clampNumber(opts.vadThreshold ?? tenant.vadThreshold, 0.1, 0.95, 0.45);
  const prefixPaddingMs = Math.round(clampNumber(opts.prefixPaddingMs ?? tenant.prefixPaddingMs, 0, 1000, 160));
  const silenceDurationMs = Math.round(clampNumber(opts.silenceDurationMs ?? tenant.silenceDurationMs, 100, 2000, 280));

  const vadType =
    tenant.openaiVadType === 'semantic_vad' || tenant.openaiVadType === 'server_vad'
      ? tenant.openaiVadType
      : engine === 'openai_live'
        ? 'semantic_vad'
        : 'server_vad';

  const interruptResponse = tenant.openaiInterruptResponse !== false;

  const turnDetection =
    vadType === 'semantic_vad'
      ? {
          type: 'semantic_vad',
          eagerness: ['low', 'medium', 'high', 'auto'].includes(tenant.openaiVadEagerness)
            ? tenant.openaiVadEagerness
            : 'medium',
          interrupt_response: interruptResponse
        }
      : {
          type: 'server_vad',
          threshold: vadThreshold,
          prefix_padding_ms: prefixPaddingMs,
          silence_duration_ms: silenceDurationMs,
          interrupt_response: interruptResponse
        };

  const transcriptionModel = ['whisper-1', 'gpt-4o-mini-transcribe', 'gpt-4o-transcribe'].includes(
    tenant.openaiTranscriptionModel
  )
    ? tenant.openaiTranscriptionModel
    : 'whisper-1';

  const transcriptionLang = ['pt', 'en', 'es', 'auto'].includes(tenant.openaiTranscriptionLanguage)
    ? tenant.openaiTranscriptionLanguage
    : 'pt';

  const transcription = {
    model: transcriptionModel,
    prompt: 'Voll, Voll Solutions, atendimento ao cliente, inteligência artificial, automações, planos, quanto custa, demonstração'
  };
  if (transcriptionLang !== 'auto') {
    transcription.language = transcriptionLang;
  }

  const session = {
    type: 'realtime',
    audio: {
      input: {
        transcription,
        turn_detection: turnDetection
      }
    }
  };

  if (useG711) {
    session.audio.input.format = { type: 'audio/pcmu' };
    session.audio.output = { format: { type: 'audio/pcmu' } };
  }

  if (tenant.voice) {
    session.audio.output = {
      ...(session.audio.output || {}),
      voice: tenant.voice
    };
  }

  if (tenant.openaiSpeed !== undefined && tenant.openaiSpeed !== null) {
    const speed = clampNumber(tenant.openaiSpeed, 0.25, 1.5, 1.0);
    if (speed !== 1.0) {
      session.audio.output = {
        ...(session.audio.output || {}),
        speed
      };
    }
  }

  if (tenant.openaiTemperature !== undefined && tenant.openaiTemperature !== null) {
    session.temperature = clampNumber(tenant.openaiTemperature, 0.6, 1.2, 0.8);
  }

  if (tenant.openaiMaxOutputTokens !== undefined && tenant.openaiMaxOutputTokens !== null && tenant.openaiMaxOutputTokens !== '') {
    session.max_output_tokens = Math.round(clampNumber(tenant.openaiMaxOutputTokens, 64, 4096, 1024));
  }

  if (tenant.instructions) {
    session.instructions = tenant.instructions;
  } else if (tenant.openaiPromptId) {
    session.prompt = { id: tenant.openaiPromptId };
  }

  return {
    type: 'session.update',
    session
  };
}

/**
 * Monta o payload `session.update` para a Inworld Realtime Speech-to-Speech API
 * (com Realtime Router multi-modelo, inworld-tts-2 e semantic_vad).
 */
function buildInworldSessionUpdate(tenant = {}, opts = {}) {
  const cfg = tenant?.inworldConfig && typeof tenant.inworldConfig === 'object' ? tenant.inworldConfig : {};
  const ttsModels = new Set(['inworld-tts-2', 'inworld-tts-2-flash', 'inworld-tts-1.5-max', 'inworld-tts-1.5-mini']);
  const vadType = cfg.vadType === 'server_vad' ? 'server_vad' : 'semantic_vad';
  const eagerness = ['low', 'medium', 'high', 'auto'].includes(cfg.vadEagerness) ? cfg.vadEagerness : 'medium';
  const interruptResponse = cfg.interruptResponse !== false;
  const speed = clampNumber(cfg.speed ?? 1.0, 0.5, 1.5, 1.0);
  const voice = String(cfg.voiceId || tenant.voice || 'Clive').trim() || 'Clive';
  const ttsModel = ttsModels.has(cfg.ttsModel) ? cfg.ttsModel : 'inworld-tts-2';
  const model = String(cfg.model || 'openai/gpt-4o-mini').trim() || 'openai/gpt-4o-mini';

  const turnDetection =
    vadType === 'semantic_vad'
      ? {
          type: 'semantic_vad',
          eagerness,
          create_response: true,
          interrupt_response: interruptResponse
        }
      : {
          type: 'server_vad',
          threshold: clampNumber(opts.vadThreshold ?? tenant.vadThreshold, 0.1, 0.95, 0.45),
          prefix_padding_ms: Math.round(clampNumber(opts.prefixPaddingMs ?? tenant.prefixPaddingMs, 0, 1000, 160)),
          silence_duration_ms: Math.round(clampNumber(opts.silenceDurationMs ?? tenant.silenceDurationMs, 100, 2000, 300)),
          create_response: true,
          interrupt_response: interruptResponse
        };

  const transcriptionLanguage = String(tenant.openaiTranscriptionLanguage || 'pt').trim() || 'pt';

  const session = {
    type: 'realtime',
    model,
    instructions: String(tenant.instructions || opts.defaultInstructions || 'Você é um assistente de voz cordial em português do Brasil.').trim(),
    output_modalities: ['audio', 'text'],
    audio: {
      input: {
        format: { type: 'audio/pcm', rate: 16000 },
        noise_reduction: { type: 'near_field' },
        transcription: { language: transcriptionLanguage },
        turn_detection: turnDetection
      },
      output: {
        format: { type: 'audio/pcm', rate: 24000 },
        voice,
        model: ttsModel,
        speed
      }
    }
  };

  if (opts.clearTools === true) {
    session.tools = [];
  } else if (Array.isArray(opts.tools) && opts.tools.length > 0) {
    session.tools = opts.tools;
  }

  return {
    type: 'session.update',
    session
  };
}

/**
 * Monta o payload inicial `setup` (`BidiGenerateContentSetup`) para o Google Gemini Live Native Audio
 * (`gemini-3.1-flash-live-preview` / `gemini-2.5-flash-native-audio-preview-12-2025`).
 */
function buildGeminiLiveSetup(tenant = {}, opts = {}) {
  const cfg = tenant?.geminiLiveConfig && typeof tenant.geminiLiveConfig === 'object' ? tenant.geminiLiveConfig : {};
  const allowedModels = new Set([
    'gemini-3.1-flash-live-preview',
    'gemini-2.5-flash-native-audio-preview-12-2025',
  ]);
  const rawModel = String(cfg.model || 'gemini-3.1-flash-live-preview').trim();
  const baseModel = allowedModels.has(rawModel) ? rawModel : 'gemini-3.1-flash-live-preview';
  const model = baseModel.startsWith('models/') ? baseModel : `models/${baseModel}`;
  const voiceName = String(cfg.voiceName || tenant.voice || 'Aoede').trim() || 'Aoede';
  const temperature = clampNumber(cfg.temperature ?? 0.7, 0, 2, 0.7);
  const thinkingLevel = String(cfg.thinkingLevel || 'minimal').trim().toLowerCase();
  const prefixPaddingMs = Math.round(clampNumber(cfg.prefixPaddingMs ?? tenant.prefixPaddingMs, 0, 1000, 160));
  const silenceDurationMs = Math.round(clampNumber(cfg.silenceDurationMs ?? tenant.silenceDurationMs, 100, 2000, 350));
  const instructions = String(
    tenant.instructions || opts.defaultInstructions || 'Você é um assistente de voz cordial e objetivo em português do Brasil.',
  ).trim();

  const generationConfig = {
    responseModalities: ['AUDIO'],
    temperature,
    speechConfig: {
      voiceConfig: {
        prebuiltVoiceConfig: {
          voiceName,
        },
      },
    },
  };

  if (['low', 'medium', 'high'].includes(thinkingLevel)) {
    generationConfig.thinkingConfig = { thinkingLevel };
  }

  const setup = {
    model,
    generationConfig,
    systemInstruction: {
      parts: [{ text: instructions }],
    },
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    realtimeInputConfig: {
      automaticActivityDetection: {
        prefixPaddingMs,
        silenceDurationMs,
      },
    },
  };

  const tools = [];
  if (Array.isArray(opts.tools) && opts.tools.length > 0) {
    tools.push({ functionDeclarations: opts.tools });
  }
  if (cfg.googleSearch) {
    tools.push({ googleSearch: {} });
  }
  if (tools.length > 0) {
    setup.tools = tools;
  }

  return { setup };
}

module.exports = {
  VALID_ENGINES,
  normalizeStsEngine,
  buildOpenAiSessionUpdate,
  buildInworldSessionUpdate,
  buildGeminiLiveSetup
};
