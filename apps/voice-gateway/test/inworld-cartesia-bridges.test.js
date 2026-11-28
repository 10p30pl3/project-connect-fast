'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const WebSocket = require('ws');
const InworldS2SBridge = require('../media/inworld-s2s-bridge');
const CartesiaS2SBridge = require('../media/cartesia-s2s-bridge');
const { ModularPipelineBridge } = require('../media/pipeline/modular-pipeline-bridge');
const { normalizeStsEngine, buildInworldSessionUpdate } = require('../utils/openai-session-params');
const { redactTenant } = require('../utils/voll-contract');
const { AiCostTracker } = require('../utils/ai-cost-tracker');
const { linear16ToMulaw } = require('../utils/audio-resampler');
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

test('normalizeStsEngine e buildInworldSessionUpdate suportam inworld e cartesia sem quebrar existentes', () => {
  assert.equal(normalizeStsEngine('inworld'), 'inworld');
  assert.equal(normalizeStsEngine('cartesia'), 'cartesia');
  assert.equal(normalizeStsEngine('openai'), 'openai');
  assert.equal(normalizeStsEngine('elevenlabs'), 'elevenlabs');
  assert.equal(normalizeStsEngine('pipeline'), 'pipeline');

  const payload = buildInworldSessionUpdate({
    instructions: 'Atenda em português.',
    inworldConfig: {
      model: 'openai/gpt-4o-mini',
      voiceId: 'Clive',
      ttsModel: 'inworld-tts-2',
      speed: 1.1,
      vadType: 'semantic_vad',
      vadEagerness: 'high',
      interruptResponse: true,
    },
  });
  assert.equal(payload.type, 'session.update');
  assert.deepEqual(payload.session.audio.input.format, { type: 'audio/pcm', rate: 16000 });
  assert.deepEqual(payload.session.audio.input.noise_reduction, { type: 'near_field' });
  assert.equal(payload.session.audio.input.transcription.language, 'pt');
  assert.deepEqual(payload.session.audio.output.format, { type: 'audio/pcm', rate: 24000 });
  assert.equal(payload.session.audio.output.model, 'inworld-tts-2');
  assert.equal(payload.session.audio.output.voice, 'Clive');
  assert.equal(payload.session.audio.input.turn_detection.type, 'semantic_vad');
  assert.equal(payload.session.audio.input.turn_detection.eagerness, 'high');
});

test('InworldS2SBridge faz fallback automático sem tools quando plano Inworld restringe tool calling', async () => {
  const sessionUpdates = [];
  let responseCreates = 0;
  let resolveConn;
  const connPromise = new Promise((r) => { resolveConn = r; });

  const mockServer = await startMockWsServer((ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.type === 'session.update') {
        sessionUpdates.push(msg);
      } else if (msg.type === 'response.create') {
        responseCreates += 1;
        if (responseCreates === 1) {
          ws.send(JSON.stringify({
            type: 'error',
            error: {
              type: 'invalid_request_error',
              code: 'invalid_request',
              message: 'Tool calling is currently restricted on your plan.',
            },
          }));
        } else {
          ws.send(JSON.stringify({
            type: 'response.output_audio.delta',
            delta: Buffer.alloc(960).toString('base64'),
            sample_rate: 24000,
          }));
        }
      }
    });
    resolveConn(ws);
  });

  const media = createFakeMediaBridge();
  const costTracker = new AiCostTracker();
  costTracker.file = null;

  const bridge = new InworldS2SBridge(
    {
      id: 'tenant-inworld-fallback',
      stsEngine: 'inworld',
      instructions: 'Seja objetivo e cordial em PT-BR.',
      greetingInstructions: 'Olá! Teste Inworld.',
      bargeinGraceSec: 0,
      inworldConfig: { apiKey: 'dGVzdC1pbg==' },
    },
    {},
    { wsUrl: mockServer.url, skipRecorder: true, skipSonar: true, costTracker },
  );

  try {
    await bridge.start({ callId: 'call-inw-fb', mediaBridge: media });
    await connPromise;
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(sessionUpdates.length, 2);
    assert.ok(Array.isArray(sessionUpdates[0].session.tools) && sessionUpdates[0].session.tools.length > 0);
    assert.deepEqual(sessionUpdates[1].session.tools, []);
    assert.equal(responseCreates, 2);
    assert.ok(media.chunks.length > 0);
  } finally {
    await bridge.stop().catch(() => {});
    await mockServer.close();
  }
});

test('redactTenant e tenantManager preservam e mascaram credenciais de Inworld e Cartesia', () => {
  const redacted = redactTenant({
    id: 'agent-mask-test',
    stsEngine: 'cartesia',
    inworldConfig: { apiKey: 'inw_secret_abcd1234', voiceId: 'Clive' },
    cartesiaConfig: { mode: 'direct', apiKey: 'car_secret_9876', llmApiKey: 'sk-llm-4321', voiceId: 'v1' },
  });
  assert.equal(redacted.inworldConfig.apiKey, undefined);
  assert.equal(redacted.inworldConfig.hasApiKey, true);
  assert.equal(redacted.inworldConfig.apiKeyMasked, '••••1234');
  assert.equal(redacted.cartesiaConfig.apiKey, undefined);
  assert.equal(redacted.cartesiaConfig.apiKeyMasked, '••••9876');
  assert.equal(redacted.cartesiaConfig.llmApiKey, undefined);
  assert.equal(redacted.cartesiaConfig.llmApiKeyMasked, '••••4321');

  const id = `unit-secret-${Date.now()}`;
  const saved1 = tenantManager.upsertTenant({
    id,
    name: 'Teste Segredo',
    stsEngine: 'cartesia',
    instructions: 'Atenda o cliente educadamente em PT-BR.',
    cartesiaConfig: { mode: 'direct', apiKey: 'sk-cartesia-real-9999', llmApiKey: 'sk-llm-real-7777' },
  });
  assert.equal(saved1.cartesiaConfig.apiKey, 'sk-cartesia-real-9999');

  const saved2 = tenantManager.upsertTenant({
    id,
    stsEngine: 'cartesia',
    cartesiaConfig: { mode: 'direct', apiKey: '••••9999', llmApiKey: '' },
  });
  assert.equal(saved2.cartesiaConfig.apiKey, 'sk-cartesia-real-9999');
  assert.equal(saved2.cartesiaConfig.llmApiKey, 'sk-llm-real-7777');
  tenantManager.deleteTenant(id);
});

test('InworldS2SBridge executa handshake Basic, áudio, barge-in <300ms, transferHuman e custo', async () => {
  let receivedAuth = '';
  let receivedSessionUpdate = null;
  let receivedCancel = false;
  let resolveConn;
  const connPromise = new Promise((r) => { resolveConn = r; });

  const mockServer = await startMockWsServer((ws, req) => {
    receivedAuth = req.headers.authorization || '';
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.type === 'session.update') {
        receivedSessionUpdate = msg;
      } else if (msg.type === 'response.cancel') {
        receivedCancel = true;
      }
    });
    resolveConn(ws);
  });

  const media = createFakeMediaBridge();
  const costTracker = new AiCostTracker();
  costTracker.file = null;
  let toolCalled = null;

  const tenantObj = {
    id: 'tenant-inworld-1',
    stsEngine: 'inworld',
    instructions: 'Seja objetivo e cordial em PT-BR.',
    greetingInstructions: 'Olá! Posso ajudar?',
    bargeinGraceSec: 0,
    maxDurationSec: 60,
    inworldConfig: {
      model: 'openai/gpt-4o-mini',
      voiceId: 'Clive',
      ttsModel: 'inworld-tts-2',
      speed: 1.0,
      vadType: 'semantic_vad',
      vadEagerness: 'medium',
      interruptResponse: true,
      apiKey: 'dGVzdC1pbg==',
    },
  };

  const bridge = new InworldS2SBridge(tenantObj, {}, {
    wsUrl: mockServer.url,
    skipRecorder: true,
    skipSonar: true,
    costTracker,
    toolExecutor: async (name, args) => {
      toolCalled = { name, args };
      return { ok: true };
    },
  });

  // FR-015: alterar objeto original não deve mutar snapshot em andamento
  tenantObj.inworldConfig.voiceId = 'MutatedVoice';
  assert.equal(bridge.tenant.inworldConfig.voiceId, 'Clive');

  try {
    await bridge.start({ callId: 'call-inw-1', mediaBridge: media });
    const serverSocket = await connPromise;
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(receivedAuth, 'Basic dGVzdC1pbg==');
    assert.equal(receivedSessionUpdate.session.audio.output.model, 'inworld-tts-2');

    // Simula fim de fala do cliente + delta de áudio da Inworld -> chega no mediaBridge PCM 8kHz e mede latência
    serverSocket.send(JSON.stringify({ type: 'input_audio_buffer.speech_stopped' }));
    await new Promise((r) => setTimeout(r, 25));
    serverSocket.send(JSON.stringify({ type: 'response.output_audio.delta', delta: Buffer.alloc(960).toString('base64'), sample_rate: 24000 }));
    serverSocket.send(JSON.stringify({ type: 'response.output_audio_transcript.done', transcript: 'Olá! Claro, como posso ajudar?' }));
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(media.chunks.length > 0);
    assert.equal(bridge.isAgentTalking, true);

    const inwCallInfo = bridge.getCallInfo(true);
    assert.ok(inwCallInfo.responseLatency.turnsCount >= 1);
    assert.ok(inwCallInfo.responseLatency.lastMs >= 10);
    assert.ok(inwCallInfo.latencyStats.turnsCount >= 1);
    assert.ok(inwCallInfo.latencyStats.p50Ms >= 10);
    const inwAgentTurn = inwCallInfo.transcript.find((t) => t.speaker === 'Atendente');
    assert.ok(inwAgentTurn && typeof inwAgentTurn.delayMs === 'number' && inwAgentTurn.delayMs >= 10);
    assert.match(String(inwAgentTurn.delayLabel || ''), /^Delay:/);

    // Simula barge-in semântico da Inworld
    const bargeStart = Date.now();
    serverSocket.send(JSON.stringify({ type: 'input_audio_buffer.speech_started' }));
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(media.killCount >= 1);
    assert.equal(receivedCancel, true);
    assert.ok(bridge.lastBargeInStopMs < 300 && Date.now() - bargeStart < 300);

    // Simula function call transferHuman
    serverSocket.send(JSON.stringify({ type: 'response.function_call_arguments.done', name: 'transferHuman', call_id: 'fc-1', arguments: '{"reason":"atendente"}' }));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(toolCalled?.name, 'transferHuman');

    await bridge.stop();
    const costSummary = costTracker.getCostByCallId('call-inw-1');
    assert.ok(costSummary.turnsCount >= 1);
    assert.equal(costTracker.getStatements({ provider: 'inworld' })[0].provider, 'inworld');
  } finally {
    await bridge.stop().catch(() => {});
    await mockServer.close();
  }
});

test('CartesiaS2SBridge modo agent conecta Line stream, responde clear e transfer_call', async () => {
  let startEvent = null;
  let versionHeader = '';
  let resolveAgent;
  const agentConnPromise = new Promise((r) => { resolveAgent = r; });

  const mockAgent = await startMockWsServer((ws, req) => {
    versionHeader = req.headers['cartesia-version'] || '';
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.event === 'start') {
        startEvent = msg;
        ws.send(JSON.stringify({ event: 'ack', stream_id: msg.stream_id }));
      }
    });
    resolveAgent(ws);
  });

  const media = createFakeMediaBridge();
  const costTracker = new AiCostTracker();
  costTracker.file = null;
  let transferred = false;

  const bridge = new CartesiaS2SBridge(
    {
      id: 'tenant-car-agent',
      stsEngine: 'cartesia',
      bargeinGraceSec: 0,
      cartesiaConfig: {
        mode: 'agent',
        agentId: 'agent_line_abc',
        apiKey: 'car-key-123',
        apiVersion: '2026-08-14',
      },
    },
    {},
    {
      agentWsUrl: mockAgent.url,
      skipRecorder: true,
      skipSonar: true,
      costTracker,
      toolExecutor: async (name) => {
        if (name === 'transferHuman') transferred = true;
        return { ok: true };
      },
    },
  );

  try {
    await bridge.start({ callId: 'call-car-a1', mediaBridge: media });
    const serverSocket = await agentConnPromise;
    assert.equal(versionHeader, '2026-08-14');
    assert.equal(startEvent?.event, 'start');

    const mulawOut = linear16ToMulaw(Buffer.alloc(320));
    serverSocket.send(JSON.stringify({ event: 'media_output', media: { format: 'pcm_mulaw', payload: mulawOut.toString('base64') } }));
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(media.chunks.length > 0);

    serverSocket.send(JSON.stringify({ event: 'clear' }));
    serverSocket.send(JSON.stringify({ event: 'transfer_call', target: '1001', reason: 'solicitado' }));
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(media.killCount >= 1);
    assert.equal(transferred, true);

    await bridge.stop();
    assert.equal(costTracker.getStatements({ provider: 'cartesia' })[0].provider, 'cartesia');
  } finally {
    await bridge.stop().catch(() => {});
    await mockAgent.close();
  }
});

test('CartesiaS2SBridge modo direct orquestra Ink turn.end -> LLM SSE -> Sonic context_id + barge-in', async () => {
  let resolveStt;
  let resolveTts;
  const sttConnPromise = new Promise((r) => { resolveStt = r; });
  const ttsConnPromise = new Promise((r) => { resolveTts = r; });
  const sonicPayloads = [];

  const mockStt = await startMockWsServer((ws) => { resolveStt(ws); });
  const mockTts = await startMockWsServer((ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      sonicPayloads.push(msg);
      if (!msg.cancel && msg.transcript?.trim()) {
        const mulaw = linear16ToMulaw(Buffer.alloc(320));
        setTimeout(() => {
          if (ws.readyState === 1) {
            ws.send(JSON.stringify({ type: 'chunk', context_id: msg.context_id, data: mulaw.toString('base64'), done: !msg.continue }));
          }
        }, 20);
      }
    });
    resolveTts(ws);
  });

  const media = createFakeMediaBridge();
  const costTracker = new AiCostTracker();
  costTracker.file = null;

  const mockLlmAdapter = {
    async streamChat(_messages, opts) {
      opts.onTextDelta('Perfeito! Vamos agendar agora mesmo.');
      return {
        text: 'Perfeito! Vamos agendar agora mesmo.',
        toolCalls: [],
        usage: { promptTokens: 40, completionTokens: 12 },
      };
    },
  };

  const bridge = new CartesiaS2SBridge(
    {
      id: 'tenant-car-direct',
      stsEngine: 'cartesia',
      skipInitialGreeting: true,
      bargeinGraceSec: 0,
      cartesiaConfig: {
        mode: 'direct',
        voiceId: 'db6b0ed5-d5d3-463d-ae85-518a07d3c2b4',
        ttsModel: 'sonic-3.6',
        sttModel: 'ink-2',
        language: 'pt',
        apiKey: 'car-key-direct',
      },
    },
    {},
    {
      sttWsUrl: mockStt.url,
      ttsWsUrl: mockTts.url,
      llmAdapter: mockLlmAdapter,
      skipRecorder: true,
      skipSonar: true,
      costTracker,
    },
  );

  try {
    await bridge.start({ callId: 'call-car-d1', mediaBridge: media });
    const [sttWs, ttsWs] = await Promise.all([sttConnPromise, ttsConnPromise]);
    sttWs.send(JSON.stringify({ type: 'turn.end', transcript: 'Quero agendar uma demonstração.' }));
    await new Promise((r) => setTimeout(r, 90));

    assert.ok(sonicPayloads.length >= 1);
    assert.ok(media.chunks.length >= 1);

    const carCallInfo = bridge.getCallInfo(true);
    assert.ok(carCallInfo.responseLatency.turnsCount >= 1);
    assert.ok(carCallInfo.responseLatency.lastMs >= 10);
    assert.ok(carCallInfo.latencyStats.turnsCount >= 1);
    const carAgentTurn = carCallInfo.transcript.find((t) => t.speaker === 'Atendente');
    assert.ok(carAgentTurn && typeof carAgentTurn.delayMs === 'number' && carAgentTurn.delayMs >= 10);
    assert.match(String(carAgentTurn.delayLabel || ''), /^Delay:/);

    const chunksBefore = media.chunks.length;
    const activeCtx = bridge.activeContextId;
    bridge.interruptAgent('customer_speech');
    assert.ok(media.killCount >= 1);
    assert.ok(bridge.lastBargeInStopMs < 300);

    if (activeCtx) {
      ttsWs.send(JSON.stringify({ type: 'chunk', context_id: activeCtx, data: Buffer.alloc(160).toString('base64') }));
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(media.chunks.length, chunksBefore);
    }

    await bridge.stop();
  } finally {
    await bridge.stop().catch(() => {});
    await Promise.all([mockStt.close(), mockTts.close()]);
  }
});

test('CartesiaS2SBridge sanitiza callId com ponto em context_id na saudação e nos turnos', async () => {
  let resolveStt;
  let resolveTts;
  const sttConnPromise = new Promise((r) => { resolveStt = r; });
  const ttsConnPromise = new Promise((r) => { resolveTts = r; });
  const sonicPayloads = [];

  const mockStt = await startMockWsServer((ws) => { resolveStt(ws); });
  const mockTts = await startMockWsServer((ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      sonicPayloads.push(msg);
      if (!msg.cancel && msg.transcript?.trim()) {
        const mulaw = linear16ToMulaw(Buffer.alloc(320));
        setTimeout(() => {
          if (ws.readyState === 1) {
            ws.send(JSON.stringify({ type: 'chunk', context_id: msg.context_id, data: mulaw.toString('base64'), done: !msg.continue }));
          }
        }, 20);
      }
    });
    resolveTts(ws);
  });

  const media = createFakeMediaBridge();
  const costTracker = new AiCostTracker();
  costTracker.file = null;

  const mockLlmAdapter = {
    async streamChat(_messages, opts) {
      opts.onTextDelta('Tudo ótimo por aqui.');
      return { text: 'Tudo ótimo por aqui.', toolCalls: [], usage: { promptTokens: 20, completionTokens: 6 } };
    },
  };

  const bridge = new CartesiaS2SBridge(
    {
      id: 'tenant-car-sanitize',
      stsEngine: 'cartesia',
      greetingInstructions: 'Olá! Bem-vindo à Voll.',
      bargeinGraceSec: 0,
      cartesiaConfig: {
        mode: 'direct',
        voiceId: 'db6b0ed5-d5d3-463d-ae85-518a07d3c2b4',
        ttsModel: 'sonic-3.6',
        sttModel: 'ink-2',
        language: 'pt',
        apiKey: 'car-key-direct',
      },
    },
    {},
    {
      sttWsUrl: mockStt.url,
      ttsWsUrl: mockTts.url,
      llmAdapter: mockLlmAdapter,
      skipRecorder: true,
      skipSonar: true,
      costTracker,
    },
  );

  try {
    await bridge.start({ callId: 'V.4ItpAG4J9bI2lqricobtUx8qDmEheU', mediaBridge: media });
    const [sttWs] = await Promise.all([sttConnPromise, ttsConnPromise]);
    await new Promise((r) => setTimeout(r, 40));
    sttWs.send(JSON.stringify({ type: 'turn.end', transcript: 'Oi' }));
    await new Promise((r) => setTimeout(r, 60));

    assert.ok(sonicPayloads.length >= 2);
    for (const p of sonicPayloads) {
      assert.match(String(p.context_id), /^[a-zA-Z0-9_-]+$/);
      assert.equal(String(p.context_id).includes('.'), false);
    }
    assert.ok(media.chunks.length >= 2);
    await bridge.stop();
  } finally {
    await bridge.stop().catch(() => {});
    await Promise.all([mockStt.close(), mockTts.close()]);
  }
});

test('Tratamento de credencial ausente, agentId inválido, coexistência multi-motor e término limpo', async () => {
  const savedInwEnv = process.env.INWORLD_API_KEY;
  const savedCarEnv = process.env.CARTESIA_API_KEY;
  delete process.env.INWORLD_API_KEY;
  delete process.env.CARTESIA_API_KEY;

  try {
    const reasons = [];
    const media1 = createFakeMediaBridge();
    const inwNoKey = new InworldS2SBridge(
      { id: 'no-key-inw', stsEngine: 'inworld', skipInitialGreeting: true, bargeinGraceSec: 0 },
      {},
      { skipRecorder: true, skipSonar: true },
    );
    inwNoKey.on('ended', (ev) => reasons.push(ev.reason));
    const res1 = await inwNoKey.start({ callId: 'call-fail-inw', mediaBridge: media1 });
    assert.equal(res1.ok, false);
    assert.equal(res1.error, 'inworld_auth_failed');
    assert.ok(reasons.includes('inworld_auth_failed'));

    const media2 = createFakeMediaBridge();
    const carNoAgent = new CartesiaS2SBridge(
      {
        id: 'no-agent-car',
        stsEngine: 'cartesia',
        skipInitialGreeting: true,
        bargeinGraceSec: 0,
        cartesiaConfig: { mode: 'agent', agentId: '', apiKey: 'valid-key' },
      },
      {},
      { skipRecorder: true, skipSonar: true },
    );
    carNoAgent.on('ended', (ev) => reasons.push(ev.reason));
    const res2 = await carNoAgent.start({ callId: 'call-fail-car', mediaBridge: media2 });
    assert.equal(res2.ok, false);
    assert.equal(res2.error, 'cartesia_agent_not_found');
    assert.ok(reasons.includes('cartesia_agent_not_found'));

    // Coexistência simultânea de instâncias pipeline + inworld + cartesia isoladas por workspace
    const pipe = new ModularPipelineBridge(
      { id: 'ws-a', stsEngine: 'pipeline', skipInitialGreeting: true },
      {},
      {},
    );
    const inwA = new InworldS2SBridge(
      { id: 'ws-b', stsEngine: 'inworld', inworldConfig: { apiKey: 'key-ws-b', voiceId: 'Sarah' } },
      {},
      {},
    );
    const carB = new CartesiaS2SBridge(
      { id: 'ws-c', stsEngine: 'cartesia', cartesiaConfig: { mode: 'direct', apiKey: 'key-ws-c', voiceId: 'v-ws-c' } },
      {},
      {},
    );
    assert.equal(pipe.tenant.stsEngine, 'pipeline');
    assert.equal(inwA.getCredentials().apiKey, 'key-ws-b');
    assert.equal(inwA.getCredentials().voiceId, 'Sarah');
    assert.equal(carB.getCredentials().apiKey, 'key-ws-c');
    assert.equal(carB.getCredentials().voiceId, 'v-ws-c');
    inwA.terminateCall('normal_hangup');
    carB.terminateCall('normal_hangup');
    pipe.terminateCall('normal_hangup');
  } finally {
    if (savedInwEnv !== undefined) process.env.INWORLD_API_KEY = savedInwEnv;
    if (savedCarEnv !== undefined) process.env.CARTESIA_API_KEY = savedCarEnv;
  }
});

test('CartesiaS2SBridge com ink-whisper usa /stt/websocket, ignora parciais e processa is_final', async () => {
  let resolveStt;
  let capturedSttUrl = '';
  const sttConnPromise = new Promise((r) => { resolveStt = r; });
  const sonicPayloads = [];
  const llmPrompts = [];

  const mockStt = await startMockWsServer((ws, req) => {
    capturedSttUrl = req.url || '';
    resolveStt(ws);
  });
  const mockTts = await startMockWsServer((ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      sonicPayloads.push(msg);
      if (!msg.cancel && msg.transcript?.trim()) {
        const mulaw = linear16ToMulaw(Buffer.alloc(320));
        ws.send(JSON.stringify({ type: 'chunk', context_id: msg.context_id, data: mulaw.toString('base64'), done: !msg.continue }));
      }
    });
  });

  const media = createFakeMediaBridge();
  const costTracker = new AiCostTracker();
  costTracker.file = null;

  const mockLlmAdapter = {
    async streamChat(messages, opts) {
      llmPrompts.push(messages[messages.length - 1]?.content || '');
      opts.onTextDelta('Perfeito! Posso explicar como funciona.');
      return { text: 'Perfeito! Posso explicar como funciona.', toolCalls: [], usage: { promptTokens: 25, completionTokens: 8 } };
    },
  };

  const bridge = new CartesiaS2SBridge(
    {
      id: 'tenant-car-whisper',
      stsEngine: 'cartesia',
      skipInitialGreeting: true,
      bargeinGraceSec: 0,
      cartesiaConfig: {
        mode: 'direct',
        voiceId: 'db6b0ed5-d5d3-463d-ae85-518a07d3c2b4',
        ttsModel: 'sonic-3.6',
        sttModel: 'ink-whisper',
        language: 'pt',
        apiKey: 'car-key-whisper',
      },
    },
    {},
    {
      sttWsUrl: mockStt.url,
      ttsWsUrl: mockTts.url,
      llmAdapter: mockLlmAdapter,
      skipRecorder: true,
      skipSonar: true,
      costTracker,
    },
  );

  try {
    const builtUrl = bridge._buildSttWsUrl();
    assert.match(builtUrl, /^wss:\/\/api\.cartesia\.ai\/stt\/websocket\?/);
    assert.match(builtUrl, /model=ink-whisper/);
    assert.match(builtUrl, /language=pt/);
    assert.match(builtUrl, /min_volume=0\.05/);
    assert.match(builtUrl, /max_silence_duration_secs=0\.5/);

    await bridge.start({ callId: 'call-car-whisper', mediaBridge: media });
    const sttWs = await sttConnPromise;
    assert.ok(capturedSttUrl !== undefined);

    sttWs.send(JSON.stringify({ type: 'transcript', text: 'Tudo', is_final: false }));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(llmPrompts.length, 0);

    sttWs.send(JSON.stringify({ type: 'transcript', text: 'Tudo bem, quero saber mais.', is_final: true }));
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(llmPrompts, ['Tudo bem, quero saber mais.']);
    assert.ok(sonicPayloads.length >= 1);
    assert.ok(media.chunks.length >= 1);

    await bridge.stop();
  } finally {
    await bridge.stop().catch(() => {});
    await Promise.all([mockStt.close(), mockTts.close()]);
  }
});

test('InworldS2SBridge preserva alinhamento PCM ímpar, aplica gate em ruído baixo e reseta DSP em response.created', async () => {
  let resolveConn;
  const connPromise = new Promise((r) => { resolveConn = r; });
  const mockServer = await startMockWsServer((ws) => { resolveConn(ws); });

  const media = createFakeMediaBridge();
  const costTracker = new AiCostTracker();
  costTracker.file = null;

  const bridge = new InworldS2SBridge(
    {
      id: 'tenant-inw-dsp',
      stsEngine: 'inworld',
      skipInitialGreeting: true,
      bargeinGraceSec: 0,
      inworldConfig: { apiKey: 'dGVzdC1pbg==', voiceId: 'Maitê' },
    },
    {},
    { wsUrl: mockServer.url, skipRecorder: true, skipSonar: true, costTracker },
  );

  try {
    await bridge.start({ callId: 'call-inw-dsp', mediaBridge: media });
    const serverSocket = await connPromise;

    // 1. Ruído de piso muito baixo (< 30) deve ser zerado pelo gate de telefonia
    const noisePcm = Buffer.alloc(960);
    for (let i = 0; i < 480; i += 1) {
      noisePcm.writeInt16LE(i % 2 === 0 ? 20 : -20, i * 2);
    }
    serverSocket.send(JSON.stringify({
      type: 'response.output_audio.delta',
      delta: noisePcm.toString('base64'),
      sample_rate: 24000,
    }));
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(media.chunks.length >= 1);
    const outNoise = media.chunks[0];
    let maxNoiseOut = 0;
    for (let i = 0; i + 1 < outNoise.length; i += 2) {
      maxNoiseOut = Math.max(maxNoiseOut, Math.abs(outNoise.readInt16LE(i)));
    }
    assert.equal(maxNoiseOut, 0);

    // 2. response.created deve resetar estado de DSP e resampler
    media.chunks = [];
    const sine24k = Buffer.alloc(1440); // 30ms @ 24kHz (720 samples)
    for (let i = 0; i < 720; i += 1) {
      sine24k.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 500 * i) / 24000)), i * 2);
    }
    // Divide em chunk ímpar + complemento para validar _pcmByteCarry
    const partA = sine24k.subarray(0, 721);
    const partB = sine24k.subarray(721);

    serverSocket.send(JSON.stringify({ type: 'response.created' }));
    serverSocket.send(JSON.stringify({
      type: 'response.output_audio.delta',
      delta: partA.toString('base64'),
      sample_rate: 24000,
    }));
    serverSocket.send(JSON.stringify({
      type: 'response.output_audio.delta',
      delta: partB.toString('base64'),
      sample_rate: 24000,
    }));
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(bridge._pcmByteCarry.length, 0);
    const combinedVoice = Buffer.concat(media.chunks);
    assert.equal(combinedVoice.length, 480); // 1440 / 3 bytes exatos @ 8kHz
    let maxVoice = 0;
    for (let i = 0; i + 1 < combinedVoice.length; i += 2) {
      maxVoice = Math.max(maxVoice, Math.abs(combinedVoice.readInt16LE(i)));
    }
    assert.ok(maxVoice > 5000 && maxVoice < 32768);

    await bridge.stop();
  } finally {
    await bridge.stop().catch(() => {});
    await mockServer.close();
  }
});

test('InworldS2SBridge grava áudio no CallRecorder, evita response.cancel após response.done e filtra ruído no barge-in local', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');

  let cancelCount = 0;
  let resolveConn;
  const connPromise = new Promise((r) => { resolveConn = r; });

  const mockServer = await startMockWsServer((ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      if (msg.type === 'response.cancel') cancelCount += 1;
    });
    resolveConn(ws);
  });

  const media = createFakeMediaBridge();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'voll-rec-test-'));
  const bridge = new InworldS2SBridge(
    {
      id: 'inworld-rec-test',
      stsEngine: 'inworld',
      skipInitialGreeting: true,
      bargeinGraceSec: 0,
      recordingDir: tmpDir,
      inworldConfig: { apiKey: 'dGVzdC1pbg==', interruptResponse: true },
    },
    {},
    { wsUrl: mockServer.url, skipSonar: true },
  );

  try {
    await bridge.start({ callId: 'call-inw-rec-1', mediaBridge: media });
    const serverSocket = await connPromise;
    await new Promise((r) => setTimeout(r, 30));

    // Simula resposta completa no servidor (response.created -> delta -> response.done),
    // enquanto o playout local no FreeSWITCH ainda está ativo (isAgentTalking = true).
    serverSocket.send(JSON.stringify({ type: 'response.created' }));
    serverSocket.send(JSON.stringify({
      type: 'response.output_audio.delta',
      delta: Buffer.alloc(960).toString('base64'),
      sample_rate: 24000,
    }));
    serverSocket.send(JSON.stringify({ type: 'response.done' }));
    await new Promise((r) => setTimeout(r, 30));

    // Mantém isAgentTalking = true simulando buffer ainda tocando no FreeSWITCH
    bridge.isAgentTalking = true;

    // 1) Ruído impulsivo não-vocal (alta frequência alternada, sem pitch vocal humano) não deve disparar barge-in local
    const noiseFrame = Buffer.alloc(320); // 20ms @ 8kHz
    for (let i = 0; i < 160; i += 1) {
      noiseFrame.writeInt16LE(i % 2 === 0 ? 4000 : -4000, i * 2);
    }
    media.emit('audio', noiseFrame);
    media.emit('audio', noiseFrame);
    media.emit('audio', noiseFrame);
    assert.equal(media.killCount, 0);

    // 2) Interrupt após response.done deve limpar playback local SEM enviar response.cancel à Inworld
    bridge.interruptAgent('after_done');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(media.killCount, 1);
    assert.equal(cancelCount, 0);

    // 3) Gravação estéreo deve ter gravado dados reais (> 44 bytes do cabeçalho WAV)
    const wavPath = bridge.recorder.filePath;
    await bridge.stop();
    const stat = fs.statSync(wavPath);
    assert.ok(stat.size > 44, `Esperava WAV > 44 bytes, obtido ${stat.size}`);
  } finally {
    await bridge.stop().catch(() => {});
    await mockServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
