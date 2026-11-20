import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  PME_CAMPAIGN_TEMPLATES,
  PmeQuickStartRequestSchema,
  getPmeTemplateById,
  renderPmePrompt,
  resolveConcurrencyForSpeedProfile,
} from '@voll/shared';
import { actor, requireRoles, CAN } from '../auth/context.js';
import { getPool, one, q, tx } from '../db/pool.js';
import { DEFAULT_PME_BR_CALENDAR } from '../engine/calendar.js';
import { materializeEnrollments } from '../engine/materialize.js';
import { audit } from '../lib/audit.js';
import { encryptSecret, sha256Hex } from '../lib/crypto.js';
import { sanitizeBrPhoneToE164 } from '../lib/phone-br.js';
import { parse, unprocessable } from '../lib/problem.js';

export async function pmeRoutes(app: FastifyInstance) {
  app.get('/v1/pme/templates', async (req) => {
    const a = actor(req);
    const db = getPool();

    const [globalTrunk, planRow] = await Promise.all([
      one<{ resource_id: string }>(
        db,
        `SELECT resource_id
           FROM workspace_voice_resources
          WHERE resource_type = 'trunk'
            AND (is_global_default = true OR owner_mode = 'GLOBAL_DEFAULT')
          ORDER BY is_global_default DESC, created_at ASC
          LIMIT 1`,
      ).catch(() => null),
      one<{ max_concurrent_calls: number | null }>(
        db,
        `SELECT max_concurrent_calls FROM tenant_billing_plans WHERE workspace_id = $1`,
        [a.workspaceId],
      ).catch(() => null),
    ]);

    return {
      templates: PME_CAMPAIGN_TEMPLATES.map((t) => ({
        id: t.id,
        name: t.name,
        nicheLabel: t.nicheLabel,
        tooltipDescription: t.tooltipDescription,
        defaultVoiceId: t.defaultVoiceId,
        defaultSpeedProfile: t.defaultSpeedProfile,
        requiredFields: [...t.requiredFields],
        sampleCsvHeaders: [...t.sampleCsvHeaders],
      })),
      defaultTrunkReady: Boolean(globalTrunk?.resource_id),
      maxConcurrentCalls: Math.max(1, Number(planRow?.max_concurrent_calls ?? 2)),
      defaultBusinessHours: DEFAULT_PME_BR_CALENDAR,
    };
  });

  app.post(
    '/v1/pme/campaigns/quick-start',
    { preHandler: requireRoles(...CAN.manageData) },
    async (req, reply) => {
      const body = parse(PmeQuickStartRequestSchema, req.body);
      const a = actor(req);
      const tpl = getPmeTemplateById(body.templateId);

      // Sanitiza telefones brasileiros antes da transação
      const validContacts: Array<{
        name: string;
        phone: string;
        externalId: string;
        variables: Record<string, unknown>;
      }> = [];
      const invalidContacts: Array<{ index: number; name: string; phone: string; reason: string }> = [];
      let sanitizedCount = 0;

      body.contacts.forEach((contact, index) => {
        const res = sanitizeBrPhoneToE164(contact.phone);
        if (!res.valid || !res.e164) {
          invalidContacts.push({
            index,
            name: contact.name,
            phone: contact.phone,
            reason: res.reason ?? 'Número inválido',
          });
          return;
        }
        if (res.wasSanitized) sanitizedCount += 1;
        validContacts.push({
          name: contact.name,
          phone: res.e164,
          externalId: `pme_${res.e164.replace(/\D/g, '')}`,
          variables: contact.variables ?? {},
        });
      });

      if (validContacts.length === 0) {
        throw unprocessable('Nenhum contato com telefone brasileiro válido foi encontrado na lista.', {
          contacts: 'Revise os números (DDD + número ou +55) antes de iniciar.',
        });
      }

      const idempotencyKey = (req.headers['idempotency-key'] as string | undefined)?.slice(0, 200) ?? null;
      const inboundWebhookSecret = `whsec_${randomBytes(24).toString('hex')}`;
      const inboundWebhookSecretHash = sha256Hex(inboundWebhookSecret);
      const outboundWebhookUrl = body.outboundWebhookUrl?.trim() || null;
      const outboundWebhookSecret = outboundWebhookUrl ? `whout_${randomBytes(24).toString('hex')}` : null;
      const outboundWebhookSecretEnc = outboundWebhookSecret ? encryptSecret(outboundWebhookSecret) : null;

      const renderedPrompt = renderPmePrompt(body.templateId, {
        companyName: body.companyName,
        offerDetails: body.offerDetails,
        operatingHoursLabel: body.operatingHoursLabel,
      });

      const voiceAgentId = `pme-agent-${body.templateId.toLowerCase()}-${randomBytes(4).toString('hex')}`;
      const campaignName = body.campaignName?.trim() || `${tpl.name} · ${body.companyName}`;

      const result = await tx(async (c) => {
        // 1. Resolve limite de concorrência do plano e tronco GLOBAL_DEFAULT
        const plan = await one<{ max_concurrent_calls: number | null }>(
          c,
          `SELECT max_concurrent_calls FROM tenant_billing_plans WHERE workspace_id = $1`,
          [a.workspaceId],
        ).catch(() => null);

        const maxConcurrentCalls = Math.max(1, Number(plan?.max_concurrent_calls ?? 2));
        const dialMultiplier = resolveConcurrencyForSpeedProfile(body.speedProfile, maxConcurrentCalls);

        const globalTrunks = await q<{ resource_id: string }>(
          c,
          `SELECT resource_id
             FROM workspace_voice_resources
            WHERE resource_type = 'trunk'
              AND (is_global_default = true OR owner_mode = 'GLOBAL_DEFAULT')
            ORDER BY is_global_default DESC, created_at ASC
            LIMIT 1`,
        ).catch(() => []);
        const trunkIds = globalTrunks.map((t) => t.resource_id);

        // 2. Garante calendário comercial padrão Procon/Anatel (America/Sao_Paulo)
        let cal = await one<{ id: string }>(
          c,
          `SELECT id FROM calendars WHERE workspace_id = $1 AND name = $2 AND archived_at IS NULL LIMIT 1`,
          [a.workspaceId, 'Horário Comercial PME (Brasil)'],
        );
        if (!cal) {
          cal = await one<{ id: string }>(
            c,
            `INSERT INTO calendars (workspace_id, name, description, timezone, windows, holiday_policy, active)
             VALUES ($1, $2, $3, $4, $5::jsonb, $6, true)
             RETURNING id`,
            [
              a.workspaceId,
              'Horário Comercial PME (Brasil)',
              'Janela padrão seg–sex 08h–20h e sáb 08h–14h (Procon/Anatel)',
              DEFAULT_PME_BR_CALENDAR.timezone,
              JSON.stringify(DEFAULT_PME_BR_CALENDAR.windows),
              DEFAULT_PME_BR_CALENDAR.holidayPolicy ?? 'BLOCK',
            ],
          );
        }

        // 3. Cria Lista de Contatos (mailing + version + contacts + destinations + mailing_records)
        const mailing = await one<{ id: string }>(
          c,
          `INSERT INTO mailings (workspace_id, name, created_by, idempotency_key)
           VALUES ($1, $2, $3, $4)
           RETURNING id`,
          [a.workspaceId, `Lista · ${campaignName}`, a.userId, idempotencyKey ? `ml:${idempotencyKey}` : null],
        );

        const fieldMapping = [
          { column: 'nome', target: 'name' },
          { column: 'telefone', target: 'destination', channelType: 'VOICE' },
        ];
        const mv = await one<{ id: string }>(
          c,
          `INSERT INTO mailing_versions (mailing_id, version, field_mapping, headers, total_rows, valid_rows, rejected_rows, rejected_report, created_by)
           VALUES ($1, 1, $2::jsonb, $3::jsonb, $4, $5, $6, $7::jsonb, $8)
           RETURNING id`,
          [
            mailing!.id,
            JSON.stringify(fieldMapping),
            JSON.stringify(['nome', 'telefone']),
            body.contacts.length,
            validContacts.length,
            invalidContacts.length,
            JSON.stringify(invalidContacts),
            a.userId,
          ],
        );

        for (const vc of validContacts) {
          const contactRow = await one<{ id: string }>(
            c,
            `INSERT INTO contacts (workspace_id, external_id, name, attributes)
             VALUES ($1, $2, $3, $4::jsonb)
             ON CONFLICT (workspace_id, external_id) DO UPDATE SET
               name = COALESCE(EXCLUDED.name, contacts.name),
               attributes = contacts.attributes || EXCLUDED.attributes,
               updated_at = now()
             RETURNING id`,
            [a.workspaceId, vc.externalId, vc.name, JSON.stringify(vc.variables)],
          );

          await c.query(
            `INSERT INTO contact_destinations (workspace_id, contact_id, channel_type, address, label, priority, source)
             VALUES ($1, $2, 'VOICE'::channel_type, $3, 'Telefone Principal', 1, 'IMPORT')
             ON CONFLICT (contact_id, channel_type, address) DO NOTHING`,
            [a.workspaceId, contactRow!.id, vc.phone],
          );

          await c.query(
            `INSERT INTO mailing_records (mailing_id, mailing_version_id, contact_id, raw_row)
             VALUES ($1, $2, $3, $4::jsonb)
             ON CONFLICT DO NOTHING`,
            [mailing!.id, mv!.id, contactRow!.id, JSON.stringify({ nome: vc.name, telefone: vc.phone, ...vc.variables })],
          );
        }

        // 4. Resolve jornada e estratégia padrão existentes no workspace
        const jv = await one<{ id: string }>(
          c,
          `SELECT jv.id
             FROM journey_versions jv
             JOIN journeys j ON j.id = jv.journey_id
            WHERE j.workspace_id = $1
            ORDER BY j.created_at ASC, jv.version DESC
            LIMIT 1`,
          [a.workspaceId],
        );
        const sv = await one<{ id: string }>(
          c,
          `SELECT sv.id
             FROM strategy_versions sv
             JOIN strategies s ON s.id = sv.strategy_id
            WHERE s.workspace_id = $1
            ORDER BY s.created_at ASC, sv.version DESC
            LIMIT 1`,
          [a.workspaceId],
        );

        if (!jv || !sv) {
          throw unprocessable(
            'Workspace sem jornada ou estratégia base inicializada. Execute o seed inicial do workspace.',
          );
        }

        // 5. Cria campanha PME já vinculada ao tronco GLOBAL_DEFAULT e calendário comercial
        const businessConfig = {
          companyName: body.companyName,
          offerDetails: body.offerDetails,
          operatingHoursLabel: body.operatingHoursLabel,
          speedProfile: body.speedProfile,
          defaultVoiceId: tpl.defaultVoiceId,
          renderedPrompt,
        };

        const camp = await one<{ id: string }>(
          c,
          `INSERT INTO campaigns (
             workspace_id, name, description, status, mailing_id, journey_version_id,
             strategy_version_id, calendar_id, trunk_ids, dial_multiplier, voice_agent_id,
             idempotency_key, created_by, pme_template_id, pme_business_config,
             allow_speed_to_lead_24h, inbound_webhook_secret_hash, outbound_webhook_url,
             outbound_webhook_secret_enc
           )
           VALUES (
             $1, $2, $3, 'READY'::campaign_status, $4, $5,
             $6, $7, $8, $9, $10,
             $11, $12, $13, $14::jsonb,
             $15, $16, $17, $18
           )
           RETURNING id`,
          [
            a.workspaceId,
            campaignName,
            `${tpl.name} (${tpl.nicheLabel})`,
            mailing!.id,
            jv.id,
            sv.id,
            cal!.id,
            trunkIds,
            dialMultiplier,
            voiceAgentId,
            idempotencyKey,
            a.userId,
            body.templateId,
            JSON.stringify(businessConfig),
            body.allowSpeedToLead24h,
            inboundWebhookSecretHash,
            outboundWebhookUrl,
            outboundWebhookSecretEnc,
          ],
        );

        await materializeEnrollments(c, camp!.id).catch(() => {});

        await audit(c, a, 'pme.campaign.quick_start', 'campaign', camp!.id, {
          after: {
            templateId: body.templateId,
            companyName: body.companyName,
            validContactsCount: validContacts.length,
            sanitizedCount,
            trunkMode: 'GLOBAL_DEFAULT',
            speedProfile: body.speedProfile,
            dialMultiplier,
          },
        });

        return {
          campaignId: camp!.id,
          contactListId: mailing!.id,
        };
      });

      const apiPublicBase = String(process.env.API_PUBLIC_URL || 'http://localhost:3333').replace(/\/+$/, '');

      return reply.code(201).send({
        campaignId: result.campaignId,
        voiceAgentId,
        contactListId: result.contactListId,
        validContactsCount: validContacts.length,
        sanitizedCount,
        invalidContacts,
        trunkMode: 'GLOBAL_DEFAULT' as const,
        inboundSpeedToLeadUrl: `${apiPublicBase}/api/v1/webhooks/campaigns/${result.campaignId}/leads`,
        inboundWebhookSecret,
      });
    },
  );
}
