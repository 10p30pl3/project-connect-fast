import { useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Building2, CreditCard, Plus, Zap } from 'lucide-react';
import { errorMessage, pmeApi } from '../lib/api';
import { Alert, Badge, Button, Card, Field, InfoTooltip, Input, useToast } from './ui';

const RECHARGE_PACKS = [
  { minutes: 300, amountBrl: 149.9, label: '+300 min · R$ 149,90' },
  { minutes: 1000, amountBrl: 449.9, label: '+1.000 min · R$ 449,90' },
  { minutes: 3000, amountBrl: 1190.0, label: '+3.000 min · R$ 1.190,00' },
] as const;

const PLANS = [
  { tier: 'STARTER' as const, name: 'Starter', price: 'R$ 490/mês', detail: '400 min · 2 simultâneas' },
  { tier: 'GROWTH' as const, name: 'Growth', price: 'R$ 1.190/mês', detail: '1.500 min · 5 simultâneas' },
  { tier: 'AGENCY' as const, name: 'Agência', price: 'R$ 2.490/mês', detail: '4.000 min · 10+ simultâneas · Multi-cliente' },
];

export function PmeBillingPanel() {
  const toast = useToast();
  const qc = useQueryClient();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [childName, setChildName] = useState('');
  const [childCap, setChildCap] = useState('400');
  const [childConc, setChildConc] = useState('2');
  const [childByok, setChildByok] = useState(false);

  const { data: summary, isLoading } = useQuery({
    queryKey: ['pme-billing-summary'],
    queryFn: () => pmeApi.getBillingSummary(),
  });

  const isAgency = summary?.accountType === 'AGENCY' && !summary?.parentWorkspaceId;

  const { data: agencyData } = useQuery({
    queryKey: ['agency-workspaces'],
    queryFn: () => pmeApi.listAgencyWorkspaces(),
    enabled: Boolean(isAgency),
  });

  const startSubscription = async (tier: 'STARTER' | 'GROWTH' | 'AGENCY') => {
    setBusyKey(`sub:${tier}`);
    try {
      const res = await pmeApi.checkoutSubscription(tier);
      if (res.checkoutUrl) window.open(res.checkoutUrl, '_blank', 'noopener,noreferrer');
      else toast('success', 'Checkout Stripe criado.');
    } catch (err) {
      toast('error', errorMessage(err));
    } finally {
      setBusyKey(null);
    }
  };

  const startRecharge = async (minutes: number, amountBrl: number) => {
    setBusyKey(`rech:${minutes}`);
    try {
      const res = await pmeApi.checkoutRecharge(minutes, amountBrl);
      if (res.checkoutUrl) window.open(res.checkoutUrl, '_blank', 'noopener,noreferrer');
      else toast('success', 'Sessão de recarga pré-paga criada.');
    } catch (err) {
      toast('error', errorMessage(err));
    } finally {
      setBusyKey(null);
    }
  };

  const handleCreateChild = async (e: FormEvent) => {
    e.preventDefault();
    if (!childName.trim()) return;
    setBusyKey('agency:create');
    try {
      await pmeApi.createAgencyWorkspace({
        name: childName.trim(),
        allocatedMinutesCap: Math.max(0, Number(childCap) || 0),
        maxConcurrentCalls: Math.max(1, Number(childConc) || 2),
        byokEnabled: childByok,
      });
      setChildName('');
      toast('success', 'Workspace cliente PME provisionado no pool da Agência.');
      void qc.invalidateQueries({ queryKey: ['agency-workspaces'] });
    } catch (err) {
      toast('error', errorMessage(err));
    } finally {
      setBusyKey(null);
    }
  };

  if (isLoading || !summary) return null;

  const totalAvailable =
    summary.allocatedMinutesCap ?? summary.monthlyIncludedMinutes + summary.prepaidExtraMinutes;
  const barPct = Math.min(100, Math.max(0, summary.usagePercent));

  return (
    <div className="space-y-4">
      {summary.pausedByQuota && (
        <Alert tone="error">
          <div className="flex items-center gap-2 font-medium">
            <AlertTriangle className="h-4 w-4" />
            Franquia pré-paga esgotada (100%). Novos disparos estão pausados sem derrubar chamadas em andamento — faça uma recarga em R$ para retomar imediatamente.
          </div>
        </Alert>
      )}
      {!summary.pausedByQuota && summary.alert80Reached && (
        <Alert tone="warn">
          <div className="flex items-center gap-2 font-medium">
            <AlertTriangle className="h-4 w-4" />
            Você atingiu {summary.usagePercent}% dos seus minutos pré-pagos deste mês ({summary.remainingMinutes} min restantes).
          </div>
        </Alert>
      )}

      <Card
        title="Plano Pré-Pago em R$ & Saldo de Minutos"
        actions={
          <div className="flex items-center gap-2">
            <Badge tone="blue">{summary.planName}</Badge>
            <Badge tone={summary.pausedByQuota ? 'red' : 'green'}>
              {summary.pausedByQuota ? 'Pausado por cota' : 'Pré-pago ativo'}
            </Badge>
            <InfoTooltip content="Modelo pré-pago previsível em Reais via Stripe: sem conta surpresa. Ao atingir 100%, novos disparos pausam até recarga ou renovação." />
          </div>
        }
      >
        <div className="space-y-4">
          <div>
            <div className="mb-1 flex items-center justify-between text-xs font-medium text-slate-700">
              <span>
                Consumido: <strong>{summary.usedMinutes} min</strong> de <strong>{totalAvailable} min</strong>
              </span>
              <span>
                Saldo restante: <strong>{summary.remainingMinutes} min</strong> · até {summary.maxConcurrentCalls} simultâneas
              </span>
            </div>
            <div className="h-2.5 w-full overflow-hidden rounded-full bg-slate-100">
              <div
                className={`h-full rounded-full transition-all ${
                  barPct >= 100 ? 'bg-rose-600' : barPct >= 80 ? 'bg-amber-500' : 'bg-emerald-600'
                }`}
                style={{ width: `${barPct}%` }}
              />
            </div>
          </div>

          <div className="grid gap-3 md:grid-cols-3">
            {PLANS.map((p) => (
              <div key={p.tier} className="flex flex-col justify-between rounded-xl border border-slate-200 p-3">
                <div>
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-semibold text-slate-900">{p.name}</span>
                    {summary.planTier === p.tier && <Badge tone="green">Atual</Badge>}
                  </div>
                  <div className="mt-1 text-base font-bold text-indigo-700">{p.price}</div>
                  <div className="mt-0.5 text-xs text-slate-600">{p.detail}</div>
                </div>
                <Button
                  size="sm"
                  variant={summary.planTier === p.tier ? 'secondary' : 'primary'}
                  className="mt-3 w-full"
                  disabled={!summary.stripeConfigured || busyKey !== null}
                  onClick={() => void startSubscription(p.tier)}
                >
                  <CreditCard className="h-3.5 w-3.5" />
                  {busyKey === `sub:${p.tier}` ? 'Abrindo Stripe...' : summary.planTier === p.tier ? 'Gerenciar' : 'Assinar em R$'}
                </Button>
              </div>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2 border-t border-slate-100 pt-3">
            <span className="flex items-center gap-1 text-xs font-semibold text-slate-700">
              <Zap className="h-3.5 w-3.5 text-amber-500" />
              Recarga Pré-Paga Imediata:
            </span>
            {RECHARGE_PACKS.map((pack) => (
              <Button
                key={pack.minutes}
                size="sm"
                variant="secondary"
                disabled={!summary.stripeConfigured || busyKey !== null}
                onClick={() => void startRecharge(pack.minutes, pack.amountBrl)}
              >
                {busyKey === `rech:${pack.minutes}` ? 'Abrindo...' : pack.label}
              </Button>
            ))}
          </div>
        </div>
      </Card>

      {isAgency && (
        <Card
          title="Clientes PME da Agência (Multi-Tenant)"
          actions={
            <InfoTooltip content="Provisione workspaces isolados para cada cliente PME com teto de minutos consumido do pool pré-pago central da Agência e opção de BYOK." />
          }
        >
          <form onSubmit={handleCreateChild} className="mb-4 grid gap-3 md:grid-cols-5">
            <Field label="Nome do Cliente PME">
              {(ids) => <Input id={ids.id} value={childName} onChange={(e) => setChildName(e.target.value)} placeholder="Ex.: Clínica Vida" required />}
            </Field>
            <Field label="Teto (min/mês)">
              {(ids) => <Input id={ids.id} type="number" min={0} value={childCap} onChange={(e) => setChildCap(e.target.value)} />}
            </Field>
            <Field label="Simultâneas">
              {(ids) => <Input id={ids.id} type="number" min={1} value={childConc} onChange={(e) => setChildConc(e.target.value)} />}
            </Field>
            <Field label="BYOK">
              {(ids) => (
                <label className="flex items-center gap-2 pt-2 text-xs text-slate-700">
                  <input id={ids.id} type="checkbox" checked={childByok} onChange={(e) => setChildByok(e.target.checked)} />
                  Chaves próprias
                </label>
              )}
            </Field>
            <div className="flex items-end">
              <Button type="submit" size="sm" disabled={busyKey === 'agency:create'} className="w-full">
                <Plus className="h-3.5 w-3.5" />
                Criar Cliente
              </Button>
            </div>
          </form>

          <div className="space-y-2">
            {(agencyData?.items ?? []).map((child) => (
              <div
                key={child.workspaceId}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 px-3 py-2 text-xs"
              >
                <div className="flex items-center gap-2 font-medium text-slate-900">
                  <Building2 className="h-3.5 w-3.5 text-indigo-600" />
                  {child.name}
                  {child.byokEnabled && <Badge tone="blue">BYOK</Badge>}
                </div>
                <div className="flex items-center gap-3 text-slate-600">
                  <span>
                    {child.usedMinutes} / {child.allocatedMinutesCap} min
                  </span>
                  <span>{child.maxConcurrentCalls} simult.</span>
                  <Badge tone={child.pausedByQuota ? 'red' : 'green'}>
                    {child.pausedByQuota ? 'Cota atingida' : 'Ativo'}
                  </Badge>
                </div>
              </div>
            ))}
          </div>
        </Card>
      )}
    </div>
  );
}
