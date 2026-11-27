import { describe, expect, it } from 'vitest';
import {
  DEFAULT_GEMINI_LIVE_CONFIG,
  GEMINI_LIVE_MODELS,
  GEMINI_LIVE_VOICES,
  GEMINI_THINKING_LEVELS,
  GeminiLiveConfigSchema,
  STS_ENGINES,
  STS_ENGINE_LABEL,
  VoiceAgentTenantSchema,
} from '@voll/shared';

describe('Google Gemini Live (Native Audio) — Contratos Compartilhados', () => {
  it('expõe gemini_live em STS_ENGINES com modelos e vozes esperados', () => {
    expect(STS_ENGINES).toContain('gemini_live');
    expect(STS_ENGINE_LABEL.gemini_live).toContain('Gemini Live');
    expect(GEMINI_LIVE_MODELS[0]).toBe('gemini-3.1-flash-live-preview');
    expect(GEMINI_LIVE_MODELS).toContain('gemini-2.5-flash-native-audio-preview-12-2025');
    expect(GEMINI_LIVE_VOICES).toContain('Aoede');
    expect(GEMINI_THINKING_LEVELS).toEqual(['minimal', 'low', 'medium', 'high']);
  });

  it('valida GeminiLiveConfigSchema com defaults seguros para telefonia', () => {
    const parsed = GeminiLiveConfigSchema.parse(DEFAULT_GEMINI_LIVE_CONFIG);
    expect(parsed.model).toBe('gemini-3.1-flash-live-preview');
    expect(parsed.voiceName).toBe('Aoede');
    expect(parsed.thinkingLevel).toBe('minimal');
    expect(parsed.temperature).toBe(0.7);
    expect(parsed.googleSearch).toBe(false);

    expect(() => GeminiLiveConfigSchema.parse({ temperature: 3 })).toThrow();
    expect(() => GeminiLiveConfigSchema.parse({ model: 'gemini-inexistente' })).toThrow();
  });

  it('valida VoiceAgentTenantSchema com stsEngine gemini_live', () => {
    const t = VoiceAgentTenantSchema.parse({
      id: '11111111-1111-4111-8111-111111111111',
      name: 'Agente Google Gemini Live',
      vollWorkspaceId: '22222222-2222-4222-8222-222222222222',
      vollAgentVersion: 1,
      stsEngine: 'gemini_live',
      geminiLiveConfig: DEFAULT_GEMINI_LIVE_CONFIG,
      instructions: 'Você é um assistente virtual cordial da Voll Solutions em português do Brasil.',
      greetingInstructions: 'Olá! Como posso ajudar você hoje?',
      amd: { enabled: true, mode: 'active' },
      stt: { enabled: true },
      bargeinLevel: 3,
      allowedCallerIds: ['+5511999999999'],
      extension: null,
      dids: [],
      active: true,
    });

    expect(t.stsEngine).toBe('gemini_live');
    expect(t.geminiLiveConfig?.model).toBe('gemini-3.1-flash-live-preview');
    expect(t.geminiLiveConfig?.voiceName).toBe('Aoede');
  });
});
