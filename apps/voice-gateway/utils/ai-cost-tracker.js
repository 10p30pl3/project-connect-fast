const path = require('path');
const fs = require('fs');
const { readJsonList, writeJsonList } = require('./json-store');

// Tabela de Preços por 1 Milhão de Tokens (USD)
const PRICING_PER_1M = {
  // Geração Live (Novo GPT-Live Full-Duplex)
  'gpt-live-1': {
    audioInput: 32.00,
    audioInputCached: 0.40,
    audioOutput: 64.00,
    textInput: 4.00,
    textInputCached: 0.40,
    textOutput: 24.00
  },
  'gpt-live-1-mini': {
    audioInput: 10.00,
    audioInputCached: 0.30,
    audioOutput: 20.00,
    textInput: 0.60,
    textInputCached: 0.06,
    textOutput: 2.40
  },
  // Geração 2.1
  'gpt-realtime-2.1-mini': {
    audioInput: 10.00,
    audioInputCached: 0.30,
    audioOutput: 20.00,
    textInput: 0.60,
    textInputCached: 0.06,
    textOutput: 2.40
  },
  'gpt-realtime-2.1': {
    audioInput: 40.00,
    audioInputCached: 2.50,
    audioOutput: 80.00,
    textInput: 5.00,
    textInputCached: 1.25,
    textOutput: 20.00
  },
  // Geração 1.x
  'gpt-realtime-mini': {
    audioInput: 10.00,
    audioInputCached: 0.30,
    audioOutput: 20.00,
    textInput: 0.60,
    textInputCached: 0.06,
    textOutput: 2.40
  },
  'gpt-realtime': {
    audioInput: 40.00,
    audioInputCached: 2.50,
    audioOutput: 80.00,
    textInput: 5.00,
    textInputCached: 1.25,
    textOutput: 20.00
  }
};

class AiCostTracker {
  constructor(file = null) {
    this.file = file || path.join(__dirname, '..', 'config', 'ai-costs.json');
    this.logs = readJsonList(this.file);
  }

  calculateTurnCost(model, usage, provider = 'openai') {
    if (!usage) return { costUsd: 0, details: {} };

    if (provider === 'elevenlabs' || (model && String(model).startsWith('eleven_'))) {
      const durationSec = usage.durationSec || usage.audioDurationSec || (usage.totalTokens ? usage.totalTokens / 50 : 0);
      const minutes = durationSec / 60;
      const ratePerMinute = 0.08; // Preço padrão ElevenLabs Conversational AI (~$0.08/min)
      const costUsd = Number((minutes * ratePerMinute).toFixed(5));

      return {
        costUsd,
        details: {
          model: model || 'eleven_turbo_v2_5',
          durationSec: Math.round(durationSec),
          totalTokens: usage.total_tokens || Math.round(durationSec * 50),
          audioInputTokens: usage.input_tokens || Math.round(durationSec * 25),
          audioOutputTokens: usage.output_tokens || Math.round(durationSec * 25),
          textInputTokens: 0,
          textOutputTokens: 0,
          costAudioIn: costUsd * 0.5,
          costAudioOut: costUsd * 0.5,
          costTextIn: 0,
          costTextOut: 0
        }
      };
    }

    if (provider === 'inworld' || (model && String(model).startsWith('inworld-'))) {
      const durationSec = Number(usage.durationSec || usage.audioDurationSec || 0);
      const inTokens = Number(usage.input_tokens ?? usage.promptTokens ?? Math.round(durationSec * 20));
      const outTokens = Number(usage.output_tokens ?? usage.completionTokens ?? Math.round(durationSec * 20));
      const chars = Number(usage.ttsCharacters || usage.characters || 0);
      const tokenCost = (inTokens * 0.15 + outTokens * 0.60) / 1_000_000;
      const ttsCost = chars > 0 ? chars * 0.00001 : (durationSec / 60) * 0.03;
      const costUsd = Number((tokenCost + ttsCost).toFixed(5));

      return {
        costUsd,
        details: {
          model: model || 'inworld-tts-2',
          durationSec: Math.round(durationSec),
          totalTokens: usage.total_tokens || inTokens + outTokens,
          audioInputTokens: inTokens,
          audioOutputTokens: outTokens,
          textInputTokens: 0,
          textOutputTokens: 0,
          costAudioIn: Number(tokenCost.toFixed(5)),
          costAudioOut: Number(ttsCost.toFixed(5)),
          costTextIn: 0,
          costTextOut: 0
        }
      };
    }

    if (provider === 'cartesia' || (model && (String(model).includes('sonic') || String(model).includes('ink')))) {
      const durationSec = Number(usage.durationSec || usage.audioDurationSec || 0);
      const sttMinutes = durationSec / 60;
      const isManaged = String(usage.mode || '').toLowerCase() === 'agent';
      const promptTokens = Number(usage.input_tokens ?? usage.promptTokens ?? 0);
      const completionTokens = Number(usage.output_tokens ?? usage.completionTokens ?? 0);
      const chars = Number(usage.ttsCharacters ?? usage.characters ?? 0);

      const sttRatePerMin = String(model || '').includes('ink-whisper') ? 0.0023 : 0.0068;
      let sttCost = sttMinutes * sttRatePerMin;
      let llmCost = ((promptTokens * 0.15) + (completionTokens * 0.60)) / 1_000_000;
      let ttsCost = chars > 0 ? chars * 0.000038 : sttMinutes * 0.025;
      if (isManaged) {
        sttCost = 0;
        llmCost = 0;
        ttsCost = sttMinutes * 0.05;
      }
      const costUsd = Number((sttCost + llmCost + ttsCost).toFixed(5));

      return {
        costUsd,
        details: {
          model: model || (isManaged ? 'cartesia-line-agent' : 'ink-2+sonic-3.6'),
          durationSec: Math.round(durationSec),
          totalTokens: usage.total_tokens || promptTokens + completionTokens || Math.round(durationSec * 30),
          audioInputTokens: promptTokens,
          audioOutputTokens: completionTokens,
          textInputTokens: 0,
          textOutputTokens: 0,
          costAudioIn: Number(sttCost.toFixed(5)),
          costAudioOut: Number(ttsCost.toFixed(5)),
          costTextIn: 0,
          costTextOut: Number(llmCost.toFixed(5))
        }
      };
    }

    if (provider === 'gemini' || (model && String(model).startsWith('gemini-'))) {
      const durationSec = Number(usage.durationSec || usage.audioDurationSec || 0);
      const inTokens = Number(usage.input_tokens ?? usage.promptTokens ?? Math.round(durationSec * 25));
      const outTokens = Number(usage.output_tokens ?? usage.completionTokens ?? Math.round(durationSec * 25));
      const costIn = (inTokens * 3.00) / 1_000_000;
      const costOut = (outTokens * 12.00) / 1_000_000;
      const costUsd = Number((costIn + costOut).toFixed(5));

      return {
        costUsd,
        details: {
          model: model || 'gemini-3.1-flash-live-preview',
          durationSec: Math.round(durationSec),
          totalTokens: usage.total_tokens || inTokens + outTokens,
          audioInputTokens: inTokens,
          audioOutputTokens: outTokens,
          textInputTokens: 0,
          textOutputTokens: 0,
          costAudioIn: Number(costIn.toFixed(5)),
          costAudioOut: Number(costOut.toFixed(5)),
          costTextIn: 0,
          costTextOut: 0
        }
      };
    }

    const pricing = PRICING_PER_1M[model] || PRICING_PER_1M['gpt-realtime-2.1-mini'];

    const inDetails = usage.input_token_details || {};
    const outDetails = usage.output_token_details || {};
    const cachedDetails = inDetails.cached_tokens_details || {};

    const cachedAudio = cachedDetails.audio_tokens || 0;
    const cachedText = cachedDetails.text_tokens || 0;
    const totalAudioIn = inDetails.audio_tokens || 0;
    const totalTextIn = inDetails.text_tokens || (usage.input_tokens || 0) - totalAudioIn;

    const nonCachedAudioIn = Math.max(0, totalAudioIn - cachedAudio);
    const nonCachedTextIn = Math.max(0, totalTextIn - cachedText);

    const audioOut = outDetails.audio_tokens || 0;
    const textOut = outDetails.text_tokens || (usage.output_tokens || 0) - audioOut;

    const costAudioIn = (nonCachedAudioIn * pricing.audioInput + cachedAudio * pricing.audioInputCached) / 1e6;
    const costTextIn = (nonCachedTextIn * pricing.textInput + cachedText * pricing.textInputCached) / 1e6;
    const costAudioOut = (audioOut * pricing.audioOutput) / 1e6;
    const costTextOut = (textOut * pricing.textOutput) / 1e6;

    const totalCost = costAudioIn + costTextIn + costAudioOut + costTextOut;

    return {
      costUsd: totalCost,
      details: {
        model,
        inputTokens: usage.input_tokens || 0,
        outputTokens: usage.output_tokens || 0,
        totalTokens: usage.total_tokens || 0,
        audioInputTokens: totalAudioIn,
        audioOutputTokens: audioOut,
        textInputTokens: totalTextIn,
        textOutputTokens: textOut,
        costAudioIn,
        costTextIn,
        costAudioOut,
        costTextOut
      }
    };
  }

  recordUsage({ callId, tenantId, provider = 'openai', model, usage }) {
    if (!usage) return null;
    const { costUsd, details } = this.calculateTurnCost(model, usage, provider);

    const record = {
      id: `ai-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`,
      timestamp: new Date().toISOString(),
      callId,
      tenantId: tenantId || 'default',
      provider,
      model: model || 'gpt-realtime-2.1-mini',
      costUsd,
      ...details
    };

    this.logs.push(record);
    // Limita retenção em memória/disco para as últimas 5.000 requisições
    if (this.logs.length > 5000) {
      this.logs = this.logs.slice(-5000);
    }
    if (this.file) {
      writeJsonList(this.file, this.logs);
    }
    return record;
  }

  getCostSummary() {
    const now = new Date();
    const currentYear = now.getUTCFullYear();
    const currentMonth = now.getUTCMonth(); // 0-index

    let totalMonthUsd = 0;
    let totalAllTimeUsd = 0;
    let monthTokens = 0;
    let monthCallsSet = new Set();
    let allCallsSet = new Set();

    const providerCosts = {};

    for (const log of this.logs) {
      const dt = new Date(log.timestamp);
      const isThisMonth = dt.getUTCFullYear() === currentYear && dt.getUTCMonth() === currentMonth;

      totalAllTimeUsd += log.costUsd || 0;
      allCallsSet.add(log.callId);

      const prov = log.provider || 'openai';
      if (!providerCosts[prov]) {
        providerCosts[prov] = {
          provider: prov,
          monthUsd: 0,
          allTimeUsd: 0,
          monthTokens: 0,
          callsCount: 0,
          monthCallsSet: new Set()
        };
      }
      providerCosts[prov].allTimeUsd += log.costUsd || 0;

      if (isThisMonth) {
        totalMonthUsd += log.costUsd || 0;
        monthTokens += log.totalTokens || 0;
        monthCallsSet.add(log.callId);

        providerCosts[prov].monthUsd += log.costUsd || 0;
        providerCosts[prov].monthTokens += log.totalTokens || 0;
        providerCosts[prov].monthCallsSet.add(log.callId);
      }
    }

    const providersArray = Object.values(providerCosts).map(p => ({
      provider: p.provider,
      monthUsd: Number(p.monthUsd.toFixed(4)),
      allTimeUsd: Number(p.allTimeUsd.toFixed(4)),
      monthTokens: p.monthTokens,
      monthCallsCount: p.monthCallsSet.size
    }));

    // Garante que OpenAI, ElevenLabs, Inworld e Cartesia estejam sempre presentes no catálogo de provedores
    for (const pid of ['openai', 'elevenlabs', 'inworld', 'cartesia']) {
      if (!providersArray.find(p => p.provider === pid)) {
        providersArray.push({
          provider: pid,
          monthUsd: 0.0000,
          allTimeUsd: 0.0000,
          monthTokens: 0,
          monthCallsCount: 0
        });
      }
    }

    return {
      monthUsd: Number(totalMonthUsd.toFixed(4)),
      monthUsdBrl: Number((totalMonthUsd * 5.80).toFixed(2)), // Cotação comercial de referência
      totalAllTimeUsd: Number(totalAllTimeUsd.toFixed(4)),
      monthTokens,
      monthCallsCount: monthCallsSet.size,
      providers: providersArray
    };
  }

  getStatements({ provider = null, tenantId = null, limit = 100 } = {}) {
    let filtered = [...this.logs];
    if (provider) {
      filtered = filtered.filter(l => (l.provider || 'openai').toLowerCase() === provider.toLowerCase());
    }
    if (tenantId) {
      filtered = filtered.filter(l => l.tenantId === tenantId);
    }

    filtered.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
    return filtered.slice(0, limit);
  }

  getCostByCallId(callId) {
    if (!callId) return { costUsd: 0, totalTokens: 0, turnsCount: 0 };
    const matching = (this.logs || []).filter(l => l.callId === callId);
    if (!matching.length) return { costUsd: 0, totalTokens: 0, turnsCount: 0 };
    const costUsd = matching.reduce((acc, t) => acc + (t.costUsd || 0), 0);
    const totalTokens = matching.reduce((acc, t) => acc + (t.totalTokens || 0), 0);
    return {
      costUsd: Number(costUsd.toFixed(5)),
      totalTokens,
      turnsCount: matching.length
    };
  }

  /**
   * Contabiliza custo separado por camada (STT / LLM / TTS) no Pipeline Modular.
   * Provedores locais/open source (whisper_local, whisper_live, kokoro, piper, ollama, vllm)
   * registram custo direto de API externa igual a US$ 0.00.
   */
  recordModularPipelineTurn({
    callId,
    tenantId = 'default',
    sttProvider = 'whisper_local',
    sttDurationSec = 0,
    llmProvider = 'openai',
    llmModel = 'gpt-4o-mini',
    promptTokens = 0,
    completionTokens = 0,
    ttsProvider = 'kokoro',
    ttsCharacters = 0
  }) {
    const LOCAL_ZERO_COST = new Set(['whisper_local', 'whisper_live', 'kokoro', 'edge', 'piper', 'ollama', 'vllm']);

    let sttCost = 0;
    if (!LOCAL_ZERO_COST.has(String(sttProvider).toLowerCase())) {
      // Deepgram Nova-2 (~$0.0043/min) ou OpenAI Whisper (~$0.006/min)
      const perMin = String(sttProvider).toLowerCase() === 'deepgram' ? 0.0043 : 0.006;
      sttCost = (Number(sttDurationSec || 0) / 60) * perMin;
    }

    let llmCost = 0;
    if (!LOCAL_ZERO_COST.has(String(llmProvider).toLowerCase())) {
      // Padrão gpt-4o-mini ($0.15/1M in, $0.60/1M out)
      const isMini = /mini|flash|haiku/i.test(String(llmModel || ''));
      const inRate = isMini ? 0.15 : 2.50;
      const outRate = isMini ? 0.60 : 10.00;
      llmCost = ((Number(promptTokens || 0) * inRate) + (Number(completionTokens || 0) * outRate)) / 1_000_000;
    }

    let ttsCost = 0;
    if (!LOCAL_ZERO_COST.has(String(ttsProvider).toLowerCase())) {
      // ElevenLabs Flash (~$0.00015/char) ou OpenAI TTS (~$0.000015/char)
      const perChar = String(ttsProvider).toLowerCase() === 'elevenlabs' ? 0.00015 : 0.000015;
      ttsCost = Number(ttsCharacters || 0) * perChar;
    }

    const total = Number((sttCost + llmCost + ttsCost).toFixed(6));
    const entry = {
      timestamp: new Date().toISOString(),
      callId: callId || `pipe_${Date.now()}`,
      tenantId,
      provider: `pipeline:${sttProvider}+${llmProvider}+${ttsProvider}`,
      model: llmModel,
      totalTokens: Number(promptTokens || 0) + Number(completionTokens || 0),
      promptTokens: Number(promptTokens || 0),
      completionTokens: Number(completionTokens || 0),
      costUsd: total,
      breakdown: {
        stt: Number(sttCost.toFixed(6)),
        llm: Number(llmCost.toFixed(6)),
        tts: Number(ttsCost.toFixed(6))
      }
    };
    this.logs.push(entry);
    if (this.logs.length > 5000) this.logs.shift();
    try {
      if (this.logPath) writeJsonList(this.logPath, this.logs);
    } catch {}

    return {
      stt: entry.breakdown.stt,
      llm: entry.breakdown.llm,
      tts: entry.breakdown.tts,
      total
    };
  }
}

module.exports = new AiCostTracker();
module.exports.AiCostTracker = AiCostTracker;
