'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SentenceChunker } = require('../media/pipeline/sentence-chunker');
const {
  ModularPipelineBridge,
  isWhisperHallucination,
} = require('../media/pipeline/modular-pipeline-bridge');
const { normalizeStsEngine } = require('../utils/openai-session-params');
const { redactTenant } = require('../utils/voll-contract');
const { AiCostTracker } = require('../utils/ai-cost-tracker');
const tenantManager = require('../utils/tenant-manager');

test('SentenceChunker quebra frases PT-BR preservando abreviações e R$ decimais', () => {
  const chunker = new SentenceChunker({ sentenceMinChars: 14 });
  const out = [];
  out.push(...chunker.push('Olá Sr. João, o valor é R$ 150,00 hoje. '));
  out.push(...chunker.push('Posso agendar sua demonstração agora? '));
  out.push(...chunker.push('Obrigado'));
  out.push(...chunker.flush());

  assert.equal(out.length, 3);
  assert.equal(out[0], 'Olá Sr. João, o valor é R$ 150,00 hoje.');
  assert.equal(out[1], 'Posso agendar sua demonstração agora?');
  assert.equal(out[2], 'Obrigado');
});

test('normalizeStsEngine aceita pipeline e tenantManager provisiona agente exemplo padrão', () => {
  assert.equal(normalizeStsEngine('pipeline'), 'pipeline');
  assert.equal(normalizeStsEngine('openai'), 'openai');
  assert.equal(normalizeStsEngine('elevenlabs'), 'elevenlabs');

  const example = tenantManager.tenants.get('pipeline-whisper-kokoro-4omini');
  assert.ok(example, 'Agente exemplo pipeline-whisper-kokoro-4omini deve existir');
  assert.equal(example.stsEngine, 'pipeline');
  assert.equal(example.pipelineConfig.stt.provider, 'whisper_local');
  assert.equal(example.pipelineConfig.llm.provider, 'openai');
  assert.equal(example.pipelineConfig.llm.model, 'gpt-4o-mini');
  assert.equal(example.pipelineConfig.tts.provider, 'kokoro');
  assert.equal(example.pipelineConfig.tts.voiceId, 'pf_dora');
});

test('redactTenant mascara apiKey de stt, llm e tts em pipelineConfig', () => {
  const redacted = redactTenant({
    id: 't1',
    stsEngine: 'pipeline',
    pipelineConfig: {
      stt: { provider: 'deepgram', apiKey: 'dg_secret_12345678' },
      llm: { provider: 'openai', apiKey: 'sk-live-abcdef9999' },
      tts: { provider: 'kokoro', apiKey: '' },
    },
  });
  assert.equal(redacted.pipelineConfig.stt.apiKey, undefined);
  assert.equal(redacted.pipelineConfig.stt.hasApiKey, true);
  assert.equal(redacted.pipelineConfig.stt.apiKeyMasked, '••••5678');
  assert.equal(redacted.pipelineConfig.llm.apiKey, undefined);
  assert.equal(redacted.pipelineConfig.llm.apiKeyMasked, '••••9999');
  assert.equal(redacted.pipelineConfig.tts.hasApiKey, false);
});

test('ModularPipelineBridge executa streaming STT -> LLM -> TTS com métricas e custo zero para open source', async () => {
  const sentAudioChunks = [];
  const spokenSentences = [];
  const fakeMedia = {
    sendAudio: (buf) => sentAudioChunks.push(buf),
    clearAudioBuffer: () => {},
    close: () => {},
  };

  const sttAdapter = {
    provider: 'whisper_local',
    async transcribe() {
      return { text: 'Quero conhecer os planos da Voll.', durationSec: 2.0, provider: 'whisper_local' };
    },
  };
  const llmAdapter = {
    provider: 'openai',
    async streamChat(_messages, opts) {
      opts.onTextDelta('Claro! Temos planos Starter e Growth. ');
      opts.onTextDelta('Quer agendar uma demonstração?');
      return {
        text: 'Claro! Temos planos Starter e Growth. Quer agendar uma demonstração?',
        toolCalls: [],
        usage: { promptTokens: 120, completionTokens: 25 },
      };
    },
  };
  const ttsAdapter = {
    provider: 'kokoro',
    async synthesize(sentence) {
      spokenSentences.push(sentence);
      return { audio: Buffer.alloc(4800), sampleRate: 24000, format: 'pcm', characters: sentence.length, provider: 'kokoro' };
    },
  };

  const costTracker = new AiCostTracker();
  costTracker.logPath = null; // evita escrita em disco durante teste unitário

  const bridge = new ModularPipelineBridge(
    {
      id: 'pipeline-whisper-kokoro-4omini',
      stsEngine: 'pipeline',
      skipInitialGreeting: true,
      pipelineConfig: {
        stt: { provider: 'whisper_local', model: 'small', language: 'pt-BR' },
        llm: { provider: 'openai', model: 'gpt-4o-mini', temperature: 0.4, maxTokens: 220 },
        tts: { provider: 'kokoro', voiceId: 'pf_dora', speed: 1.0 },
        bargeInEnabled: true,
        sentenceMinChars: 12,
        vadSilenceMs: 250,
      },
    },
    {},
    { sttAdapter, llmAdapter, ttsAdapter, costTracker },
  );

  await bridge.start({ callId: 'call-unit-1', mediaBridge: fakeMedia });
  const metrics = await bridge.processUtterance(Buffer.alloc(3200), 8000);

  assert.deepEqual(spokenSentences, [
    'Claro! Temos planos Starter e Growth.',
    'Quer agendar uma demonstração?',
  ]);
  assert.equal(sentAudioChunks.length, 2);
  assert.equal(metrics.callId, 'call-unit-1');
  assert.equal(metrics.estimatedCostUsd.stt, 0);
  assert.equal(metrics.estimatedCostUsd.tts, 0);
  assert.ok(metrics.estimatedCostUsd.llm > 0 && metrics.estimatedCostUsd.llm < 0.001);
  assert.ok(metrics.timeToFirstAudioMs >= 0);

  const info = bridge.getCallInfo(true);
  assert.equal(info.latencyStats.turnsCount, 1);
  assert.equal(info.responseLatency.turnsCount, 1);
  assert.ok(typeof info.latencyStats.lastMs === 'number');
  assert.ok(typeof info.latencyStats.p50Ms === 'number');
  const agentTurn = info.transcript.find((t) => t.speaker === 'agent');
  assert.ok(agentTurn && typeof agentTurn.delayMs === 'number');
  assert.match(String(agentTurn.delayLabel || ''), /^Delay:/);

  bridge.terminateCall('test_done');
});

test('ModularPipelineBridge executa barge-in < 300ms cancelando stream LLM/TTS e executa tool calling', async () => {
  let clearedCount = 0;
  let aborted = false;
  const executedTools = [];

  const sttAdapter = {
    provider: 'whisper_local',
    async transcribe() {
      return { text: 'Quero falar com um humano', durationSec: 1.5, provider: 'whisper_local' };
    },
  };
  const llmAdapter = {
    provider: 'ollama',
    async streamChat(_messages, opts) {
      opts.signal.addEventListener('abort', () => {
        aborted = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 40));
      if (opts.signal.aborted) {
        throw new Error('aborted');
      }
      return {
        text: 'Transferindo agora.',
        toolCalls: [{ id: 'tc1', name: 'transferHuman', arguments: JSON.stringify({ reason: 'solicitacao_cliente' }) }],
        usage: { promptTokens: 50, completionTokens: 10 },
      };
    },
  };
  const ttsAdapter = {
    provider: 'kokoro',
    async synthesize(sentence) {
      return { audio: Buffer.alloc(1600), sampleRate: 24000, format: 'pcm', characters: sentence.length, provider: 'kokoro' };
    },
  };

  const bridge = new ModularPipelineBridge(
    { id: 't-barge', stsEngine: 'pipeline', skipInitialGreeting: true },
    {},
    {
      sttAdapter,
      llmAdapter,
      ttsAdapter,
      toolExecutor: async (name, args) => executedTools.push({ name, args }),
    },
  );

  await bridge.start({
    callId: 'call-barge-1',
    mediaBridge: {
      sendAudio: () => {},
      clearAudioBuffer: () => {
        clearedCount += 1;
      },
      close: () => {},
    },
  });

  // 1. Dispara turno e interrompe com barge-in antes do LLM concluir
  const p1 = bridge.processUtterance(Buffer.alloc(3200), 8000);
  await new Promise((r) => setTimeout(r, 10));
  const stopMs = bridge.triggerBargeIn('vad_speech');
  await p1;

  assert.ok(stopMs < 300, `Barge-in deve parar em < 300ms (obtido: ${stopMs}ms)`);
  assert.equal(aborted, true);
  assert.ok(clearedCount >= 1);

  // 2. Novo turno sem interrupção executa transferHuman
  const m2 = await bridge.processUtterance(Buffer.alloc(3200), 8000);
  assert.equal(executedTools.length, 1);
  assert.equal(executedTools[0].name, 'transferHuman');
  assert.equal(m2.estimatedCostUsd.total, 0); // 100% open source (whisper_local + ollama + kokoro)

  bridge.terminateCall('test_done');
});

test('isWhisperHallucination detecta alucinações repetitivas e frases de silêncio em pt-BR', () => {
  assert.equal(
    isWhisperHallucination('O que é o que é o que é o que é o que é o que é'),
    true
  );
  assert.equal(isWhisperHallucination('Legendas pela comunidade Amara.org'), true);
  assert.equal(isWhisperHallucination('Obrigado por assistir!'), true);
  assert.equal(isWhisperHallucination('Quero conhecer os planos da Voll'), false);
  assert.equal(isWhisperHallucination('Sim, pode transferir para o suporte'), false);
});

function makeToneFrame(amplitude = 4000, bytes = 320) {
  const buf = Buffer.alloc(bytes);
  for (let i = 0; i < bytes; i += 2) {
    buf.writeInt16LE(i % 4 === 0 ? amplitude : -amplitude, i);
  }
  return buf;
}

test('ModularPipelineBridge VAD ignora pico isolado de ruído e força flush em maxUtteranceMs', async () => {
  const transcribed = [];
  const bridge = new ModularPipelineBridge(
    { id: 't-vad', stsEngine: 'pipeline', skipInitialGreeting: true },
    {},
    {
      maxUtteranceMs: 400,
      sttAdapter: {
        provider: 'whisper_local',
        async transcribe(pcm) {
          transcribed.push(pcm.length);
          return { text: '', durationSec: 0.4, provider: 'whisper_local' };
        },
      },
      llmAdapter: {
        provider: 'ollama',
        async streamChat() {
          return { text: 'Ok.', toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 } };
        },
      },
      ttsAdapter: {
        provider: 'kokoro',
        async synthesize() {
          return { audio: Buffer.alloc(320), sampleRate: 24000, format: 'pcm', characters: 3 };
        },
      },
    },
  );

  await bridge.start({
    callId: 'call-vad-1',
    mediaBridge: { sendAudio: () => {}, clearAudioBuffer: () => {}, close: () => {} },
  });

  const loud = makeToneFrame(4000, 320);
  const silence = Buffer.alloc(320);

  // 10 frames de fala (200ms) -> entra em LISTENING
  for (let i = 0; i < 10; i++) bridge.handleIncomingAudio(loud, 20);
  assert.equal(bridge.state, 'LISTENING');

  // 13 frames de silêncio (260ms) + 1 pico isolado de ruído + 13 frames de silêncio (260ms)
  for (let i = 0; i < 13; i++) bridge.handleIncomingAudio(silence, 20);
  bridge.handleIncomingAudio(loud, 20); // pico único não deve zerar silenceMs
  for (let i = 0; i < 13; i++) bridge.handleIncomingAudio(silence, 20);

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(transcribed.length, 1);

  // Ruído contínuo acima de maxUtteranceMs (400ms) também deve descarregar para STT
  for (let i = 0; i < 22; i++) bridge.handleIncomingAudio(loud, 20);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(transcribed.length, 2);

  bridge.terminateCall('test_done');
});

test('ModularPipelineBridge fala confirmação quando LLM aciona transferHuman sem texto', async () => {
  const spoken = [];
  const apiCalls = [];
  const bridge = new ModularPipelineBridge(
    {
      id: 't-xfer',
      stsEngine: 'pipeline',
      skipInitialGreeting: true,
      transferExtension: '1001',
    },
    {},
    {
      transferDelayMs: 10,
      sttAdapter: {
        provider: 'whisper_local',
        async transcribe() {
          return { text: 'Quero falar com alguém', durationSec: 1.0, provider: 'whisper_local' };
        },
      },
      llmAdapter: {
        provider: 'ollama',
        async streamChat() {
          return {
            text: '',
            toolCalls: [{ id: 'tc1', name: 'transferHuman', arguments: '{"reason":"atendente"}' }],
            usage: { promptTokens: 10, completionTokens: 5 },
          };
        },
      },
      ttsAdapter: {
        provider: 'kokoro',
        async synthesize(text) {
          spoken.push(text);
          return { audio: Buffer.alloc(640), sampleRate: 24000, format: 'pcm', characters: text.length };
        },
      },
    },
  );

  await bridge.start({
    callId: 'call-xfer-1',
    endpoint: {
      uuid: 'chan-123',
      async api(cmd) {
        apiCalls.push(cmd);
        return '+OK';
      },
    },
    mediaBridge: {
      channelUuid: 'chan-123',
      start: async () => {},
      pushAudioChunk: () => {},
      endPlaybackStream: () => {},
      killAudio: () => {},
      stop: async () => {},
    },
  });

  await bridge.processUtterance(Buffer.alloc(3200), 8000);
  assert.deepEqual(spoken, ['Claro, vou transferir você para um atendente agora.']);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(apiCalls.length, 1);
  assert.match(apiCalls[0], /^uuid_transfer chan-123 1001 XML default$/);

  bridge.terminateCall('test_done');
});
