import { useState } from 'react';
import { Check, Copy, Link2, Webhook } from 'lucide-react';
import { Badge, Button, Card, InfoTooltip, useToast } from './ui';
import { PME_INTEGRATION_RECIPES, type PmeIntegrationRecipe } from '../lib/pme-recipes';

interface Props {
  campaignId: string;
  inboundUrl?: string;
  inboundSecret?: string;
  outboundWebhookUrl?: string | null;
}

export function PmeIntegrationRecipes({ campaignId, inboundUrl, inboundSecret, outboundWebhookUrl }: Props) {
  const toast = useToast();
  const [selectedId, setSelectedId] = useState<string>(PME_INTEGRATION_RECIPES[0].id);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const selected: PmeIntegrationRecipe =
    PME_INTEGRATION_RECIPES.find((r) => r.id === selectedId) ?? PME_INTEGRATION_RECIPES[0];

  const resolvedInboundUrl =
    inboundUrl ||
    `${typeof window !== 'undefined' ? window.location.origin : ''}/api/v1/webhooks/campaigns/${campaignId}/leads`;

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      toast('success', 'Copiado para a área de transferência');
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 2000);
    } catch {
      toast('error', 'Não foi possível copiar automaticamente');
    }
  };

  return (
    <Card
      title="Integrações & WhatsApp"
      actions={
        <InfoTooltip content="Conecte formulários (Speed-to-Lead em menos de 1 minuto) e receba o resumo da ligação para continuar no WhatsApp ou CRM via n8n/Make." />
      }
    >
      <div className="space-y-4">
        <div className="grid gap-3 md:grid-cols-2">
          <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3">
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-xs font-semibold text-slate-700">
                <Link2 className="h-3.5 w-3.5 text-emerald-600" />
                Webhook de Entrada (Speed-to-Lead)
                <InfoTooltip content="Envie leads novos (Instagram, Google Ads, CRM) para esta URL com header X-Voll-Webhook-Secret. Dentro do horário comercial, a ligação sai em menos de 1 minuto." />
              </span>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => void copyText('inbound', resolvedInboundUrl)}
              >
                {copiedKey === 'inbound' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                Copiar URL
              </Button>
            </div>
            <code className="block break-all rounded bg-white px-2 py-1 font-mono text-[11px] text-slate-700">
              POST {resolvedInboundUrl}
            </code>
            {inboundSecret && (
              <div className="mt-2 flex items-center justify-between gap-2">
                <code className="truncate font-mono text-[11px] text-slate-600">
                  X-Voll-Webhook-Secret: {inboundSecret}
                </code>
                <Button size="sm" variant="ghost" onClick={() => void copyText('secret', inboundSecret)}>
                  {copiedKey === 'secret' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                </Button>
              </div>
            )}
          </div>

          <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3">
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-xs font-semibold text-slate-700">
                <Webhook className="h-3.5 w-3.5 text-indigo-600" />
                Webhook Pós-Chamada & WhatsApp
                <InfoTooltip content="Ao concluir cada ligação, enviamos resumo, status e mensagem sugerida de WhatsApp assinados com X-Voll-Signature (HMAC-SHA256)." />
              </span>
              <Badge tone={outboundWebhookUrl ? 'green' : 'gray'}>
                {outboundWebhookUrl ? 'Ativo' : 'Opcional'}
              </Badge>
            </div>
            <code className="block break-all rounded bg-white px-2 py-1 font-mono text-[11px] text-slate-700">
              {outboundWebhookUrl || 'Configure na criação ou edição da campanha'}
            </code>
          </div>
        </div>

        <div className="flex flex-wrap gap-1.5">
          {PME_INTEGRATION_RECIPES.map((recipe) => (
            <button
              key={recipe.id}
              type="button"
              onClick={() => setSelectedId(recipe.id)}
              className={`rounded-md border px-2.5 py-1 text-xs font-medium transition ${
                selected.id === recipe.id
                  ? 'border-indigo-600 bg-indigo-50 text-indigo-700'
                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
              }`}
            >
              {recipe.name}
            </button>
          ))}
        </div>

        <div className="rounded-lg border border-slate-200 bg-white p-3">
          <div className="mb-2 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold text-slate-900">{selected.name}</span>
              <Badge tone="blue">{selected.category}</Badge>
              <InfoTooltip content={selected.tooltip} />
            </div>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => void copyText('payload', JSON.stringify(selected.samplePayload, null, 2))}
            >
              {copiedKey === 'payload' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              Copiar JSON
            </Button>
          </div>
          <ol className="mb-3 list-decimal space-y-1 pl-4 text-xs text-slate-700">
            {selected.steps.map((step, idx) => (
              <li key={idx}>{step}</li>
            ))}
          </ol>
          <pre className="max-h-48 overflow-auto rounded bg-slate-950 p-2.5 font-mono text-[11px] text-emerald-300">
            {JSON.stringify(selected.samplePayload, null, 2)}
          </pre>
        </div>
      </div>
    </Card>
  );
}
