import { describe, expect, it } from 'vitest';
import {
  CARTESIA_MODES,
  CARTESIA_STT_MODELS,
  CARTESIA_TTS_MODELS,
  CartesiaConfigSchema,
  DEFAULT_CARTESIA_CONFIG,
  DEFAULT_INWORLD_CONFIG,
  INWORLD_TTS_MODELS,
  InworldConfigSchema,
  STS_ENGINES,
  STS_ENGINE_LABEL,
  VoiceAgentTenantSchema,
} from '@voll/shared';

describe('Novos Canais Inworld STS e Cartesia — Contratos Compartilhados (012-inworld-sts-agent)', () => {
  it('expõe motores inworld e cartesia em STS_ENGINES preservando motores existentes', () => {
    expect(STS_ENGINES).toEqual(expect.arrayContaining(['openai', 'openai_live', 'elevenlabs', 'pipeline', 'inworld', 'cartesia']));
    expect(STS_ENGINE_LABEL.inworld).toContain('Inworld STS');
    expect(STS_ENGINE_LABEL.cartesia).toContain('Cartesia');
    expect(INWORLD_TTS_MODELS).toContain('inworld-tts-2');
    expect(CARTESIA_MODES).toEqual(['direct', 'agent']);
    expect(CARTESIA_TTS_MODELS).toContain('sonic-3.6');
    expect(CARTESIA_STT_MODELS).toContain('ink-2');
  });

  it('valida InworldConfigSchema com defaults e restrições de velocidade e VAD', () => {
    const parsed = InworldConfigSchema.parse(DEFAULT_INWORLD_CONFIG);
    expect(parsed.model).toBe('openai/gpt-4o-mini');
    expect(parsed.voiceId).toBe('Clive');
    expect(parsed.ttsModel).toBe('inworld-tts-2');
    expect(parsed.vadType).toBe('semantic_vad');
    expect(parsed.vadEagerness).toBe('medium');
    expect(parsed.interruptResponse).toBe(true);

    expect(() => InworldConfigSchema.parse({ speed: 2.5 })).toThrow();
    expect(() => InworldConfigSchema.parse({ ttsModel: 'modelo-inexistente' })).toThrow();
  });

  it('valida CartesiaConfigSchema nos modos direct e agent exigindo agentId apenas no modo agent', () => {
    const direct = CartesiaConfigSchema.parse(DEFAULT_CARTESIA_CONFIG);
    expect(direct.mode).toBe('direct');
    expect(direct.ttsModel).toBe('sonic-3.6');
    expect(direct.sttModel).toBe('ink-2');
    expect(direct.language).toBe('pt');
    expect(direct.llmProvider).toBe('openai');
    expect(direct.llmModel).toBe('gpt-4o-mini');

    expect(() => CartesiaConfigSchema.parse({ mode: 'agent', agentId: '' })).toThrow();
    const agentMode = CartesiaConfigSchema.parse({ mode: 'agent', agentId: 'agent_line_123' });
    expect(agentMode.agentId).toBe('agent_line_123');
  });

  it('valida VoiceAgentTenantSchema com stsEngine inworld e cartesia', () => {
    const base = {
      id: '11111111-1111-4111-8111-111111111111',
      name: 'Agente Teste',
      vollWorkspaceId: '22222222-2222-4222-8222-222222222222',
      vollAgentVersion: 1,
      instructions: 'Você é um atendente cordial da Voll Solutions em português do Brasil.',
      greetingInstructions: 'Olá! Como posso ajudar?',
      amd: { enabled: true, mode: 'active' as const },
      stt: { enabled: true },
      bargeinLevel: 3,
      allowedCallerIds: ['+5511999999999'],
      extension: null,
      dids: [],
      active: true,
    };

    const tInworld = VoiceAgentTenantSchema.parse({
      ...base,
      stsEngine: 'inworld',
      inworldConfig: DEFAULT_INWORLD_CONFIG,
    });
    expect(tInworld.stsEngine).toBe('inworld');
    expect(tInworld.inworldConfig?.ttsModel).toBe('inworld-tts-2');

    const tCartesia = VoiceAgentTenantSchema.parse({
      ...base,
      stsEngine: 'cartesia',
      cartesiaConfig: DEFAULT_CARTESIA_CONFIG,
    });
    expect(tCartesia.stsEngine).toBe('cartesia');
    expect(tCartesia.cartesiaConfig?.mode).toBe('direct');
  });
});
