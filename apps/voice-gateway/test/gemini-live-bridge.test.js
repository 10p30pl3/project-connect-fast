'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const WebSocket = require('ws');
const GeminiLiveBridge = require('../media/gemini-live-bridge');
const { normalizeStsEngine, buildGeminiLiveSetup } = require('../utils/openai-session-params');
const { redactTenant } = require('../utils/voll-contract');
const { AiCostTracker } = require('../utils/ai-cost-tracker');
const tenantManager = require('../utils/tenant-manager');

function startMockWsServer(onConnection) {
  return new Promise((resolve) => {
    const wss = new WebSocket.WebSocketServer({ port: 0 }, () => {
      const addr = wss.address();
      resolve({
        wss,
        url: `ws://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise((r) => {
            for (const client of wss.clients) {
              try { client.terminate(); } catch {}
            }
            wss.close(() => r());
          }),
      });
    });
    wss.on('connection', onConnection);
  });
}

function createFakeMediaBridge() {
  const bridge = new EventEmitter();
  bridge.isPlaying = false;
  bridge.chunks = [];
  bridge.killCount = 0;
  bridge.stopped = false;
  bridge.startPlaybackStream = () => { bridge.isPlaying = true; };
  bridge.pushAudioChunk = (buf) => { bridge.isPlaying = true; bridge.chunks.push(buf); };
  bridge.endPlaybackStream = () => { bridge.isPlaying = false; };
  bridge.killAudio = () => { bridge.isPlaying = false; bridge.killCount += 1; };
  bridge.clearPlaybackBuffer = () => { bridge.chunks = []; };
  bridge.sendEvent = () => {};
  bridge.stop = async () => { bridge.stopped = true; };
  return bridge;
}

test('normalizeStsEngine, buildGeminiLiveSetup e redactTenant suportam gemini_live com mascaramento', () => {
  assert.equal(normalizeStsEngine('gemini_live'), 'gemini_live');
  assert.equal(normalizeStsEngine('gemini'), 'gemini_live');
  assert.equal(normalizeStsEngine('google'), 'gemini_live');

  const setup = buildGeminiLiveSetup({
    instructions: 'Atenda em português do Brasil com objetividade.',
    geminiLiveConfig: {
      model: 'gemini-3.1-flash-live-preview',
      voiceName: 'Aoede',
      temperature: 0.6,
      thinkingLevel: 'minimal',
      googleSearch: true,
      prefixPaddingMs: 200,
      silenceDurationMs: 400,
    },
  }, {
    tools: [{ name: 'transferHuman', description: 'Transfere', parameters: { type: 'object', properties: {} } }],
  });

  assert.equal(setup.setup.model, 'models/gemini-3.1-flash-live-preview');
  assert.deepEqual(setup.setup.generationConfig.responseModalities, ['AUDIO']);
  assert.equal(setup.setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Aoede');
  assert.equal(setup.setup.generationConfig.thinkingConfig, undefined);
  assert.equal(setup.setup.realtimeInputConfig.automaticActivityDetection.prefixPaddingMs, 200);
  assert.equal(setup.setup.realtimeInputConfig.automaticActivityDetection.silenceDurationMs, 400);
  assert.equal(setup.setup.tools.length, 2);

  const redacted = redactTenant({
    id: 'gem-mask',
    stsEngine: 'gemini_live',
    geminiLiveConfig: { model: 'gemini-3.1-flash-live-preview', voiceName: 'Aoede', apiKey: 'AIzaSyTestKey1234' },
  });
  assert.equal(redacted.geminiLiveConfig.apiKey, undefined);
  assert.equal(redacted.geminiLiveConfig.hasApiKey, true);
  assert.equal(redacted.geminiLiveConfig.apiKeyMasked, '••••1234');

  const id = `unit-gem-${Date.now()}`;
  const saved = tenantManager.upsertTenant({
    id,
    name: 'Teste Gemini Segredo',
    stsEngine: 'gemini_live',
    instructions: 'Atenda o cliente educadamente em PT-BR.',
    geminiLiveConfig: { model: 'gemini-3.1-flash-live-preview', voiceName: 'Kore', apiKey: 'AIzaSyReal9999' },
  });
  assert.equal(saved.geminiLiveConfig.apiKey, 'AIzaSyReal9999');

  const updated = tenantManager.upsertTenant({
    id,
    stsEngine: 'gemini_live',
    geminiLiveConfig: { model: 'gemini-3.1-flash-live-preview', voiceName: 'Aoede', apiKey: '••••9999' },
  });
  assert.equal(updated.geminiLiveConfig.apiKey, 'AIzaSyReal9999');
  assert.equal(updated.geminiLiveConfig.voiceName, 'Aoede');
  tenantManager.deleteTenant(id);
});

test('GeminiLiveBridge executa setupComplete, realtimeInput áudio/texto, barge-in, tools e custo gemini', async () => {
  const receivedPayloads = [];
  let reqUrl = '';
  let resolveConn;
  const connPromise = new Promise((r) => { resolveConn = r; });

  const mockServer = await startMockWsServer((ws, req) => {
    reqUrl = req.url || '';
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      receivedPayloads.push(msg);
      if (msg.setup) {
        ws.send(JSON.stringify({ setupComplete: {} }));
      }
    });
    resolveConn(ws);
  });

  const media = createFakeMediaBridge();
  const costTracker = new AiCostTracker();
  costTracker.file = null;
  const executedTools = [];

  const bridge = new GeminiLiveBridge(
    {
      id: 'tenant-gemini-1',
      stsEngine: 'gemini_live',
      instructions: 'Seja objetivo e cordial em PT-BR.',
      greetingInstructions: 'Olá! Sou o agente Google Gemini.',
      bargeinGraceSec: 0,
      geminiLiveConfig: {
        model: 'gemini-3.1-flash-live-preview',
        voiceName: 'Aoede',
        apiKey: 'AIzaTestKeyForWs',
      },
    },
    {},
    {
      wsUrl: mockServer.url,
      skipRecorder: true,
      skipSonar: true,
      costTracker,
      toolExecutor: async (name, args) => {
        executedTools.push({ name, args });
        return { ok: true };
      },
    },
  );

  try {
    await bridge.start({ callId: 'call-gem-1', mediaBridge: media });
    const serverSocket = await connPromise;
    await new Promise((r) => setTimeout(r, 50));

    assert.ok(reqUrl.includes('key=AIzaTestKeyForWs'));
    assert.ok(receivedPayloads.some((p) => p.setup?.model === 'models/gemini-3.1-flash-live-preview'));
    assert.ok(receivedPayloads.some((p) => typeof p.realtimeInput?.text === 'string' && p.realtimeInput.text.includes('Olá! Sou o agente Google Gemini.')));

    // Envia áudio de cliente + inputTranscription -> envia realtimeInput.audio 16kHz e marca fala do cliente
    bridge.onCustomerAudio(Buffer.alloc(320), 0.01);
    serverSocket.send(JSON.stringify({
      serverContent: {
        inputTranscription: { text: 'Olá, quero testar.' },
      },
    }));
    await new Promise((r) => setTimeout(r, 25));
    assert.ok(receivedPayloads.some((p) => p.realtimeInput?.audio?.mimeType === 'audio/pcm;rate=16000'));

    // Resposta PCM 24kHz + transcrição
    serverSocket.send(JSON.stringify({
      serverContent: {
        outputTranscription: { text: 'Olá! Como posso ajudar?' },
        modelTurn: {
          parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: Buffer.alloc(960).toString('base64') } }],
        },
        turnComplete: true,
      },
      usageMetadata: { promptTokenCount: 120, responseTokenCount: 80, totalTokenCount: 200 },
    }));
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(media.chunks.length > 0);

    const callInfo = bridge.getCallInfo(true);
    assert.ok(callInfo.responseLatency.turnsCount >= 1);
    assert.ok(callInfo.responseLatency.lastMs >= 10);
    assert.ok(callInfo.responseLatency.avgMs >= 10);
    assert.ok(callInfo.responseLatency.p50Ms >= 10);
    assert.ok(callInfo.latencyStats.turnsCount >= 1);
    assert.ok(callInfo.latencyStats.lastMs >= 10);
    const agentTurn = callInfo.transcript.find((t) => t.speaker === 'Atendente');
    assert.ok(agentTurn);
    assert.ok(typeof agentTurn.delayMs === 'number' && agentTurn.delayMs >= 10);
    assert.match(String(agentTurn.delayLabel || ''), /^Delay:/);

    // Interrupção (barge-in nativo)
    const t0 = Date.now();
    serverSocket.send(JSON.stringify({ serverContent: { interrupted: true } }));
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(media.killCount >= 1);
    assert.ok(bridge.lastBargeInStopMs < 300 && Date.now() - t0 < 300);

    // Cancelamento de tool + execução de tool válida
    serverSocket.send(JSON.stringify({ toolCallCancellation: { ids: ['fc-cancel'] } }));
    serverSocket.send(JSON.stringify({
      toolCall: {
        functionCalls: [
          { id: 'fc-cancel', name: 'spam', args: { reason: 'cancelled' } },
          { id: 'fc-ok', name: 'transferHuman', args: { reason: 'humano' } },
        ],
      },
    }));
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(executedTools.length, 1);
    assert.equal(executedTools[0].name, 'transferHuman');
    assert.ok(receivedPayloads.some((p) => p.toolResponse?.functionResponses?.[0]?.id === 'fc-ok'));

    await bridge.stop();
    const stmt = costTracker.getStatements({ provider: 'gemini' });
    assert.equal(stmt.length, 1);
    assert.equal(stmt[0].provider, 'gemini');
    assert.ok(stmt[0].costUsd > 0);
  } finally {
    await bridge.stop().catch(() => {});
    await mockServer.close();
  }
});

test('GeminiLiveBridge falha com gemini_auth_failed quando credencial está ausente', async () => {
  const savedGem = process.env.GEMINI_API_KEY;
  const savedGoogle = process.env.GOOGLE_API_KEY;
  delete process.env.GEMINI_API_KEY;
  delete process.env.GOOGLE_API_KEY;
  try {
    const media = createFakeMediaBridge();
    const bridge = new GeminiLiveBridge(
      { id: 'gem-no-key', stsEngine: 'gemini_live', skipInitialGreeting: true, bargeinGraceSec: 0 },
      {},
      { skipRecorder: true, skipSonar: true },
    );
    const res = await bridge.start({ callId: 'call-gem-nokey', mediaBridge: media });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'gemini_auth_failed');
  } finally {
    if (savedGem !== undefined) process.env.GEMINI_API_KEY = savedGem;
    if (savedGoogle !== undefined) process.env.GOOGLE_API_KEY = savedGoogle;
  }
});
