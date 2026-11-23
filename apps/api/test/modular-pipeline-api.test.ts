import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MODULAR_AGENT_ID,
  DEFAULT_MODULAR_PIPELINE_PRESET,
  DEFAULT_MODULAR_PIPELINE_PRESET_ID,
  STS_ENGINES,
  STS_ENGINE_LABEL,
  VoicePipelineConfigSchema,
} from '@voll/shared';

describe('Pipeline Modular de Voz — Contratos Compartilhados (011-modular-voice-pipeline)', () => {
  it('expõe engine pipeline em STS_ENGINES e preset padrão Whisper + Kokoro-82M + GPT-4o mini', () => {
    expect(STS_ENGINES).toContain('pipeline');
    expect(STS_ENGINE_LABEL.pipeline).toContain('Pipeline Modular');
    expect(DEFAULT_MODULAR_AGENT_ID).toBe('pipeline-whisper-kokoro-4omini');
    expect(DEFAULT_MODULAR_PIPELINE_PRESET_ID).toBe('whisper_local+gpt-4o-mini+kokoro_82m');

    const parsed = VoicePipelineConfigSchema.parse(DEFAULT_MODULAR_PIPELINE_PRESET);
    expect(parsed.stt.provider).toBe('whisper_local');
    expect(parsed.llm.provider).toBe('openai');
    expect(parsed.llm.model).toBe('gpt-4o-mini');
    expect(parsed.tts.provider).toBe('kokoro');
    expect(parsed.tts.voiceId).toBe('pf_dora');
    expect(parsed.bargeInEnabled).toBe(true);
    expect(parsed.vadSilenceMs).toBe(320);
  });

  it('valida limites de temperatura, maxTokens, velocidade TTS e vadSilenceMs', () => {
    const validCustom = VoicePipelineConfigSchema.parse({
      stt: { provider: 'deepgram', model: 'nova-2', language: 'pt-BR' },
      llm: { provider: 'ollama', baseUrl: 'http://localhost:11434/v1', model: 'qwen2.5:7b', temperature: 0.3, maxTokens: 200 },
      tts: { provider: 'piper', voiceId: 'pt_BR-faber-medium', speed: 1.1 },
      bargeInEnabled: true,
      sentenceMinChars: 16,
      vadSilenceMs: 280,
    });
    expect(validCustom.llm.provider).toBe('ollama');
    expect(validCustom.tts.provider).toBe('piper');

    expect(() =>
      VoicePipelineConfigSchema.parse({
        llm: { provider: 'openai', model: 'gpt-4o-mini', temperature: 3.0 },
      }),
    ).toThrow();

    expect(() =>
      VoicePipelineConfigSchema.parse({
        tts: { provider: 'kokoro', voiceId: 'pf_dora', speed: 4.0 },
      }),
    ).toThrow();

    expect(() =>
      VoicePipelineConfigSchema.parse({
        vadSilenceMs: 50,
      }),
    ).toThrow();
  });
});
