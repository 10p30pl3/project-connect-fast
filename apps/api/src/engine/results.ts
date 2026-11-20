/** Retornos dos conectores e aplicação da estratégia (§4.2 passo 8, §6.2, §10.2, §18.2). */
import type { ConnectorEvent, StrategyConfig, TabulationAction } from '@voll/shared';
import { one, q, tx, type Client } from '../db/pool.js';
import { cancelUnsent, logEvent, transition } from './events.js';
import { advanceStage } from './reserve.js';
import { orderedStepDestinations } from './eligibility.js';
import { inCalendar, nextWindowStart } from './calendar.js';

type Tab = { code: string; name: string; is_cpc: boolean; is_conversion: boolean; is_opt_out: boolean; invalidates_destination: boolean };

export type ProcessOutcome = { accepted: true; duplicate: boolean; status: 'PROCESSED' | 'ORPHAN' | 'ERROR' | 'DUPLICATE' };

/** Webhook normalizado. Registra antes de aplicar efeitos; idempotente por (conexão, eventId). */
export async function processConnectorEvent(
  connection: { id: string; workspace_id: string },
  ev: ConnectorEvent,
  raw: unknown,
): Promise<ProcessOutcome> {
  return tx(async (c) => {
    const ins = await c.query(
      `INSERT INTO connector_inbox (workspace_id, connection_id, external_event_id, event_type, payload)
       VALUES ($1,$2,$3,$4,$5) ON CONFLICT (connection_id, external_event_id) DO NOTHING RETURNING id`,
      [connection.workspace_id, connection.id, ev.eventId, ev.type, JSON.stringify(raw)],
    );
    let attempt = await one(
      c,
      `SELECT * FROM attempts WHERE connection_id=$1 AND provider_attempt_id=$2 FOR UPDATE`,
      [connection.id, ev.providerAttemptId],
    );
    if (!attempt && ev.attemptId) {
      attempt = await one(
        c,
        `SELECT * FROM attempts WHERE id=$1 AND connection_id=$2 FOR UPDATE`,
        [ev.attemptId, connection.id],
      );
      if (attempt && !attempt.provider_attempt_id) {
        await c.query(`UPDATE attempts SET provider_attempt_id=$2 WHERE id=$1`, [attempt.id, ev.providerAttemptId]);
        attempt.provider_attempt_id = ev.providerAttemptId;
      }
    }
    if (!ins.rowCount) {
      await c.query(
        `UPDATE connector_inbox SET duplicate_count = duplicate_count + 1 WHERE connection_id=$1 AND external_event_id=$2`,
        [connection.id, ev.eventId],
      );
      await logEvent(c, {
        workspaceId: connection.workspace_id,
        attemptId: attempt?.id ?? null,
        campaignId: attempt?.campaign_id ?? null,
        contactId: attempt?.contact_id ?? null,
        type: 'DUPLICATE_IGNORED',
        externalEventId: ev.eventId,
        duplicate: true,
        occurredAt: ev.occurredAt,
        data: { eventType: ev.type, tabulationCode: ev.tabulationCode ?? null },
      });
      return { accepted: true, duplicate: true, status: 'DUPLICATE' };
    }
    const inboxId = ins.rows[0].id;
    if (!attempt) {
      // evento sem tentativa conhecida: retido para investigação, sem criar nada (§11)
      await c.query(`UPDATE connector_inbox SET status='ORPHAN', processed_at=now() WHERE id=$1`, [inboxId]);
      return { accepted: true, duplicate: false, status: 'ORPHAN' };
    }
    await c.query(`UPDATE connector_inbox SET attempt_id=$2 WHERE id=$1`, [inboxId, attempt.id]);
    const status = await applyEvent(c, attempt, ev);
    await c.query(`UPDATE connector_inbox SET status=$2, processed_at=now(), error=$3 WHERE id=$1`, [
      inboxId, status === 'ERROR' ? 'ERROR' : 'PROCESSED', status === 'ERROR' ? 'tabulação desconhecida' : null,
    ]);
    return { accepted: true, duplicate: false, status: status === 'ERROR' ? 'ERROR' : 'PROCESSED' };
  });
}

async function applyEvent(c: Client, a: any, ev: ConnectorEvent): Promise<'OK' | 'ERROR'> {
  const meta = {
    externalEventId: ev.eventId,
    occurredAt: ev.occurredAt,
    scheduledAt: ev.scheduledAt ?? null,
    summary: ev.summary ?? null,
  };
  const open = ['SENT', 'AWAITING_FEEDBACK', 'RECONCILIATION'].includes(a.state);
  if (ev.cost !== undefined && open) {
    await c.query(`UPDATE attempts SET cost_confirmed=$2 WHERE id=$1`, [a.id, ev.cost]);
  }
  // custo de IA (USD) é registrado mesmo após o fim da tentativa, sem reabri-la nem reaplicar a estratégia
  if (ev.aiCostUsd !== undefined) {
    await c.query(`UPDATE attempts SET ai_cost_usd=$2 WHERE id=$1`, [a.id, ev.aiCostUsd]);
  }
  if (ev.recordingUrl || ev.amdResult || ev.extractedData || ev.latencyStats) {
    await c.query(
      `UPDATE attempts
          SET recording_url = COALESCE($2, recording_url),
              amd_result = COALESCE($3, amd_result),
              extracted_data = CASE WHEN $4::jsonb IS NOT NULL THEN COALESCE(extracted_data, '{}'::jsonb) || $4::jsonb ELSE extracted_data END,
              latency_stats = CASE WHEN $5::jsonb IS NOT NULL THEN $5::jsonb ELSE latency_stats END
        WHERE id = $1`,
      [
        a.id,
        ev.recordingUrl ?? null,
        ev.amdResult ?? null,
        ev.extractedData ? JSON.stringify(ev.extractedData) : null,
        ev.latencyStats ? JSON.stringify(ev.latencyStats) : null,
      ],
    );
  }

  if (ev.type === 'OPT_OUT') {
    if (open) {
      await transition(c, a, 'FINALIZED', 'OPT_OUT', {
        ...meta, reason: 'OPT_OUT', extraSql: `finalized_at=now(), tabulation_code=$4`, extraParams: ['OPT_OUT'],
      });
    } else {
      await logEvent(c, { workspaceId: a.workspace_id, attemptId: a.id, campaignId: a.campaign_id, contactId: a.contact_id, type: 'LATE_OPT_OUT', ...meta });
    }
    // opt-out prevalece mesmo após resultado tardio (§10.2)
    await applyOptOut(c, a.workspace_id, a.contact_id, 'OPT_OUT', 'Cliente solicitou não ser contatado (retorno do canal)', null);
    return 'OK';
  }

  if (ev.type === 'DELIVERY_CONFIRMED') {
    if (a.state === 'SENT') {
      await transition(c, a, 'AWAITING_FEEDBACK', 'DELIVERY_CONFIRMED', meta);
    } else {
      await logEvent(c, { workspaceId: a.workspace_id, attemptId: a.id, campaignId: a.campaign_id, contactId: a.contact_id, type: 'LATE_DELIVERY', ...meta });
    }
    return 'OK';
  }

  if (ev.type === 'RESULT_UNKNOWN') {
    if (a.state === 'SENT' || a.state === 'AWAITING_FEEDBACK') {
      await transition(c, a, 'RECONCILIATION', 'RESULT_UNKNOWN', { ...meta, reason: 'RESULT_UNKNOWN' });
    } else {
      await logEvent(c, { workspaceId: a.workspace_id, attemptId: a.id, campaignId: a.campaign_id, contactId: a.contact_id, type: 'RESULT_UNKNOWN', ...meta, reason: 'IGNORED_STATE' });
    }
    return 'OK';
  }

  // RESULT
  const tab = await one<Tab>(c, `SELECT * FROM tabulations WHERE workspace_id=$1 AND code=$2`, [a.workspace_id, ev.tabulationCode ?? '']);
  if (!tab) {
    if (open && a.state !== 'RECONCILIATION') {
      await transition(c, a, 'RECONCILIATION', 'RESULT', { ...meta, reason: 'UNKNOWN_TABULATION', data: { tabulationCode: ev.tabulationCode ?? null } });
    }
    return 'ERROR';
  }
  if (!open) {
    // não reabre fluxo finalizado/cancelado (OB04)
    await logEvent(c, {
      workspaceId: a.workspace_id, attemptId: a.id, campaignId: a.campaign_id, contactId: a.contact_id,
      type: 'LATE_RESULT', ...meta, data: { tabulationCode: tab.code },
    });
    if (tab.is_opt_out) await applyOptOut(c, a.workspace_id, a.contact_id, 'OPT_OUT', `Tabulação ${tab.name}`, null);
    return 'OK';
  }
  await finalizeWithTabulation(c, a, tab, meta);
  return 'OK';
}

export async function finalizeWithTabulation(
  c: Client,
  a: any,
  tab: Tab,
  meta: { externalEventId?: string | null; occurredAt?: string | null; reason?: string; scheduledAt?: string | null; summary?: string | null },
) {
  const wasReconciliation = a.state === 'RECONCILIATION';
  await transition(c, a, 'FINALIZED', wasReconciliation ? 'RECONCILED' : 'RESULT', {
    externalEventId: meta.externalEventId,
    occurredAt: meta.occurredAt,
    reason: meta.reason ?? null,
    extraSql: `finalized_at=now(), tabulation_code=$4`,
    extraParams: [tab.code],
    data: {
      tabulationCode: tab.code,
      tabulation: tab.name,
      cpc: tab.is_cpc,
      conversion: tab.is_conversion,
      scheduledAt: meta.scheduledAt ?? null,
      summary: meta.summary ?? null,
    },
  });
  if (tab.invalidates_destination) {
    await c.query(`UPDATE contact_destinations SET valid=false WHERE id=$1`, [a.destination_id]);
  }
  // Retroalimentação imediata da Base Cumulativa de Inteligência (Golden Record)
  await updateCumulativeIntelligenceProfile(c, a, tab, meta);
  if (tab.is_opt_out) {
    await applyOptOut(c, a.workspace_id, a.contact_id, 'OPT_OUT', `Tabulação ${tab.name}`, null);
    return;
  }
  await applyStrategyRule(c, a, tab, undefined, meta);
}

export function defaultAction(tab: Tab): TabulationAction {
  if (tab.code === 'CALLBACK_SCHEDULED') return 'SCHEDULE_CALLBACK';
  if (tab.is_conversion) return 'FINISH_SUCCESS';
  if (tab.invalidates_destination) return 'NEXT_DESTINATION';
  return 'RETRY';
}

/** Aplica a regra da versão de estratégia DA TENTATIVA (AC25). */
export async function applyStrategyRule(
  c: Client,
  a: any,
  tab: Tab | null,
  forcedAction?: TabulationAction,
  meta?: { externalEventId?: string | null; occurredAt?: string | null; scheduledAt?: string | null; summary?: string | null },
) {
  const e = await one(c, `SELECT * FROM enrollments WHERE id=$1 FOR UPDATE`, [a.enrollment_id]);
  if (!e || e.state !== 'ACTIVE' || e.stage !== a.stage) return;
  const sv = await one<{ config: StrategyConfig; version: number }>(c, `SELECT config, version FROM strategy_versions WHERE id=$1`, [a.strategy_version_id]);
  const jv = await one<{ steps: any[] }>(c, `SELECT steps FROM journey_versions WHERE id=$1`, [a.journey_version_id]);
  const cfg = sv!.config;
  const steps = jv!.steps;
  const action: TabulationAction = forcedAction ?? (tab ? cfg.tabulationRules[tab.code] ?? defaultAction(tab) : 'RETRY');
  const now = new Date();
  const log = (type: string, data: Record<string, unknown>) =>
    logEvent(c, { workspaceId: a.workspace_id, attemptId: a.id, campaignId: a.campaign_id, contactId: a.contact_id, type, data: { action, strategyVersion: sv!.version, ...data } });

  if (action === 'FINISH_SUCCESS' || action === 'FINISH_FAIL') {
    const state = action === 'FINISH_SUCCESS' ? 'DONE_SUCCESS' : 'DONE_FAIL';
    await c.query(`UPDATE enrollments SET state=$2, terminal_reason=$3, updated_at=now() WHERE id=$1`, [e.id, state, tab?.code ?? action]);
    await log('RULE_APPLIED', { enrollmentState: state });
    return;
  }
  if (action === 'NEXT_STEP') {
    await log('RULE_APPLIED', {});
    await advanceStage(c, { ...e, campaign_id: a.campaign_id }, steps.length, a.workspace_id, 'NEXT_STEP');
    return;
  }

  // RETRY / SCHEDULE_CALLBACK / NEXT_DESTINATION: calcula destino seguinte e se a etapa se esgotou
  const step = steps[e.stage];
  const dests = await q(
    c,
    `SELECT d.id, d.channel_type AS "channelType", d.address, d.priority, d.valid,
            EXISTS (SELECT 1 FROM blocks b WHERE b.destination_id=d.id AND b.revoked_at IS NULL) AS blocked
       FROM contact_destinations d WHERE d.contact_id=$1 ORDER BY d.priority, d.created_at, d.address`,
    [a.contact_id],
  );
  const ordered = orderedStepDestinations({ destinations: dests as any }, step.channelType);

  if (action === 'SCHEDULE_CALLBACK' || tab?.code === 'CALLBACK_SCHEDULED') {
    const parsedScheduledAt = meta?.scheduledAt ? new Date(meta.scheduledAt) : null;
    const isValidScheduledAt = parsedScheduledAt && !isNaN(parsedScheduledAt.getTime()) && parsedScheduledAt.getTime() > now.getTime();
    let nextAt = isValidScheduledAt ? parsedScheduledAt! : new Date(now.getTime() + (cfg.retry?.intervalMinutes ?? 60) * 60_000);

    // Ajusta para a próxima abertura válida do calendário caso o horário solicitado esteja fora
    if (!inCalendar(cfg.calendar, nextAt)) {
      const adjusted = nextWindowStart(cfg.calendar, nextAt);
      if (adjusted) nextAt = adjusted;
    }

    // Libera a contagem provisória da tentativa atual em counter_consumptions para que
    // a ligação de retorno prometida ao titular não seja bloqueada por limite do destino.
    await c.query(
      `UPDATE counter_consumptions SET kind='RELEASED' WHERE attempt_id=$1 AND destination_id=$2`,
      [a.id, a.destination_id],
    );

    const idx = ordered.findIndex((d) => d.id === a.destination_id);
    const cursor = idx >= 0 ? idx : e.destination_cursor;

    await c.query(
      `UPDATE enrollments
          SET destination_cursor=$2, next_eligible_at=$3, scheduled_callback_at=$3, updated_at=now()
        WHERE id=$1`,
      [e.id, cursor, nextAt],
    );
    await log('RULE_APPLIED', {
      action: 'SCHEDULE_CALLBACK',
      scheduledCallbackAt: nextAt.toISOString(),
      destinationCursor: cursor,
      summary: meta?.summary ?? null,
    });
    return;
  }
  const counts = Object.fromEntries(
    (
      await q(
        c,
        `SELECT destination_id, count(*)::int AS n FROM counter_consumptions WHERE campaign_id=$1 AND contact_id=$2 AND kind <> 'RELEASED' GROUP BY destination_id`,
        [a.campaign_id, a.contact_id],
      )
    ).map((r) => [r.destination_id, r.n]),
  );
  let cursor = e.destination_cursor;
  const idx = ordered.findIndex((d) => d.id === a.destination_id);
  if (action === 'NEXT_DESTINATION' && idx >= 0) cursor = idx + 1;
  const max = cfg.retry.maxPerDestination;
  const usable = ordered.slice(cursor).some((d) => d.valid && !d.blocked && (counts[d.id] ?? 0) < max);
  const nextAt = action === 'RETRY' ? new Date(now.getTime() + cfg.retry.intervalMinutes * 60_000) : now;
  if (!usable) {
    await log('RULE_APPLIED', { stepExhausted: true });
    await advanceStage(c, { ...e, campaign_id: a.campaign_id }, steps.length, a.workspace_id, 'CHANNEL_EXHAUSTED', nextAt);
    return;
  }
  await c.query(`UPDATE enrollments SET destination_cursor=$2, next_eligible_at=$3, updated_at=now() WHERE id=$1`, [e.id, cursor, nextAt]);
  await log('RULE_APPLIED', { nextEligibleAt: nextAt.toISOString(), destinationCursor: cursor });
}

/** DNC: bloqueia o cliente, cancela reservas não enviadas e encerra inscrições ativas (AC03, AC15, CT01). */
export async function applyOptOut(c: Client, workspaceId: string, contactId: string, origin: string, reason: string, userId: string | null) {
  const existing = await one(
    c,
    `SELECT id FROM blocks WHERE workspace_id=$1 AND contact_id=$2 AND scope='CONTACT' AND revoked_at IS NULL`,
    [workspaceId, contactId],
  );
  if (!existing) {
    await c.query(
      `INSERT INTO blocks (workspace_id, scope, contact_id, reason, origin, created_by) VALUES ($1,'CONTACT',$2,$3,$4,$5)`,
      [workspaceId, contactId, reason, origin, userId],
    );
  }
  await cancelUnsent(c, `workspace_id=$1 AND contact_id=$2`, [workspaceId, contactId], 'DNC');
  if (origin === 'OPT_OUT') {
    await c.query(
      `UPDATE enrollments SET state='CANCELLED', terminal_reason='OPT_OUT', updated_at=now()
        WHERE contact_id=$1 AND state='ACTIVE'`,
      [contactId],
    );
  }
}

/**
 * Atualiza o Perfil Cumulativo de Inteligência de Contato (Golden Record).
 * Executado a cada tabulação de tentativa para acumular histórico e feedback comportamental.
 */
export async function updateCumulativeIntelligenceProfile(
  c: Client,
  attempt: any,
  tab: Tab,
  meta: { occurredAt?: string | null },
) {
  const eventTime = meta.occurredAt ? new Date(meta.occurredAt) : new Date();
  const hourUtc = eventTime.getUTCHours();
  const dayOfWeek = eventTime.getUTCDay();
  // Janela local BRT (UTC-3)
  const localHour = (hourUtc - 3 + 24) % 24;
  const timeWindow = `${String(localHour).padStart(2, '0')}:00–${String(Math.min(21, localHour + 1)).padStart(2, '0')}:30`;

  // Busca destino acionado para quarentena caso inválido/terceiro
  const dest = await one<{ address: string }>(c, `SELECT address FROM contact_destinations WHERE id=$1`, [attempt.destination_id]);
  const destAddress = dest?.address;

  // Garante existência prévia do perfil
  await c.query(
    `INSERT INTO contact_intelligence_profiles (workspace_id, contact_id, locator_score)
     VALUES ($1, $2, 75)
     ON CONFLICT (workspace_id, contact_id) DO NOTHING`,
    [attempt.workspace_id, attempt.contact_id],
  );

  if (tab.is_cpc) {
    // CPC Confirmado: eleva Locator Score, define Preferred Channel e Best Time Window (BTTC)
    await c.query(
      `UPDATE contact_intelligence_profiles
          SET total_attempts_lifetime = total_attempts_lifetime + 1,
              total_confirmed_cpcs = total_confirmed_cpcs + 1,
              last_cpc_at = $1,
              last_cpc_tabulation = $2,
              best_time_window = $3,
              best_hour_utc = $4,
              best_day_of_week = $5,
              preferred_channel = $6::channel_type,
              locator_score = LEAST(99, locator_score + 10),
              phone_intent_tier = CASE
                WHEN $6::channel_type = 'VOICE' THEN 'P1_ALTA_PROPENSAO_VOZ'
                ELSE 'P3_DIGITAL_FIRST'
              END,
              tags = array_append(array_remove(tags, 'HISTORIC_CPC_CONFIRMED'), 'HISTORIC_CPC_CONFIRMED'),
              updated_at = now()
        WHERE workspace_id = $7 AND contact_id = $8`,
      [
        eventTime,
        tab.code,
        timeWindow,
        hourUtc,
        dayOfWeek,
        attempt.channel_type,
        attempt.workspace_id,
        attempt.contact_id,
      ],
    );
  } else if (tab.invalidates_destination || tab.code === 'WRONG_PERSON') {
    // Número inválido ou pessoa errada: penaliza Locator Score e inclui em quarentena
    await c.query(
      `UPDATE contact_intelligence_profiles
          SET total_attempts_lifetime = total_attempts_lifetime + 1,
              locator_score = GREATEST(15, locator_score - 20),
              quarantined_destinations = CASE
                WHEN $1::text IS NOT NULL THEN array_append(array_remove(quarantined_destinations, $1::text), $1::text)
                ELSE quarantined_destinations
              END,
              tags = array_append(array_remove(tags, 'CONTAINS_WRONG_PERSON_HISTORY'), 'CONTAINS_WRONG_PERSON_HISTORY'),
              updated_at = now()
        WHERE workspace_id = $2 AND contact_id = $3`,
      [destAddress ?? null, attempt.workspace_id, attempt.contact_id],
    );
  } else {
    // Tentativa normal sem CPC (ex: Não atende, ocupado)
    await c.query(
      `UPDATE contact_intelligence_profiles
          SET total_attempts_lifetime = total_attempts_lifetime + 1,
              updated_at = now()
        WHERE workspace_id = $1 AND contact_id = $2`,
      [attempt.workspace_id, attempt.contact_id],
    );
  }
}

/**
 * Dispara webhook pós-chamada PME (fail-open, <5s, assinado com HMAC-SHA256 X-Voll-Signature)
 * contendo resumo, status de qualificação e sugestão de mensagem WhatsApp (FR-006, SC-005).
 */
export async function emitPmeCallCompletedWebhook(params: {
  workspaceId: string;
  campaignId: string;
  callId: string;
  contactName: string;
  contactPhone: string;
  externalLeadId?: string | null;
  outcomeStatus: 'QUALIFIED' | 'CONFIRMED' | 'RESCHEDULED' | 'NO_ANSWER' | 'NOT_INTERESTED';
  durationSeconds: number;
  summary: string;
  transcriptUrl?: string | null;
}): Promise<void> {
  try {
    const { createHmac, randomUUID } = await import('node:crypto');
    const { getPmeTemplateById } = await import('@voll/shared');
    const { decryptSecret } = await import('../lib/crypto.js');
    const { getPool, one } = await import('../db/pool.js');

    const camp = await one<{
      pme_template_id: string | null;
      pme_business_config: Record<string, any> | null;
      outbound_webhook_url: string | null;
      outbound_webhook_secret_enc: string | null;
    }>(
      getPool(),
      `SELECT pme_template_id, pme_business_config, outbound_webhook_url, outbound_webhook_secret_enc
         FROM campaigns
        WHERE id = $1 AND workspace_id = $2`,
      [params.campaignId, params.workspaceId],
    );

    if (!camp?.outbound_webhook_url) return;

    const cfg = camp.pme_business_config ?? {};
    let suggestedMessage = `Olá ${params.contactName}! Obrigado por falar com ${cfg.companyName || 'nossa equipe'}.`;
    if (
      camp.pme_template_id === 'CONFIRM_APPOINTMENT' ||
      camp.pme_template_id === 'QUALIFY_LEAD' ||
      camp.pme_template_id === 'FRIENDLY_COLLECTION' ||
      camp.pme_template_id === 'REACTIVATE_BASE'
    ) {
      const tpl = getPmeTemplateById(camp.pme_template_id);
      suggestedMessage = tpl.whatsappFollowupTemplate
        .replaceAll('{{name}}', params.contactName)
        .replaceAll('{{companyName}}', String(cfg.companyName || 'nossa equipe'))
        .replaceAll('{{offerDetails}}', String(cfg.offerDetails || 'seu atendimento'));
    }

    const payload = {
      event: 'pme.call.completed' as const,
      eventId: randomUUID(),
      occurredAt: new Date().toISOString(),
      workspaceId: params.workspaceId,
      campaignId: params.campaignId,
      templateId: camp.pme_template_id ?? null,
      callId: params.callId,
      contact: {
        name: params.contactName,
        phone: params.contactPhone,
        externalLeadId: params.externalLeadId ?? null,
      },
      outcome: {
        status: params.outcomeStatus,
        durationSeconds: Math.max(0, Math.round(params.durationSeconds || 0)),
        summary: params.summary,
        transcriptUrl: params.transcriptUrl ?? null,
      },
      whatsappFollowup: {
        recommended: params.outcomeStatus === 'QUALIFIED' || params.outcomeStatus === 'CONFIRMED' || params.outcomeStatus === 'RESCHEDULED',
        to: params.contactPhone,
        suggestedMessage,
      },
    };

    const body = JSON.stringify(payload);
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    const secret = decryptSecret(camp.outbound_webhook_secret_enc);
    if (secret) {
      const sig = createHmac('sha256', secret).update(body).digest('hex');
      headers['x-voll-signature'] = `sha256=${sig}`;
    }

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4500);
    try {
      await fetch(camp.outbound_webhook_url, {
        method: 'POST',
        headers,
        body,
        signal: ctrl.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  } catch {
    // Fail-open: webhook PME nunca bloqueia o processamento de resultados ou áudio (Princípio III)
  }
}
