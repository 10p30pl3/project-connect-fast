import type { PmeBillingSummary } from '@voll/shared';
import { getPool, one, type Db } from '../db/pool.js';
import { isStripeConfigured } from './stripe-billing.js';

export interface QuotaEvaluation {
  allowed: boolean;
  reason: 'OK' | 'QUOTA_EXCEEDED' | 'PARENT_POOL_EXCEEDED';
  summary: PmeBillingSummary;
}

async function computeUsedMinutesCurrentMonth(db: Db, workspaceIds: string[]): Promise<number> {
  if (workspaceIds.length === 0) return 0;
  const row = await one<{ total_sec: number }>(
    db,
    `SELECT COALESCE(SUM(duration_seconds), 0)::float8 AS total_sec
       FROM tenant_billing_ledger
      WHERE workspace_id = ANY($1::uuid[])
        AND occurred_at >= date_trunc('month', now())`,
    [workspaceIds],
  ).catch(() => ({ total_sec: 0 }));
  return Math.round(((Number(row?.total_sec ?? 0)) / 60) * 100) / 100;
}

export async function getPmeBillingSummary(db: Db, workspaceId: string): Promise<PmeBillingSummary> {
  const ws = await one<{
    id: string;
    account_type: 'PME' | 'AGENCY' | 'ENTERPRISE';
    parent_workspace_id: string | null;
  }>(db, `SELECT id, account_type, parent_workspace_id FROM workspaces WHERE id = $1`, [workspaceId]);

  const plan = await one<{
    plan_tier: 'STARTER' | 'GROWTH' | 'AGENCY' | 'CUSTOM';
    plan_name: string;
    billing_mode: 'PREPAID' | 'POSTPAID';
    subscription_status: 'TRIAL' | 'ACTIVE' | 'PAST_DUE' | 'PAUSED' | 'CANCELED';
    monthly_included_minutes: number;
    prepaid_extra_minutes: number;
    allocated_minutes_cap: number | null;
    max_concurrent_calls: number;
    byok_enabled: boolean;
    quota_paused_at: string | null;
    alert_80_sent_at: string | null;
    alert_100_sent_at: string | null;
  }>(
    db,
    `SELECT plan_tier, plan_name, billing_mode, subscription_status,
            monthly_included_minutes, prepaid_extra_minutes, allocated_minutes_cap,
            max_concurrent_calls, byok_enabled, quota_paused_at,
            alert_80_sent_at, alert_100_sent_at
       FROM tenant_billing_plans
      WHERE workspace_id = $1`,
    [workspaceId],
  );

  // Se for workspace pai AGENCY, soma consumo próprio + de todos os filhos no pool central
  let trackedIds = [workspaceId];
  if (ws?.account_type === 'AGENCY' && !ws.parent_workspace_id) {
    const children = await db.query<{ id: string }>(
      `SELECT id FROM workspaces WHERE parent_workspace_id = $1`,
      [workspaceId],
    );
    trackedIds = [workspaceId, ...children.rows.map((r) => r.id)];
  }

  const usedMinutes = await computeUsedMinutesCurrentMonth(db, trackedIds);
  const included = Number(plan?.monthly_included_minutes ?? 400);
  const extra = Number(plan?.prepaid_extra_minutes ?? 0);
  const allocatedCap = plan?.allocated_minutes_cap ?? null;

  const effectiveTotal =
    ws?.parent_workspace_id && allocatedCap !== null ? allocatedCap : included + extra;
  const remainingMinutes = Math.max(0, Math.round((effectiveTotal - usedMinutes) * 100) / 100);
  const usagePercent =
    effectiveTotal > 0 ? Math.round((usedMinutes / effectiveTotal) * 1000) / 10 : usedMinutes > 0 ? 100 : 0;

  return {
    workspaceId,
    accountType: ws?.account_type ?? 'PME',
    parentWorkspaceId: ws?.parent_workspace_id ?? null,
    planTier: plan?.plan_tier ?? 'STARTER',
    planName: plan?.plan_name ?? 'Voll PME Starter',
    billingMode: plan?.billing_mode ?? 'PREPAID',
    subscriptionStatus: plan?.subscription_status ?? 'ACTIVE',
    monthlyIncludedMinutes: included,
    prepaidExtraMinutes: extra,
    allocatedMinutesCap: allocatedCap,
    usedMinutes,
    remainingMinutes,
    usagePercent,
    maxConcurrentCalls: Math.max(1, Number(plan?.max_concurrent_calls ?? 2)),
    byokEnabled: Boolean(plan?.byok_enabled),
    pausedByQuota: Boolean(plan?.quota_paused_at) || (plan?.billing_mode === 'PREPAID' && remainingMinutes <= 0 && effectiveTotal > 0),
    alert80Reached: usagePercent >= 80 || Boolean(plan?.alert_80_sent_at),
    alert100Reached: usagePercent >= 100 || Boolean(plan?.alert_100_sent_at),
    stripeConfigured: isStripeConfigured(),
  };
}

/**
 * Avalia se o workspace pode abrir novos disparos (verifica saldo próprio + pool central do pai se for filho de Agência).
 * Atualiza flags alert_80_sent_at / alert_100_sent_at / quota_paused_at sem derrubar chamadas já em andamento.
 */
export async function evaluateWorkspaceQuota(workspaceId: string, db: Db = getPool()): Promise<QuotaEvaluation> {
  const summary = await getPmeBillingSummary(db, workspaceId);

  if (summary.billingMode === 'PREPAID') {
    if (summary.usagePercent >= 80) {
      await db
        .query(
          `UPDATE tenant_billing_plans
              SET alert_80_sent_at = COALESCE(alert_80_sent_at, now())
            WHERE workspace_id = $1`,
          [workspaceId],
        )
        .catch(() => {});
    }

    if (summary.remainingMinutes <= 0 && (summary.allocatedMinutesCap ?? summary.monthlyIncludedMinutes + summary.prepaidExtraMinutes) > 0) {
      await db
        .query(
          `UPDATE tenant_billing_plans
              SET alert_100_sent_at = COALESCE(alert_100_sent_at, now()),
                  quota_paused_at = COALESCE(quota_paused_at, now())
            WHERE workspace_id = $1`,
          [workspaceId],
        )
        .catch(() => {});
      return { allowed: false, reason: 'QUOTA_EXCEEDED', summary: { ...summary, pausedByQuota: true } };
    }
  }

  // Se for workspace filho de Agência, também verifica o pool central pré-pago do workspace pai
  if (summary.parentWorkspaceId) {
    const parentSummary = await getPmeBillingSummary(db, summary.parentWorkspaceId);
    if (parentSummary.billingMode === 'PREPAID' && parentSummary.remainingMinutes <= 0) {
      await db
        .query(
          `UPDATE tenant_billing_plans
              SET alert_100_sent_at = COALESCE(alert_100_sent_at, now()),
                  quota_paused_at = COALESCE(quota_paused_at, now())
            WHERE workspace_id = $1`,
          [summary.parentWorkspaceId],
        )
        .catch(() => {});
      return {
        allowed: false,
        reason: 'PARENT_POOL_EXCEEDED',
        summary: { ...summary, pausedByQuota: true },
      };
    }
  }

  return { allowed: true, reason: 'OK', summary };
}

/**
 * Credita minutos pré-pagos de forma atômica após confirmação de pagamento Stripe, limpando pausa por cota.
 */
export async function creditPrepaidRechargeAtomic(
  db: Db,
  params: {
    workspaceId: string;
    rechargeId?: string;
    stripeCheckoutSessionId?: string;
    stripePaymentIntentId?: string | null;
    minutesGranted: number;
  },
): Promise<{ credited: boolean }> {
  const res = await db.query(
    `UPDATE billing_prepaid_recharges
        SET status = 'PAID',
            stripe_payment_intent_id = COALESCE($3, stripe_payment_intent_id),
            credited_at = now()
      WHERE (id = $1::uuid OR stripe_checkout_session_id = $2)
        AND status <> 'PAID'
      RETURNING workspace_id, minutes_granted`,
    [params.rechargeId ?? null, params.stripeCheckoutSessionId ?? null, params.stripePaymentIntentId ?? null],
  );

  if (res.rowCount === 0) {
    return { credited: false };
  }

  const targetWs = res.rows[0].workspace_id as string;
  const mins = Number(res.rows[0].minutes_granted ?? params.minutesGranted);

  await db.query(
    `UPDATE tenant_billing_plans
        SET prepaid_extra_minutes = prepaid_extra_minutes + $2,
            quota_paused_at = NULL,
            alert_100_sent_at = NULL,
            updated_at = now()
      WHERE workspace_id = $1`,
    [targetWs, mins],
  );

  return { credited: true };
}
