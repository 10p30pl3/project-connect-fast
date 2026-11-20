import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { SpeedToLeadWebhookRequestSchema } from '@voll/shared';
import { getPool, one, tx } from '../db/pool.js';
import {
  DEFAULT_PME_BR_CALENDAR,
  resolvePmeDispatchSchedule,
  type OperationCalendarLike,
} from '../engine/calendar.js';
import { safeTokenCompare, sha256Hex } from '../lib/crypto.js';
import { sanitizeBrPhoneToE164 } from '../lib/phone-br.js';
import { HttpError, notFound, parse, unprocessable } from '../lib/problem.js';

export async function pmeWebhookRoutes(app: FastifyInstance) {
  /**
   * Webhook público autenticado por X-Voll-Webhook-Secret para Speed-to-Lead (<1 min dentro da janela comercial
   * ou enfileirado automaticamente para a próxima janela útil Procon/Anatel).
   */
  app.post<{ Params: { campaignId: string } }>(
    '/v1/webhooks/campaigns/:campaignId/leads',
    async (req, reply) => {
      const body = parse(SpeedToLeadWebhookRequestSchema, req.body);
      const providedSecret = String(req.headers['x-voll-webhook-secret'] ?? '').trim();
      if (!providedSecret) {
        throw new HttpError(401, 'Não autenticado', 'Header X-Voll-Webhook-Secret é obrigatório.');
      }

      const phoneRes = sanitizeBrPhoneToE164(body.phone);
      if (!phoneRes.valid || !phoneRes.e164) {
        throw unprocessable('Telefone do lead inválido.', {
          phone: phoneRes.reason ?? 'Informe DDD + número ou +55',
        });
      }

      const db = getPool();
      const camp = await one<{
        id: string;
        workspace_id: string;
        mailing_id: string;
        calendar_id: string | null;
        allow_speed_to_lead_24h: boolean;
        inbound_webhook_secret_hash: string | null;
      }>(
        db,
        `SELECT id, workspace_id, mailing_id, calendar_id, allow_speed_to_lead_24h, inbound_webhook_secret_hash
           FROM campaigns
          WHERE id = $1`,
        [req.params.campaignId],
      );

      if (!camp) throw notFound('Campanha');
      if (!camp.inbound_webhook_secret_hash || !safeTokenCompare(sha256Hex(providedSecret), camp.inbound_webhook_secret_hash)) {
        throw new HttpError(401, 'Segredo inválido', 'X-Voll-Webhook-Secret não confere com esta campanha.');
      }

      let calendarLike: OperationCalendarLike = DEFAULT_PME_BR_CALENDAR;
      if (camp.calendar_id) {
        const calRow = await one<{
          timezone: string;
          windows: { days: number[]; start: string; end: string }[];
          holiday_policy: 'BLOCK' | 'ALLOW';
        }>(db, `SELECT timezone, windows, holiday_policy FROM calendars WHERE id = $1`, [camp.calendar_id]);
        if (calRow?.windows?.length) {
          calendarLike = {
            timezone: calRow.timezone || 'America/Sao_Paulo',
            windows: calRow.windows,
            holidayPolicy: calRow.holiday_policy,
          };
        }
      }

      const schedule = resolvePmeDispatchSchedule(calendarLike, new Date(), Boolean(camp.allow_speed_to_lead_24h));
      const externalId = body.externalLeadId
        ? `stl_${body.externalLeadId}`
        : `stl_${phoneRes.e164.replace(/\D/g, '')}`;

      const attemptId = await tx(async (c) => {
        const contact = await one<{ id: string }>(
          c,
          `INSERT INTO contacts (workspace_id, external_id, name, attributes)
           VALUES ($1, $2, $3, $4::jsonb)
           ON CONFLICT (workspace_id, external_id) DO UPDATE SET
             name = COALESCE(EXCLUDED.name, contacts.name),
             attributes = contacts.attributes || EXCLUDED.attributes,
             updated_at = now()
           RETURNING id`,
          [
            camp.workspace_id,
            externalId,
            body.name,
            JSON.stringify({
              ...(body.variables ?? {}),
              leadSource: body.source ?? 'WEBHOOK',
              externalLeadId: body.externalLeadId ?? null,
            }),
          ],
        );

        await c.query(
          `INSERT INTO contact_destinations (workspace_id, contact_id, channel_type, address, label, priority, source)
           VALUES ($1, $2, 'VOICE'::channel_type, $3, 'Speed-to-Lead', 1, 'API')
           ON CONFLICT (contact_id, channel_type, address) DO NOTHING`,
          [camp.workspace_id, contact!.id, phoneRes.e164],
        );

        const enrollment = await one<{ id: string }>(
          c,
          `INSERT INTO enrollments (campaign_id, contact_id, state, next_eligible_at, order_key)
           VALUES ($1, $2, 'ACTIVE', $3, 0)
           ON CONFLICT (campaign_id, contact_id, cycle) DO UPDATE SET
             next_eligible_at = LEAST(COALESCE(enrollments.next_eligible_at, EXCLUDED.next_eligible_at), EXCLUDED.next_eligible_at),
             updated_at = now()
           RETURNING id`,
          [camp.id, contact!.id, schedule.scheduledFor.toISOString()],
        ).catch(() => null);

        return enrollment?.id ?? randomUUID();
      });

      return reply.code(202).send({
        accepted: true,
        attemptId,
        dispatchMode: schedule.dispatchMode,
        scheduledFor: schedule.scheduledFor.toISOString(),
      });
    },
  );
}
