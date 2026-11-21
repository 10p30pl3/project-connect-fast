import { useState, type ChangeEvent, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { CheckCircle2, PhoneCall, Sparkles, Upload } from 'lucide-react';
import { pmeApi, errorMessage } from '../lib/api';
import { Alert, Badge, Button, Card, Field, InfoTooltip, Input, useToast } from './ui';

type TemplateId = 'CONFIRM_APPOINTMENT' | 'QUALIFY_LEAD' | 'FRIENDLY_COLLECTION' | 'REACTIVATE_BASE';
type SpeedProfile = 'CALM' | 'BALANCED' | 'FAST';

interface ParsedContact {
  name: string;
  phone: string;
  variables?: Record<string, string>;
}

function parseSimpleCsv(text: string): ParsedContact[] {
  const lines = text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return [];

  const delimiter = lines[0].includes(';') ? ';' : ',';
  const rows = lines.map((l) => l.split(delimiter).map((c) => c.trim().replace(/^"|"$/g, '')));
  const firstLower = rows[0].map((c) => c.toLowerCase());
  const hasHeader =
    firstLower.some((c) => c.includes('nome') || c.includes('name')) ||
    firstLower.some((c) => c.includes('tel') || c.includes('fone') || c.includes('phone') || c.includes('cel'));

  const headers = hasHeader ? firstLower : ['nome', 'telefone'];
  const dataRows = hasHeader ? rows.slice(1) : rows;
  const nameIdx = Math.max(
    0,
    headers.findIndex((h) => h.includes('nome') || h.includes('name')),
  );
  const phoneIdx = headers.findIndex(
    (h) => h.includes('tel') || h.includes('fone') || h.includes('phone') || h.includes('cel') || h.includes('whats'),
  );
  const resolvedPhoneIdx = phoneIdx >= 0 ? phoneIdx : 1;

  return dataRows
    .map((cols) => {
      const name = cols[nameIdx] || 'Contato';
      const phone = cols[resolvedPhoneIdx] || '';
      const variables: Record<string, string> = {};
      headers.forEach((h, idx) => {
        if (idx !== nameIdx && idx !== resolvedPhoneIdx && cols[idx]) {
          variables[h] = cols[idx];
        }
      });
      return { name, phone, variables: Object.keys(variables).length ? variables : undefined };
    })
    .filter((r) => Boolean(r.phone));
}

export function PmeQuickStartWizard({ onSwitchToFullWizard }: { onSwitchToFullWizard?: () => void }) {
  const navigate = useNavigate();
  const toast = useToast();

  const { data, isLoading } = useQuery({
    queryKey: ['pme-templates'],
    queryFn: () => pmeApi.getTemplates(),
  });

  const [templateId, setTemplateId] = useState<TemplateId>('CONFIRM_APPOINTMENT');
  const [companyName, setCompanyName] = useState('');
  const [offerDetails, setOfferDetails] = useState('');
  const [operatingHoursLabel, setOperatingHoursLabel] = useState('Seg a Sex 08h-20h, Sáb 08h-14h');
  const [speedProfile, setSpeedProfile] = useState<SpeedProfile>('BALANCED');
  const [outboundWebhookUrl, setOutboundWebhookUrl] = useState('');
  const [allowSpeedToLead24h, setAllowSpeedToLead24h] = useState(false);
  const [contacts, setContacts] = useState<ParsedContact[]>([]);
  const [csvFileName, setCsvFileName] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleCsvUpload = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setCsvFileName(file.name);
    const content = await file.text();
    const parsed = parseSimpleCsv(content);
    setContacts(parsed);
    if (parsed.length === 0) {
      setError('Nenhum contato encontrado no CSV. Inclua colunas "nome" e "telefone".');
    } else {
      setError(null);
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!companyName.trim() || !offerDetails.trim()) {
      setError('Preencha o Nome da Empresa e a Oferta/Objetivo.');
      return;
    }
    if (contacts.length === 0) {
      setError('Suba um arquivo CSV com pelo menos 1 contato.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await pmeApi.quickStartCampaign({
        templateId,
        companyName: companyName.trim(),
        offerDetails: offerDetails.trim(),
        operatingHoursLabel: operatingHoursLabel.trim(),
        speedProfile,
        allowSpeedToLead24h,
        outboundWebhookUrl: outboundWebhookUrl.trim() || undefined,
        contacts,
      });
      toast(
        'success',
        `Campanha pronta com ${res.validContactsCount} contato(s) válidos na Linha Telefônica inclusa!`,
      );
      navigate(`/campanhas/${res.campaignId}`);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSubmitting(false);
    }
  };

  const templates = data?.templates ?? [];

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <Card
        title="1. Escolha o Modelo Pronto"
        actions={
          <div className="flex items-center gap-2">
            <Badge tone={data?.defaultTrunkReady ? 'green' : 'amber'}>
              <PhoneCall className="mr-1 h-3 w-3" />
              {data?.defaultTrunkReady ? 'Linha Telefônica: Pronto para ligar' : 'Linha Telefônica inclusa'}
            </Badge>
            <InfoTooltip content="Selecione um dos 4 modelos prontos para PME. A voz, o roteiro da IA, a linha telefônica e o horário comercial já vêm pré-configurados." />
            {onSwitchToFullWizard && (
              <Button type="button" size="sm" variant="ghost" onClick={onSwitchToFullWizard}>
                Assistente completo
              </Button>
            )}
          </div>
        }
      >
        {isLoading ? (
          <div className="text-xs text-slate-500">Carregando modelos prontos...</div>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {templates.map((tpl) => {
              const active = tpl.id === templateId;
              return (
                <button
                  key={tpl.id}
                  type="button"
                  onClick={() => {
                    setTemplateId(tpl.id);
                    setSpeedProfile(tpl.defaultSpeedProfile);
                  }}
                  className={`flex flex-col items-start justify-between rounded-xl border p-3 text-left transition ${
                    active
                      ? 'border-indigo-600 bg-indigo-50/70 ring-1 ring-indigo-600'
                      : 'border-slate-200 bg-white hover:border-slate-300'
                  }`}
                >
                  <div className="flex w-full items-center justify-between gap-2">
                    <span className="text-sm font-semibold text-slate-900">{tpl.name}</span>
                    <InfoTooltip content={tpl.tooltipDescription} />
                  </div>
                  <Badge tone={active ? 'blue' : 'gray'} className="mt-2">
                    {tpl.nicheLabel}
                  </Badge>
                </button>
              );
            })}
          </div>
        )}
      </Card>

      <Card
        title="2. Dados do Negócio e Velocidade de Disparo"
        actions={
          <InfoTooltip content="Personalize o roteiro da IA com o nome da sua empresa e defina a velocidade das ligações dentro do limite do seu plano." />
        }
      >
        <div className="grid gap-4 md:grid-cols-2">
          <Field
            label="Nome da Empresa"
            required
            tooltip="Nome falado pela IA ao se apresentar na ligação (ex.: Clínica Sorriso Pleno)."
          >
            {(ids) => (
              <Input
                id={ids.id}
                value={companyName}
                onChange={(e) => setCompanyName(e.target.value)}
                placeholder="Ex.: Clínica Sorriso Pleno"
                required
              />
            )}
          </Field>

          <Field
            label="Oferta ou Objetivo"
            required
            tooltip="Motivo principal do contato (ex.: Confirmação de consulta odontológica ou Condição especial de renovação)."
          >
            {(ids) => (
              <Input
                id={ids.id}
                value={offerDetails}
                onChange={(e) => setOfferDetails(e.target.value)}
                placeholder="Ex.: Confirmação de consulta e reagendamento"
                required
              />
            )}
          </Field>

          <Field
            label="Horário Comercial"
            tooltip="Por padrão, respeitamos seg–sex 08h–20h e sáb 08h–14h (fuso de Brasília) para proteção Procon/Anatel."
          >
            {(ids) => (
              <Input
                id={ids.id}
                value={operatingHoursLabel}
                onChange={(e) => setOperatingHoursLabel(e.target.value)}
              />
            )}
          </Field>

          <Field
            label="Velocidade de Disparo"
            tooltip={`Define quantas ligações simultâneas a campanha usa dentro do teto do plano (até ${data?.maxConcurrentCalls ?? 2} simultâneas).`}
          >
            {(ids) => (
              <div id={ids.id} className="grid grid-cols-3 gap-2">
                {([
                  ['CALM', 'Calma'],
                  ['BALANCED', 'Equilibrada'],
                  ['FAST', 'Rápida'],
                ] as const).map(([val, label]) => (
                  <button
                    key={val}
                    type="button"
                    onClick={() => setSpeedProfile(val)}
                    className={`rounded-lg border px-3 py-2 text-xs font-medium transition ${
                      speedProfile === val
                        ? 'border-indigo-600 bg-indigo-50 text-indigo-700'
                        : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
          </Field>

          <Field
            label="Webhook Pós-Chamada / WhatsApp (opcional)"
            tooltip="URL do n8n, Make ou CRM para receber o resumo da ligação e disparar a mensagem de continuidade no WhatsApp."
          >
            {(ids) => (
              <Input
                id={ids.id}
                value={outboundWebhookUrl}
                onChange={(e) => setOutboundWebhookUrl(e.target.value)}
                placeholder="https://n8n.suaempresa.com/webhook/pos-chamada"
              />
            )}
          </Field>

          <Field
            label="Speed-to-Lead 24h (opcional)"
            tooltip="Por padrão, leads recebidos fora do horário comercial aguardam a próxima janela útil. Ative apenas se desejar ligar 24h sob sua responsabilidade."
          >
            {(ids) => (
              <label className="flex cursor-pointer items-center gap-2 pt-2 text-xs text-slate-700">
                <input
                  id={ids.id}
                  type="checkbox"
                  checked={allowSpeedToLead24h}
                  onChange={(e) => setAllowSpeedToLead24h(e.target.checked)}
                  className="h-4 w-4 rounded border-slate-300 text-indigo-600"
                />
                Permitir retorno imediato 24h para leads via Webhook
              </label>
            )}
          </Field>
        </div>
      </Card>

      <Card
        title="3. Lista de Contatos (CSV)"
        actions={
          <InfoTooltip content="Suba um arquivo CSV com colunas 'nome' e 'telefone'. Números brasileiros sem +55 ou com parênteses são padronizados automaticamente." />
        }
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-dashed border-slate-300 bg-slate-50 px-4 py-2.5 text-xs font-medium text-slate-700 hover:border-indigo-400 hover:bg-indigo-50/40">
            <Upload className="h-4 w-4 text-indigo-600" />
            {csvFileName ? `Arquivo: ${csvFileName}` : 'Selecionar arquivo CSV'}
            <input type="file" accept=".csv,text/csv" onChange={handleCsvUpload} className="hidden" />
          </label>

          {contacts.length > 0 && (
            <Badge tone="green">
              <CheckCircle2 className="mr-1 h-3.5 w-3.5" />
              {contacts.length} contato(s) prontos para validação +55
            </Badge>
          )}
        </div>
      </Card>

      {error && <Alert tone="error">{error}</Alert>}

      <div className="flex justify-end gap-2">
        <Button type="submit" disabled={submitting}>
          <Sparkles className="h-4 w-4" />
          {submitting ? 'Preparando campanha...' : 'Criar Campanha PME'}
        </Button>
      </div>
    </form>
  );
}
