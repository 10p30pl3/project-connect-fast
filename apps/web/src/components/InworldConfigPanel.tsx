import { useMutation } from '@tanstack/react-query';
import { Activity, Globe, KeyRound, Volume2 } from 'lucide-react';
import { useState } from 'react';
import { INWORLD_TTS_MODELS } from '@voll/shared';
import { errorMessage, post } from '../lib/api';
import type { InworldConfigUi } from '../pages/telephony/types';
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
  value: InworldConfigUi;
  tenantId?: string;
  onChange: (next: InworldConfigUi) => void;
};

const INWORLD_MODELS = [
  { id: 'openai/gpt-4o-mini', label: 'OpenAI GPT-4o mini (Router Inworld)' },
  { id: 'openai/gpt-4.1-mini', label: 'OpenAI GPT-4.1 mini (Router Inworld)' },
  { id: 'google/gemini-2.5-flash', label: 'Gemini 2.5 Flash (Router Inworld)' },
];

const INWORLD_VOICES = ['Heitor', 'Maitê', 'Clive', 'Sarah', 'Hades', 'Ashley', 'Dennis'];

export function InworldConfigPanel({ value, tenantId, onChange }: Props) {
  const toast = useToast();
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);

  const healthM = useMutation({
    mutationFn: () =>
      post<HealthResponse>('/telephony/tenants/provider-health', {
        ...(tenantId ? { tenantId } : {}),
        stsEngine: 'inworld',
        inworldConfig: value,
      }),
    onSuccess: (res) => {
      setHealth(res);
      toast(
        res.ok ? 'success' : 'error',
        res.ok ? 'Conectividade Inworld STS validada com sucesso.' : `Falha na validação Inworld (${res.errorCode || 'erro'}).`,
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
          engine: 'inworld',
          tenantId,
          voice: value.voiceId || 'Heitor',
          model: value.ttsModel || 'inworld-tts-2',
          speed: value.speed ?? 1.0,
          apiKey: value.apiKey || undefined,
          text: 'Olá! Eu sou o agente Inworld em tempo real da Voll. Como posso ajudar hoje?',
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
      toast('error', err instanceof Error ? err.message : 'Falha ao reproduzir prévia Inworld.');
    } finally {
      setPreviewLoading(false);
    }
  }

  return (
    <div className="space-y-3 rounded-xl border border-sky-200 bg-sky-50/40 p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Badge tone="brand">
            <Globe className="mr-1 inline size-3" aria-hidden />
            Inworld STS · Realtime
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
          label="Modelo Conversacional"
          tooltip="Modelo de raciocínio selecionado no Realtime Router da Inworld para conduzir a conversa."
        >
          {(f) => (
            <Select
              id={f.id}
              value={INWORLD_MODELS.some((m) => m.id === value.model) ? value.model : 'custom'}
              onChange={(e) => {
                if (e.target.value !== 'custom') onChange({ ...value, model: e.target.value });
              }}
            >
              {INWORLD_MODELS.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
              {!INWORLD_MODELS.some((m) => m.id === value.model) && (
                <option value="custom">{value.model}</option>
              )}
            </Select>
          )}
        </Field>

        <Field
          label="Voz Inworld"
          tooltip="Identificador da voz usada na síntese em tempo real (catálogo Inworld ou voz customizada da conta)."
        >
          {(f) => (
            <Input
              id={f.id}
              list="inworld-voices-datalist"
              value={value.voiceId}
              onChange={(e) => onChange({ ...value, voiceId: e.target.value })}
              placeholder="Clive"
            />
          )}
        </Field>
        <datalist id="inworld-voices-datalist">
          {INWORLD_VOICES.map((v) => (
            <option key={v} value={v} />
          ))}
        </datalist>

        <Field
          label="Modelo de Síntese (TTS)"
          tooltip="Motor de voz da Inworld. inworld-tts-2 oferece menor latência e maior expressividade em PT-BR."
        >
          {(f) => (
            <Select
              id={f.id}
              value={value.ttsModel}
              onChange={(e) => onChange({ ...value, ttsModel: e.target.value as InworldConfigUi['ttsModel'] })}
            >
              {INWORLD_TTS_MODELS.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </Select>
          )}
        </Field>

        <Field
          label="Velocidade da Fala"
          tooltip="Multiplicador de ritmo da voz entre 0.5x (mais pausada) e 1.5x (mais ágil). Padrão: 1.0."
        >
          {(f) => (
            <Input
              id={f.id}
              type="number"
              min={0.5}
              max={1.5}
              step={0.05}
              value={value.speed}
              onChange={(e) => onChange({ ...value, speed: Number(e.target.value) || 1.0 })}
            />
          )}
        </Field>

        <Field
          label="Detecção de Turno (VAD)"
          tooltip="semantic_vad detecta conclusão natural de frase pelo contexto; server_vad usa silêncio por energia."
        >
          {(f) => (
            <Select
              id={f.id}
              value={value.vadType}
              onChange={(e) => onChange({ ...value, vadType: e.target.value as InworldConfigUi['vadType'] })}
            >
              <option value="semantic_vad">VAD Semântico (Natural)</option>
              <option value="server_vad">VAD por Energia</option>
            </Select>
          )}
        </Field>

        <Field
          label="Sensibilidade Semântica"
          tooltip="Define a rapidez com que o agente responde após o fim da fala do cliente no modo semantic_vad."
        >
          {(f) => (
            <Select
              id={f.id}
              value={value.vadEagerness}
              onChange={(e) => onChange({ ...value, vadEagerness: e.target.value as InworldConfigUi['vadEagerness'] })}
            >
              <option value="low">Baixa (aguarda mais)</option>
              <option value="medium">Equilibrada (padrão)</option>
              <option value="high">Alta (resposta rápida)</option>
              <option value="auto">Automática</option>
            </Select>
          )}
        </Field>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <Field
          label="Credencial Inworld (opcional)"
          tooltip="Chave de acesso própria deste agente. Deixe em branco para usar a credencial global INWORLD_API_KEY do ambiente. Chaves salvas permanecem ocultas."
        >
          {(f) => (
            <Input
              id={f.id}
              type="password"
              autoComplete="new-password"
              value={value.apiKey ?? ''}
              onChange={(e) => onChange({ ...value, apiKey: e.target.value })}
              placeholder={value.hasApiKey ? `Configurada (${value.apiKeyMasked || '••••'}) — digite para substituir` : 'Usando INWORLD_API_KEY do servidor'}
            />
          )}
        </Field>

        <div className="flex items-end pb-1.5">
          <Checkbox
            label="Permitir interrupção imediata (barge-in)"
            checked={value.interruptResponse !== false}
            onChange={(e) => onChange({ ...value, interruptResponse: e.target.checked })}
          />
        </div>
      </div>

      {health && (
        <Alert tone={health.ok ? 'info' : 'error'} title={health.ok ? `Inworld STS pronto (${health.latencyMs ?? 0}ms)` : `Falha Inworld (${health.errorCode || 'erro'})`}>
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
