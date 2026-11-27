import { useMutation } from '@tanstack/react-query';
import { Activity, Headphones, KeyRound, Volume2 } from 'lucide-react';
import { useState } from 'react';
import { CARTESIA_STT_MODELS, CARTESIA_TTS_MODELS, PIPELINE_LLM_PROVIDERS } from '@voll/shared';
import { errorMessage, post } from '../lib/api';
import type { CartesiaConfigUi } from '../pages/telephony/types';
import { Alert, Badge, Button, Field, Input, Select, useToast } from './ui';

type HealthCheckItem = { ok: boolean; latencyMs?: number; details: string };
type HealthResponse = {
  ok: boolean;
  stsEngine?: string;
  latencyMs?: number;
  errorCode?: string;
  checks?: Record<string, HealthCheckItem>;
};

type Props = {
  value: CartesiaConfigUi;
  tenantId?: string;
  onChange: (next: CartesiaConfigUi) => void;
};

const LLM_PROVIDER_LABELS: Record<(typeof PIPELINE_LLM_PROVIDERS)[number], string> = {
  openai: 'OpenAI',
  gemini: 'Google Gemini',
  groq: 'Groq',
  ollama: 'Ollama Local',
  vllm: 'vLLM / SGLang',
  openai_compatible: 'OpenAI-Compatible',
};

const EMOTION_OPTIONS = [
  { id: 'neutral', label: 'Neutra (Padrão)' },
  { id: 'content', label: 'Cordial / Positiva' },
  { id: 'calm', label: 'Calma / Acolhedora' },
  { id: 'excited', label: 'Entusiasmada' },
];

export function CartesiaConfigPanel({ value, tenantId, onChange }: Props) {
  const toast = useToast();
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);

  const healthM = useMutation({
    mutationFn: () =>
      post<HealthResponse>('/telephony/tenants/provider-health', {
        ...(tenantId ? { tenantId } : {}),
        stsEngine: 'cartesia',
        cartesiaConfig: value,
      }),
    onSuccess: (res) => {
      setHealth(res);
      toast(
        res.ok ? 'success' : 'error',
        res.ok ? 'Conectividade Cartesia validada com sucesso.' : `Falha na validação Cartesia (${res.errorCode || 'erro'}).`,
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
          engine: 'cartesia',
          tenantId,
          voice: value.voiceId,
          model: value.ttsModel || 'sonic-3.6',
          language: value.language === 'auto' ? 'pt' : value.language || 'pt',
          apiVersion: value.apiVersion || '2026-08-14',
          apiKey: value.apiKey || undefined,
          text: 'Olá! Eu sou a voz Cartesia Sonic da Voll em português do Brasil. Como posso ajudar hoje?',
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
      toast('error', err instanceof Error ? err.message : 'Falha ao reproduzir prévia Cartesia.');
    } finally {
      setPreviewLoading(false);
    }
  }

  return (
    <div className="space-y-3 rounded-xl border border-violet-200 bg-violet-50/40 p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone="brand">
            <Headphones className="mr-1 inline size-3" aria-hidden />
            Cartesia · {value.mode === 'agent' ? 'Agente Gerenciado (Line)' : 'Direto (Ink + Sonic)'}
          </Badge>
          {value.hasApiKey && (
            <Badge tone="green">
              <KeyRound className="mr-1 inline size-3" aria-hidden />
              Chave Cartesia ({value.apiKeyMasked || '••••'})
            </Badge>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {value.mode === 'direct' && (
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
          )}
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
          label="Modo de Operação Cartesia"
          tooltip="Configuração Direta executa reconhecimento (Ink), modelo conversacional e síntese (Sonic) com as diretrizes deste formulário. Agente Gerenciado conecta a um agente já criado na sua conta Cartesia pelo ID."
        >
          {(f) => (
            <Select
              id={f.id}
              value={value.mode}
              onChange={(e) => onChange({ ...value, mode: e.target.value as 'direct' | 'agent' })}
            >
              <option value="direct">Configuração Direta na Plataforma (Ink + Sonic)</option>
              <option value="agent">Agente Gerenciado na Cartesia (ID do Agente)</option>
            </Select>
          )}
        </Field>

        <Field
          label="Credencial Cartesia (opcional)"
          tooltip="Chave da sua conta Cartesia exclusiva deste agente. Deixe em branco para usar CARTESIA_API_KEY do ambiente. Chaves salvas permanecem ocultas."
        >
          {(f) => (
            <Input
              id={f.id}
              type="password"
              autoComplete="new-password"
              value={value.apiKey ?? ''}
              onChange={(e) => onChange({ ...value, apiKey: e.target.value })}
              placeholder={value.hasApiKey ? `Configurada (${value.apiKeyMasked || '••••'}) — digite para substituir` : 'Usando CARTESIA_API_KEY do servidor'}
            />
          )}
        </Field>

        <Field
          label="Versão de Protocolo Cartesia"
          tooltip="Cabeçalho Cartesia-Version enviado ao provedor. Padrão recomendado: 2026-08-14."
        >
          {(f) => (
            <Input
              id={f.id}
              value={value.apiVersion}
              onChange={(e) => onChange({ ...value, apiVersion: e.target.value })}
              placeholder="2026-08-14"
            />
          )}
        </Field>
      </div>

      {value.mode === 'agent' ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field
            label="ID do Agente Gerenciado Cartesia"
            tooltip="Identificador único do agente publicado no painel da Cartesia Line."
          >
            {(f) => (
              <Input
                id={f.id}
                value={value.agentId ?? ''}
                onChange={(e) => onChange({ ...value, agentId: e.target.value })}
                placeholder="agent_01j..."
              />
            )}
          </Field>
          <Field
            label="Idioma Principal"
            tooltip="Idioma principal informado nos metadados da sessão do agente."
          >
            {(f) => (
              <Select
                id={f.id}
                value={value.language}
                onChange={(e) => onChange({ ...value, language: e.target.value as CartesiaConfigUi['language'] })}
              >
                <option value="pt">Português (PT-BR)</option>
                <option value="en">Inglês</option>
                <option value="es">Espanhol</option>
                <option value="auto">Automático</option>
              </Select>
            )}
          </Field>
        </div>
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Field
              label="ID da Voz Cartesia"
              tooltip="Identificador da voz na biblioteca Cartesia Sonic ou voz clonada da sua conta."
            >
              {(f) => (
                <Input
                  id={f.id}
                  value={value.voiceId}
                  onChange={(e) => onChange({ ...value, voiceId: e.target.value })}
                  placeholder="db6b0ed5-d5d3-463d-ae85-518a07d3c2b4"
                />
              )}
            </Field>

            <Field
              label="Modelo de Síntese (Sonic)"
              tooltip="sonic-3.6 oferece menor latência (<90ms) e entonação natural em português."
            >
              {(f) => (
                <Select
                  id={f.id}
                  value={value.ttsModel}
                  onChange={(e) => onChange({ ...value, ttsModel: e.target.value as CartesiaConfigUi['ttsModel'] })}
                >
                  {CARTESIA_TTS_MODELS.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </Select>
              )}
            </Field>

            <Field
              label="Velocidade"
              tooltip="Ajuste de ritmo da síntese entre 0.5x e 1.5x. Padrão: 1.0."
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
              label="Expressividade / Tom"
              tooltip="Estilo emocional aplicado pelo modelo Sonic durante a fala."
            >
              {(f) => (
                <Select
                  id={f.id}
                  value={value.emotion || 'neutral'}
                  onChange={(e) => onChange({ ...value, emotion: e.target.value })}
                >
                  {EMOTION_OPTIONS.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Field
              label="Reconhecimento (Ink STT)"
              tooltip="ink-whisper suporta PT-BR (~3x mais econômico); ink-2 suporta EN/ES/FR/HI/JA com detecção nativa de turno."
            >
              {(f) => (
                <Select
                  id={f.id}
                  value={value.sttModel}
                  onChange={(e) => onChange({ ...value, sttModel: e.target.value as CartesiaConfigUi['sttModel'] })}
                >
                  {CARTESIA_STT_MODELS.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </Select>
              )}
            </Field>

            <Field
              label="Idioma"
              tooltip="Idioma esperado no reconhecimento de fala e síntese."
            >
              {(f) => (
                <Select
                  id={f.id}
                  value={value.language}
                  onChange={(e) => onChange({ ...value, language: e.target.value as CartesiaConfigUi['language'] })}
                >
                  <option value="pt">Português (PT-BR)</option>
                  <option value="en">Inglês</option>
                  <option value="es">Espanhol</option>
                  <option value="auto">Automático</option>
                </Select>
              )}
            </Field>

            <Field
              label="Provedor LLM"
              tooltip="Provedor de modelo conversacional responsável pelas respostas e ações no modo direto."
            >
              {(f) => (
                <Select
                  id={f.id}
                  value={value.llmProvider}
                  onChange={(e) => onChange({ ...value, llmProvider: e.target.value as CartesiaConfigUi['llmProvider'] })}
                >
                  {PIPELINE_LLM_PROVIDERS.map((p) => (
                    <option key={p} value={p}>
                      {LLM_PROVIDER_LABELS[p]}
                    </option>
                  ))}
                </Select>
              )}
            </Field>

            <Field
              label="Modelo LLM"
              tooltip="Nome do modelo conversacional usado pelo provedor escolhido (ex.: gpt-4o-mini, qwen2.5:7b)."
            >
              {(f) => (
                <Input
                  id={f.id}
                  value={value.llmModel}
                  onChange={(e) => onChange({ ...value, llmModel: e.target.value })}
                  placeholder="gpt-4o-mini"
                />
              )}
            </Field>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <Field
              label="Credencial do LLM (opcional)"
              tooltip="Chave do provedor LLM quando diferente da credencial global configurada no ambiente."
            >
              {(f) => (
                <Input
                  id={f.id}
                  type="password"
                  autoComplete="new-password"
                  value={value.llmApiKey ?? ''}
                  onChange={(e) => onChange({ ...value, llmApiKey: e.target.value })}
                  placeholder={value.hasLlmApiKey ? `Configurada (${value.llmApiKeyMasked || '••••'}) — digite para substituir` : 'Usando credencial global do provedor LLM'}
                />
              )}
            </Field>

            <Field
              label="Endereço Base do LLM (opcional)"
              tooltip="Informe apenas para servidores próprios ou customizados (ex.: http://localhost:11434/v1)."
            >
              {(f) => (
                <Input
                  id={f.id}
                  value={value.llmBaseUrl ?? ''}
                  onChange={(e) => onChange({ ...value, llmBaseUrl: e.target.value })}
                  placeholder="Padrão do provedor selecionado"
                />
              )}
            </Field>
          </div>
        </>
      )}

      {health && (
        <Alert tone={health.ok ? 'info' : 'error'} title={health.ok ? `Cartesia pronta (${health.latencyMs ?? 0}ms)` : `Falha Cartesia (${health.errorCode || 'erro'})`}>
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
