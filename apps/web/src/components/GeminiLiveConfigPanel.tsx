import { useMutation } from '@tanstack/react-query';
import { Activity, KeyRound, Sparkles, Volume2 } from 'lucide-react';
import { useState } from 'react';
import { GEMINI_LIVE_MODELS, GEMINI_LIVE_VOICES, GEMINI_THINKING_LEVELS } from '@voll/shared';
import { errorMessage, post } from '../lib/api';
import type { GeminiLiveConfigUi } from '../pages/telephony/types';
import { Alert, Badge, Button, Checkbox, Field, Input, Select, useToast } from './ui';

type HealthCheckItem = { ok: boolean; latencyMs?: number; details: string };
type HealthResponse = {
  ok: boolean;
  stsEngine?: string;
  latencyMs?: number;
  errorCode?: string;
  checks?: Record<string, HealthCheckItem>;
};

type Props = {
  value: GeminiLiveConfigUi;
  tenantId?: string;
  onChange: (next: GeminiLiveConfigUi) => void;
};

const MODEL_LABELS: Record<(typeof GEMINI_LIVE_MODELS)[number], string> = {
  'gemini-3.1-flash-live-preview': 'Gemini 3.1 Flash Live (Mais Novo · Recomendado)',
  'gemini-2.5-flash-native-audio-preview-12-2025': 'Gemini 2.5 Flash Native Audio (Estável)',
};

const VOICE_HINTS: Record<(typeof GEMINI_LIVE_VOICES)[number], string> = {
  Aoede: 'Aoede (Feminina · Natural e Expressiva)',
  Kore: 'Kore (Feminina · Clara e Profissional)',
  Leda: 'Leda (Feminina · Jovem e Acolhedora)',
  Zephyr: 'Zephyr (Feminina · Leve e Fluida)',
  Puck: 'Puck (Masculina · Ágil e Conversacional)',
  Charon: 'Charon (Masculina · Firme e Grave)',
  Fenrir: 'Fenrir (Masculina · Dinâmica)',
  Orus: 'Orus (Masculina · Neutra e Executiva)',
};

export function GeminiLiveConfigPanel({ value, tenantId, onChange }: Props) {
  const toast = useToast();
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);

  const healthM = useMutation({
    mutationFn: () =>
      post<HealthResponse>('/telephony/tenants/provider-health', {
        ...(tenantId ? { tenantId } : {}),
        stsEngine: 'gemini_live',
        geminiLiveConfig: value,
      }),
    onSuccess: (res) => {
      setHealth(res);
      toast(
        res.ok ? 'success' : 'error',
        res.ok ? 'Conectividade Google Gemini Live validada com sucesso.' : `Falha na validação Gemini Live (${res.errorCode || 'erro'}).`,
      );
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
          engine: 'gemini_live',
          tenantId,
          voice: value.voiceName || 'Aoede',
          model: value.model || 'gemini-3.1-flash-live-preview',
          apiKey: value.apiKey || undefined,
          text: 'Olá! Eu sou o agente Google Gemini Live da Voll em português do Brasil. Como posso ajudar hoje?',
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
      toast('error', err instanceof Error ? err.message : 'Falha ao reproduzir prévia Gemini Live.');
    } finally {
      setPreviewLoading(false);
    }
  }

  return (
    <div className="space-y-3 rounded-xl border border-indigo-200 bg-indigo-50/40 p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Badge tone="brand">
            <Sparkles className="mr-1 inline size-3" aria-hidden />
            Google Gemini Live · Native Audio
          </Badge>
          {value.hasApiKey && (
            <Badge tone="green">
              <KeyRound className="mr-1 inline size-3" aria-hidden />
              Chave própria ({value.apiKeyMasked || '••••'})
            </Badge>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            icon={<Volume2 className="size-3.5" aria-hidden />}
            loading={previewLoading}
            onClick={handleVoicePreview}
          >
            Ouvir prévia
          </Button>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            icon={<Activity className="size-3.5" aria-hidden />}
            loading={healthM.isPending}
            onClick={() => healthM.mutate()}
          >
            Testar conectividade
          </Button>
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <Field
          label="Modelo Gemini Live"
          tooltip="Gemini 3.1 Flash Live é o modelo nativo de áudio mais recente do Google (menor latência, function calling e Google Search)."
        >
          {(f) => (
            <Select
              id={f.id}
              value={value.model}
              onChange={(e) => onChange({ ...value, model: e.target.value as GeminiLiveConfigUi['model'] })}
            >
              {GEMINI_LIVE_MODELS.map((m) => (
                <option key={m} value={m}>
                  {MODEL_LABELS[m]}
                </option>
              ))}
            </Select>
          )}
        </Field>

        <Field
          label="Voz Nativa"
          tooltip="Voz pré-treinada nativa da Gemini Live API com prosódia multilíngue em português do Brasil."
        >
          {(f) => (
            <Select
              id={f.id}
              value={value.voiceName}
              onChange={(e) => onChange({ ...value, voiceName: e.target.value as GeminiLiveConfigUi['voiceName'] })}
            >
              {GEMINI_LIVE_VOICES.map((v) => (
                <option key={v} value={v}>
                  {VOICE_HINTS[v]}
                </option>
              ))}
            </Select>
          )}
        </Field>

        <Field
          label="Nível de Raciocínio"
          tooltip="Use 'minimal' para menor latência em voz (recomendado em telefonia) ou níveis maiores para fluxos analíticos complexos."
        >
          {(f) => (
            <Select
              id={f.id}
              value={value.thinkingLevel}
              onChange={(e) => onChange({ ...value, thinkingLevel: e.target.value as GeminiLiveConfigUi['thinkingLevel'] })}
            >
              {GEMINI_THINKING_LEVELS.map((lvl) => (
                <option key={lvl} value={lvl}>
                  {lvl === 'minimal' ? 'minimal (Menor Latência)' : lvl}
                </option>
              ))}
            </Select>
          )}
        </Field>

        <Field
          label="Temperatura"
          tooltip="Controla a espontaneidade das respostas (0.0 mais determinística; 0.7 padrão conversacional)."
        >
          {(f) => (
            <Input
              id={f.id}
              type="number"
              min={0}
              max={2}
              step={0.1}
              value={value.temperature}
              onChange={(e) => onChange({ ...value, temperature: Number(e.target.value) })}
            />
          )}
        </Field>

        <Field
          label="Prefix Padding VAD (ms)"
          tooltip="Audio capturado antes da detecção de início de fala (0 a 1000 ms). Padrão: 160 ms."
        >
          {(f) => (
            <Input
              id={f.id}
              type="number"
              min={0}
              max={1000}
              step={20}
              value={value.prefixPaddingMs}
              onChange={(e) => onChange({ ...value, prefixPaddingMs: Number(e.target.value) || 160 })}
            />
          )}
        </Field>

        <Field
          label="Silêncio de Fim de Turno (ms)"
          tooltip="Silêncio contínuo para considerar que o cliente concluiu a frase (100 a 2000 ms). Padrão: 350 ms."
        >
          {(f) => (
            <Input
              id={f.id}
              type="number"
              min={100}
              max={2000}
              step={50}
              value={value.silenceDurationMs}
              onChange={(e) => onChange({ ...value, silenceDurationMs: Number(e.target.value) || 350 })}
            />
          )}
        </Field>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <Field
          label="Credencial Google Gemini (opcional)"
          tooltip="Chave do Google AI Studio para este agente. Deixe em branco para usar GEMINI_API_KEY global do servidor. Chaves salvas permanecem ocultas."
        >
          {(f) => (
            <Input
              id={f.id}
              type="password"
              autoComplete="new-password"
              value={value.apiKey ?? ''}
              onChange={(e) => onChange({ ...value, apiKey: e.target.value })}
              placeholder={value.hasApiKey ? `Configurada (${value.apiKeyMasked || '••••'}) — digite para substituir` : 'Usando GEMINI_API_KEY do servidor'}
            />
          )}
        </Field>

        <div className="flex items-end pb-1.5">
          <Checkbox
            label="Habilitar Google Search Grounding em tempo real"
            checked={Boolean(value.googleSearch)}
            onChange={(e) => onChange({ ...value, googleSearch: e.target.checked })}
          />
        </div>
      </div>

      {health && (
        <Alert tone={health.ok ? 'info' : 'error'} title={health.ok ? `Google Gemini Live pronto (${health.latencyMs ?? 0}ms)` : `Falha Gemini Live (${health.errorCode || 'erro'})`}>
          <div className="grid gap-1 sm:grid-cols-2 text-xs">
            {Object.entries(health.checks || {}).map(([k, item]) => (
              <div key={k} className="flex items-center gap-1.5">
                <Badge tone={item.ok ? 'green' : 'red'}>{item.ok ? 'OK' : 'Falha'}</Badge>
                <span className="truncate">{item.details}</span>
              </div>
            ))}
          </div>
        </Alert>
      )}
    </div>
  );
}
