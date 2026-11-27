const fs = require('fs');
const path = require('path');
const { readJsonList, writeJsonList } = require('./json-store');

const DEFAULT_AI_PROVIDERS = [
  {
    id: 'openai',
    name: 'OpenAI (Speech-to-Speech Realtime)',
    icon: '⚡',
    type: 'realtime_speech',
    active: true,
    defaultModel: 'gpt-realtime-2.1-mini',
    models: [
      'gpt-realtime-2.1-mini',
      'gpt-realtime-2.1',
      'gpt-live-1',
      'gpt-live-1-mini',
      'gpt-realtime-2',
      'gpt-realtime-mini',
      'gpt-realtime'
    ],
    defaultVoice: 'marin',
    voices: [
      'marin',
      'alloy',
      'echo',
      'shimmer',
      'ash',
      'ballad',
      'coral',
      'sage',
      'verse',
      'cedar'
    ],
    apiKey: '',
    audioCodec: 'pcm24k',
    pricingDescription: 'Audio In: $10/M | Audio Out: $20/M | Text In: $0.60/M | Text Out: $2.40/M'
  },
  {
    id: 'elevenlabs',
    name: 'ElevenLabs (STS / Conversational AI)',
    icon: '🎙️',
    type: 'sts_conversational',
    active: false,
    defaultModel: 'eleven_turbo_v2_5',
    models: [
      'eleven_turbo_v2_5',
      'eleven_multilingual_v2',
      'eleven_flash_v2_5'
    ],
    defaultVoice: 'Rachel',
    voices: [
      'Rachel',
      'Aria',
      'Roger',
      'Sarah',
      'Laura',
      'Charlie',
      'George',
      'Callum',
      'Custom'
    ],
    apiKey: '',
    audioCodec: 'pcm24k',
    pricingDescription: 'Voz Duplex em Tempo Real: ~$0.08 / min'
  },
  {
    id: 'inworld',
    name: 'Inworld STS (Realtime)',
    icon: '🌐',
    type: 'realtime_speech',
    active: false,
    defaultModel: 'inworld-tts-2',
    models: [
      'inworld-tts-2',
      'inworld-tts-2-flash',
      'inworld-tts-1.5-max',
      'inworld-tts-1.5-mini'
    ],
    defaultVoice: 'Clive',
    voices: ['Clive', 'Sarah', 'Hades', 'Ashley', 'Dennis'],
    apiKey: '',
    audioCodec: 'pcm24k',
    pricingDescription: 'Inworld Realtime Router + TTS-2 (<100ms TTFB)'
  },
  {
    id: 'cartesia',
    name: 'Cartesia (Line / Sonic + Ink)',
    icon: '🎧',
    type: 'sts_conversational',
    active: false,
    defaultModel: 'sonic-3.6',
    models: [
      'sonic-3.6',
      'sonic-3',
      'sonic-2',
      'sonic-turbo'
    ],
    defaultVoice: 'db6b0ed5-d5d3-463d-ae85-518a07d3c2b4',
    voices: ['db6b0ed5-d5d3-463d-ae85-518a07d3c2b4'],
    apiKey: '',
    audioCodec: 'g711_ulaw',
    pricingDescription: 'Cartesia Line / Sonic-3.6 + Ink-2 (<90ms TTFA)'
  },
  {
    id: 'gemini',
    name: 'Google Gemini Live (Native Audio)',
    icon: '✨',
    type: 'realtime_speech',
    active: false,
    defaultModel: 'gemini-3.1-flash-live-preview',
    models: [
      'gemini-3.1-flash-live-preview',
      'gemini-2.5-flash-native-audio-preview-12-2025'
    ],
    defaultVoice: 'Aoede',
    voices: ['Aoede', 'Kore', 'Leda', 'Zephyr', 'Puck', 'Charon', 'Fenrir', 'Orus'],
    apiKey: '',
    audioCodec: 'pcm24k',
    pricingDescription: 'Gemini 3.1 Flash Live Native Audio (Audio In: ~$3/M | Audio Out: ~$12/M)'
  }
];

class AiProviderManager {
  constructor(filePath = null) {
    this.filePath = filePath || path.join(__dirname, '..', 'config', 'ai-providers.json');
    this.providers = new Map();
    this.init();
  }

  init() {
    const fileExists = fs.existsSync(this.filePath);
    let list = readJsonList(this.filePath);
    if (!fileExists) {
      list = DEFAULT_AI_PROVIDERS.map((d) => ({ ...d, models: [...d.models], voices: [...d.voices] }));
      // Preenche com variáveis de ambiente se disponíveis
      const byId = new Map(list.map((item) => [item.id, item]));
      if (process.env.OPENAI_API_KEY && byId.has('openai')) {
        byId.get('openai').apiKey = process.env.OPENAI_API_KEY;
        byId.get('openai').active = true;
      }
      if (process.env.OPENAI_REALTIME_MODEL && byId.has('openai')) {
        byId.get('openai').defaultModel = process.env.OPENAI_REALTIME_MODEL;
      }
      if (process.env.ELEVENLABS_API_KEY && byId.has('elevenlabs')) {
        byId.get('elevenlabs').apiKey = process.env.ELEVENLABS_API_KEY;
        byId.get('elevenlabs').active = true;
      }
      if (process.env.INWORLD_API_KEY && byId.has('inworld')) {
        byId.get('inworld').apiKey = process.env.INWORLD_API_KEY;
        byId.get('inworld').active = true;
      }
      if (process.env.CARTESIA_API_KEY && byId.has('cartesia')) {
        byId.get('cartesia').apiKey = process.env.CARTESIA_API_KEY;
        byId.get('cartesia').active = true;
      }
      writeJsonList(this.filePath, list);
    }

    this.providers.clear();
    let changed = false;
    for (const p of list) {
      if (p && p.id) {
        // Assegura campos essenciais
        if (p.id === 'openai' && !p.apiKey && process.env.OPENAI_API_KEY) {
          p.apiKey = process.env.OPENAI_API_KEY;
        }
        if (p.id === 'elevenlabs' && !p.apiKey && process.env.ELEVENLABS_API_KEY) {
          p.apiKey = process.env.ELEVENLABS_API_KEY;
        }
        if (p.id === 'inworld' && !p.apiKey && process.env.INWORLD_API_KEY) {
          p.apiKey = process.env.INWORLD_API_KEY;
        }
        if (p.id === 'cartesia' && !p.apiKey && process.env.CARTESIA_API_KEY) {
          p.apiKey = process.env.CARTESIA_API_KEY;
        }
        if (!p.audioCodec) {
          p.audioCodec = process.env.AUDIO_CODEC_MODE || 'pcm24k';
        }
        this.providers.set(p.id, p);
      }
    }
    // Merge idempotente de novos provedores padrão quando ai-providers.json já existir
    for (const def of DEFAULT_AI_PROVIDERS) {
      if (!this.providers.has(def.id)) {
        const cloned = { ...def, models: [...def.models], voices: [...def.voices] };
        if (def.id === 'inworld' && process.env.INWORLD_API_KEY) {
          cloned.apiKey = process.env.INWORLD_API_KEY;
          cloned.active = true;
        }
        if (def.id === 'cartesia' && process.env.CARTESIA_API_KEY) {
          cloned.apiKey = process.env.CARTESIA_API_KEY;
          cloned.active = true;
        }
        this.providers.set(def.id, cloned);
        changed = true;
      }
    }
    if (fileExists && changed) {
      try {
        this.persist();
      } catch {}
    }
  }

  persist() {
    writeJsonList(this.filePath, [...this.providers.values()]);
  }

  maskKey(key) {
    if (!key || typeof key !== 'string') return '';
    const clean = key.trim();
    if (clean.length <= 10) return '********';
    return `${clean.slice(0, 6)}...${clean.slice(-4)}`;
  }

  mask(provider) {
    if (!provider) return null;
    return {
      ...provider,
      apiKey: provider.apiKey ? this.maskKey(provider.apiKey) : '',
      hasApiKey: Boolean(provider.apiKey && provider.apiKey.trim().length > 0)
    };
  }

  list() {
    return [...this.providers.values()].map((p) => this.mask(p));
  }

  get(id) {
    return this.providers.get(id) || null;
  }

  getRaw(id) {
    return this.providers.get(id) || null;
  }

  addModel(providerId, newModel) {
    const existing = this.providers.get(providerId);
    if (!existing) {
      throw new Error(`Provedor desconhecido: ${providerId}`);
    }
    const cleanModel = String(newModel || '').trim();
    if (!cleanModel) {
      throw new Error('Nome do modelo inválido');
    }
    if (!existing.models) existing.models = [];
    if (!existing.models.includes(cleanModel)) {
      existing.models.unshift(cleanModel);
    }
    existing.defaultModel = cleanModel;
    this.persist();
    return this.mask(existing);
  }

  update(id, data = {}) {
    const existing = this.providers.get(id);
    if (!existing) {
      throw new Error(`Provedor de IA desconhecido: "${id}"`);
    }

    // Se a chave recebida for valor mascarado com reticências ou asteriscos, preserva a chave anterior
    let newApiKey = existing.apiKey;
    if (data.apiKey !== undefined && data.apiKey !== null) {
      const trimmed = String(data.apiKey).trim();
      if (trimmed && !trimmed.includes('...') && !trimmed.startsWith('***')) {
        newApiKey = trimmed;
      }
    }

    const updated = {
      ...existing,
      ...data,
      id: existing.id, // Não permite alterar o ID
      apiKey: newApiKey,
      active: data.active !== undefined ? Boolean(data.active) : existing.active
    };

    if (data.defaultModel) {
      const modelClean = String(data.defaultModel).trim();
      updated.defaultModel = modelClean;
      if (!updated.models) updated.models = [];
      if (!updated.models.includes(modelClean)) {
        updated.models.unshift(modelClean);
      }
    }
    if (Array.isArray(data.models) && data.models.length > 0) {
      updated.models = Array.from(new Set([...data.models.map(m => String(m).trim()).filter(Boolean), ...(updated.models || [])]));
    }
    if (data.defaultVoice) updated.defaultVoice = String(data.defaultVoice).trim();
    if (data.audioCodec) updated.audioCodec = String(data.audioCodec).trim();

    this.providers.set(id, updated);
    this.persist();
    return this.mask(updated);
  }

  create(data = {}) {
    const id = String(data.id || '').trim().toLowerCase();
    if (!id || !/^[a-z0-9][a-z0-9_-]{1,48}$/.test(id)) {
      throw new Error('ID do provedor inválido. Use 2 a 49 caracteres alfanuméricos, "-" ou "_".');
    }
    if (this.providers.has(id)) {
      throw new Error(`Provedor de IA "${id}" já existe.`);
    }
    const models = Array.isArray(data.models)
      ? data.models.map((m) => String(m).trim()).filter(Boolean)
      : typeof data.models === 'string'
        ? data.models.split(',').map((m) => m.trim()).filter(Boolean)
        : [];
    const defaultModel = String(data.defaultModel || models[0] || '').trim();
    if (defaultModel && !models.includes(defaultModel)) {
      models.unshift(defaultModel);
    }
    const voices = Array.isArray(data.voices)
      ? data.voices.map((v) => String(v).trim()).filter(Boolean)
      : [];
    const defaultVoice = String(data.defaultVoice || voices[0] || '').trim();
    if (defaultVoice && !voices.includes(defaultVoice)) {
      voices.unshift(defaultVoice);
    }
    const entry = {
      id,
      name: String(data.name || id).trim(),
      icon: String(data.icon || '🤖').trim(),
      type: String(data.type || 'realtime_speech').trim(),
      active: data.active !== undefined ? Boolean(data.active) : true,
      defaultModel,
      models,
      defaultVoice,
      voices,
      apiKey: typeof data.apiKey === 'string' ? data.apiKey.trim() : '',
      audioCodec: String(data.audioCodec || process.env.AUDIO_CODEC_MODE || 'g711_ulaw').trim(),
      pricingDescription: String(data.pricingDescription || '').trim(),
    };
    this.providers.set(id, entry);
    this.persist();
    return this.mask(entry);
  }

  delete(id) {
    const cleanId = String(id || '').trim();
    if (!this.providers.has(cleanId)) {
      throw new Error(`Provedor de IA desconhecido: "${cleanId}"`);
    }
    this.providers.delete(cleanId);
    this.persist();
    return { deleted: true, id: cleanId };
  }
}

const aiProviderManagerSingleton = new AiProviderManager();

module.exports = aiProviderManagerSingleton;
module.exports.AiProviderManager = AiProviderManager;
