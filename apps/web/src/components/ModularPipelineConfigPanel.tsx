import { useMutation } from '@tanstack/react-query';
import { Activity, Cpu, Mic, Sparkles, Volume2 } from 'lucide-react';
import { useState } from 'react';
import {
  DEFAULT_MODULAR_PIPELINE_PRESET,
  type PipelineLlmProvider,
  type PipelineSttProvider,
  type PipelineTtsProvider,
  type VoicePipelineConfig,
} from '@voll/shared';
import { errorMessage, post } from '../lib/api';
import { Alert, Badge, Button, Checkbox, Field, Input, Select, useToast } from './ui';

type HealthLayer = { ok: boolean; provider: string; latencyMs: number; details: string };
type HealthResponse = { ok: boolean; layers: { stt: HealthLayer; llm: HealthLayer; tts: HealthLayer } };

type Props = {
  value: VoicePipelineConfig;
  tenantId?: string;
  onChange: (next: VoicePipelineConfig) => void;
};

const STT_OPTIONS: { value: PipelineSttProvider; label: string }[] = [
  { value: 'whisper_local', label: 'Whisper Local (Faster-Whisper · Open Source)' },
  { value: 'whisper_live', label: 'WhisperLiveKit Streaming (Open Source)' },
  { value: 'deepgram', label: 'Deepgram Nova-2/3 (Cloud PT-BR)' },
  { value: 'openai_compatible', label: 'OpenAI-Compatible STT (/v1/audio/transcriptions)' },
];

const LLM_OPTIONS: { value: PipelineLlmProvider; label: string }[] = [
  { value: 'openai', label: 'OpenAI (gpt-4o-mini / gpt-4.1-mini)' },
  { value: 'ollama', label: 'Ollama Local (Qwen / Llama / Gemma · Open Source)' },
  { value: 'vllm', label: 'vLLM / SGLang (Open Source GPU)' },
  { value: 'gemini', label: 'Google Gemini (OpenAI-Compatible)' },
  { value: 'groq', label: 'Groq (Ultra-baixa latência)' },
  { value: 'openai_compatible', label: 'Servidor OpenAI-Compatible Custom' },
];

const TTS_OPTIONS: { value: PipelineTtsProvider; label: string }[] = [
  { value: 'kokoro', label: 'Kokoro-82M PT-BR (Apache 2.0 · Open Source)' },
  { value: 'edge', label: 'Edge TTS Neural PT-BR (Microsoft · Grátis)' },
  { value: 'piper', label: 'Piper PT-BR ONNX (CPU Ultra-Rápido · Open Source)' },
  { value: 'elevenlabs', label: 'ElevenLabs Flash v2.5 (Cloud)' },
  { value: 'openai_compatible', label: 'OpenAI-Compatible TTS (/v1/audio/speech)' },
];

const TTS_VOICE_PRESETS: Record<PipelineTtsProvider, { id: string; label: string }[]> = {
  kokoro: [
    { id: 'pf_dora', label: 'Dora — PT-BR Feminina (pf_dora)' },
    { id: 'pm_alex', label: 'Alex — PT-BR Masculina (pm_alex)' },
  ],
  edge: [
    { id: 'pt-BR-FranciscaNeural', label: 'Francisca — PT-BR Feminina Natural (pt-BR-FranciscaNeural)' },
    { id: 'pt-BR-ThalitaMultilingualNeural', label: 'Thalita — PT-BR Feminina Expressiva (pt-BR-ThalitaMultilingualNeural)' },
    { id: 'pt-BR-AntonioNeural', label: 'Antônio — PT-BR Masculina Natural (pt-BR-AntonioNeural)' },
  ],
  piper: [
    { id: 'pt_BR-faber-medium', label: 'Faber — PT-BR Masculina (pt_BR-faber-medium)' },
    { id: 'pt_BR-edresson-low', label: 'Edresson — PT-BR Ultra-Leve (pt_BR-edresson-low)' },
  ],
  elevenlabs: [
    { id: '21m00Tcm4TlvDq8ikWAM', label: 'Rachel (Padrão)' },
    { id: 'EXAVITQu4vr4xnSDxMaL', label: 'Bella' },
  ],
  openai_compatible: [
    { id: 'pf_dora', label: 'pf_dora (Kokoro)' },
    { id: 'alloy', label: 'alloy' },
  ],
};

export function ModularPipelineConfigPanel({ value, tenantId, onChange }: Props) {
  const toast = useToast();
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);

  const healthM = useMutation({
    mutationFn: () =>
      post<HealthResponse>('/telephony/tenants/pipeline-health', {
        ...(tenantId ? { tenantId } : {}),
        pipelineConfig: value,
      }),
    onSuccess: (res) => {
      setHealth(res);
      toast(res.ok ? 'success' : 'info', res.ok ? 'Todas as 3 camadas responderam com sucesso.' : 'Uma ou mais camadas reportaram alerta.');
    },
    onError: (e) => toast('error', errorMessage(e)),
  });

  async function handleVoicePreview() {
    setPreviewLoading(true);
    try {
      const res = await fetch('/api/telephony/voice-preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          engine: value.tts.provider,
          voice: value.tts.voiceId,
          speed: value.tts.speed ?? 1.0,
          baseUrl: value.tts.baseUrl || undefined,
          text: 'Olá! Sou o assistente modular da Voll em português do Brasil. Como posso ajudar hoje?',
        }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      audio.onended = () => URL.revokeObjectURL(url);
      await audio.play();
    } catch (err) {
      toast('error', err instanceof Error ? err.message : 'Falha ao reproduzir prévia da voz.');
    } finally {
      setPreviewLoading(false);
    }
  }

  function applyExamplePreset() {
    onChange({
      ...DEFAULT_MODULAR_PIPELINE_PRESET,
      stt: { ...DEFAULT_MODULAR_PIPELINE_PRESET.stt },
      llm: { ...DEFAULT_MODULAR_PIPELINE_PRESET.llm },
      tts: { ...DEFAULT_MODULAR_PIPELINE_PRESET.tts },
    });
    toast('success', 'Preset exemplo aplicado: Whisper Local + Kokoro-82M (pf_dora) + GPT-4o mini.');
  }

  const voiceSuggestions = TTS_VOICE_PRESETS[value.tts.provider] ?? [];

  return (
    <div className="space-y-3 rounded-xl border border-indigo-200 bg-indigo-50/30 p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Badge tone="brand">Pipeline Modular · STT → LLM → TTS</Badge>
          <Badge tone="green">Open Source First</Badge>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button type="button" size="sm" variant="secondary" icon={<Sparkles className="size-3.5" />} onClick={applyExamplePreset}>
            Exemplo (Whisper + Kokoro + 4o-mini)
          </Button>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            icon={<Activity className="size-3.5" />}
            loading={healthM.isPending}
            onClick={() => healthM.mutate()}
          >
            Testar saúde das camadas
          </Button>
        </div>
      </div>

      {health && (
        <div className="grid gap-2 sm:grid-cols-3">
          {(['stt', 'llm', 'tts'] as const).map((k) => {
            const layer = health.layers[k];
            return (
              <Alert key={k} tone={layer.ok ? 'success' : 'error'}>
                <div className="text-[11px]">
                  <strong className="uppercase">{k}</strong> ({layer.provider} · {layer.latencyMs}ms): {layer.details}
                </div>
              </Alert>
            );
          })}
        </div>
      )}

      {/* Bloco 1: STT */}
      <div className="space-y-2.5 rounded-lg border border-slate-200 bg-white p-3">
        <div className="flex items-center gap-1.5 text-xs font-bold text-slate-700">
          <Mic className="size-3.5 text-indigo-600" />
          <span>1. Reconhecimento de Fala (STT)</span>
        </div>
        <div className="grid gap-2.5 sm:grid-cols-3">
          <Field label="Provedor STT" tooltip="Whisper Local e WhisperLiveKit rodam sem custo de API externa; Deepgram oferece ultra-baixa latência em nuvem.">
            {(f) => (
              <Select
                id={f.id}
                value={value.stt.provider}
                onChange={(e) =>
                  onChange({ ...value, stt: { ...value.stt, provider: e.target.value as PipelineSttProvider } })
                }
              >
                {STT_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <Field label="Modelo STT" tooltip="Ex.: small ou large-v3-turbo (Whisper) · nova-2 (Deepgram).">
            {(f) => (
              <Input
                id={f.id}
                value={value.stt.model ?? ''}
                onChange={(e) => onChange({ ...value, stt: { ...value.stt, model: e.target.value } })}
                placeholder="small"
              />
            )}
          </Field>
          <Field label="Idioma" tooltip="Padrão pt-BR para reconhecimento em português brasileiro.">
            {(f) => (
              <Input
                id={f.id}
                value={value.stt.language ?? 'pt-BR'}
                onChange={(e) => onChange({ ...value, stt: { ...value.stt, language: e.target.value } })}
                placeholder="pt-BR"
              />
            )}
          </Field>
          <Field label="URL do Serviço STT (opcional)" tooltip="Se vazio, utiliza WHISPER_URL ou endpoint padrão do provedor.">
            {(f) => (
              <Input
                id={f.id}
                value={value.stt.baseUrl ?? ''}
                onChange={(e) => onChange({ ...value, stt: { ...value.stt, baseUrl: e.target.value } })}
                placeholder="http://localhost:8080"
              />
            )}
          </Field>
          <div className="sm:col-span-2">
            <Field label="API Key STT (opcional)" tooltip="Necessária apenas para provedores cloud (ex.: Deepgram). Deixe vazio para preservar.">
              {(f) => (
                <Input
                  id={f.id}
                  type="password"
                  value={value.stt.apiKey ?? ''}
                  onChange={(e) => onChange({ ...value, stt: { ...value.stt, apiKey: e.target.value } })}
                  placeholder="Opcional para Whisper local"
                />
              )}
            </Field>
          </div>
        </div>
      </div>

      {/* Bloco 2: LLM */}
      <div className="space-y-2.5 rounded-lg border border-slate-200 bg-white p-3">
        <div className="flex items-center gap-1.5 text-xs font-bold text-slate-700">
          <Cpu className="size-3.5 text-brand-600" />
          <span>2. Modelo de Linguagem (LLM Streaming)</span>
        </div>
        <div className="grid gap-2.5 sm:grid-cols-3">
          <Field label="Provedor LLM" tooltip="Todos operam via protocolo OpenAI-compatible SSE com streaming frase-a-frase e tool calling.">
            {(f) => (
              <Select
                id={f.id}
                value={value.llm.provider}
                onChange={(e) => {
                  const nextProv = e.target.value as PipelineLlmProvider;
                  const nextModel =
                    nextProv === 'ollama'
                      ? 'qwen2.5:7b'
                      : nextProv === 'gemini'
                        ? 'gemini-2.5-flash'
                        : nextProv === 'groq'
                          ? 'llama-3.3-70b-versatile'
                          : 'gpt-4o-mini';
                  onChange({ ...value, llm: { ...value.llm, provider: nextProv, model: nextModel } });
                }}
              >
                {LLM_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <Field label="Modelo LLM" tooltip="Ex.: gpt-4o-mini, qwen2.5:7b, llama-3.3-70b-versatile.">
            {(f) => (
              <Input
                id={f.id}
                value={value.llm.model}
                onChange={(e) => onChange({ ...value, llm: { ...value.llm, model: e.target.value } })}
                placeholder="gpt-4o-mini"
              />
            )}
          </Field>
          <Field label="Max Tokens / Turno" tooltip="Respostas curtas (180–250 tokens) reduzem latência e mantêm conversa natural por voz.">
            {(f) => (
              <Input
                id={f.id}
                type="number"
                min={32}
                max={1024}
                value={value.llm.maxTokens ?? 220}
                onChange={(e) => onChange({ ...value, llm: { ...value.llm, maxTokens: Number(e.target.value) || 220 } })}
              />
            )}
          </Field>
          <Field label="URL Base LLM (opcional)" tooltip="Ex.: http://localhost:11434/v1 para Ollama ou URL do servidor vLLM.">
            {(f) => (
              <Input
                id={f.id}
                value={value.llm.baseUrl ?? ''}
                onChange={(e) => onChange({ ...value, llm: { ...value.llm, baseUrl: e.target.value } })}
                placeholder="Padrão do provedor"
              />
            )}
          </Field>
          <Field label="Temperatura (0.0–1.5)" tooltip="Valores menores (0.3–0.5) deixam o agente mais objetivo e previsível.">
            {(f) => (
              <Input
                id={f.id}
                type="number"
                step="0.1"
                min={0}
                max={1.5}
                value={value.llm.temperature ?? 0.4}
                onChange={(e) => onChange({ ...value, llm: { ...value.llm, temperature: Number(e.target.value) } })}
              />
            )}
          </Field>
          <Field label="API Key LLM (opcional)" tooltip="Se vazio, utiliza a variável de ambiente do servidor (ex.: OPENAI_API_KEY).">
            {(f) => (
              <Input
                id={f.id}
                type="password"
                value={value.llm.apiKey ?? ''}
                onChange={(e) => onChange({ ...value, llm: { ...value.llm, apiKey: e.target.value } })}
                placeholder="Usa .env do servidor se vazio"
              />
            )}
          </Field>
        </div>
      </div>

      {/* Bloco 3: TTS */}
      <div className="space-y-2.5 rounded-lg border border-slate-200 bg-white p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-bold text-slate-700">
            <Volume2 className="size-3.5 text-emerald-600" />
            <span>3. Síntese de Voz (TTS PT-BR)</span>
          </div>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            icon={<Volume2 className="size-3.5" />}
            loading={previewLoading}
            onClick={handleVoicePreview}
          >
            Ouvir prévia da voz
          </Button>
        </div>
        <div className="grid gap-2.5 sm:grid-cols-3">
          <Field label="Provedor TTS" tooltip="Kokoro-82M (Apache 2.0) e Piper rodam localmente sem custo de API externa.">
            {(f) => (
              <Select
                id={f.id}
                value={value.tts.provider}
                onChange={(e) => {
                  const nextProv = e.target.value as PipelineTtsProvider;
                  const nextVoice = TTS_VOICE_PRESETS[nextProv]?.[0]?.id || 'pf_dora';
                  onChange({ ...value, tts: { ...value.tts, provider: nextProv, voiceId: nextVoice } });
                }}
              >
                {TTS_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <Field label="Voz PT-BR" tooltip="Selecione uma voz recomendada ou digite o ID customizado.">
            {(f) => (
              <Select
                id={f.id}
                value={voiceSuggestions.some((v) => v.id === value.tts.voiceId) ? value.tts.voiceId : '__custom__'}
                onChange={(e) => {
                  if (e.target.value !== '__custom__') {
                    onChange({ ...value, tts: { ...value.tts, voiceId: e.target.value } });
                  }
                }}
              >
                {voiceSuggestions.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.label}
                  </option>
                ))}
                <option value="__custom__">Personalizada ({value.tts.voiceId})</option>
              </Select>
            )}
          </Field>
          <Field label="Velocidade (0.5–2.0)" tooltip="1.0 = velocidade natural; 1.05–1.10 deixa o ritmo telefônico mais dinâmico.">
            {(f) => (
              <Input
                id={f.id}
                type="number"
                step="0.05"
                min={0.5}
                max={2.0}
                value={value.tts.speed ?? 1.0}
                onChange={(e) => onChange({ ...value, tts: { ...value.tts, speed: Number(e.target.value) || 1.0 } })}
              />
            )}
          </Field>
          <Field label="URL do Serviço TTS (opcional)" tooltip="Padrão TTS_KOKORO_URL (http://localhost:8880).">
            {(f) => (
              <Input
                id={f.id}
                value={value.tts.baseUrl ?? ''}
                onChange={(e) => onChange({ ...value, tts: { ...value.tts, baseUrl: e.target.value } })}
                placeholder="http://localhost:8880"
              />
            )}
          </Field>
          <Field label="Silêncio VAD (ms)" tooltip="Tempo de silêncio após a fala do cliente para acionar STT (150–1500 ms).">
            {(f) => (
              <Input
                id={f.id}
                type="number"
                min={150}
                max={1500}
                value={value.vadSilenceMs ?? 320}
                onChange={(e) => onChange({ ...value, vadSilenceMs: Number(e.target.value) || 320 })}
              />
            )}
          </Field>
          <div className="flex items-end pb-1">
            <Checkbox
              checked={value.bargeInEnabled !== false}
              onChange={(e) => onChange({ ...value, bargeInEnabled: e.target.checked })}
              label="Barge-in imediato (< 300ms)"
            />
          </div>
        </div>
      </div>
    </div>
  );
}
