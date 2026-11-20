import type { FastifyInstance } from 'fastify';
import { AgencyCreateWorkspaceSchema, AgencyUpdateWorkspaceSchema } from '@voll/shared';
import { actor, requireRoles, CAN } from '../auth/context.js';
import { getPool, one, q, tx } from '../db/pool.js';
import { audit } from '../lib/audit.js';
import { forbidden, notFound, parse, unprocessable } from '../lib/problem.js';
import { getPmeBillingSummary } from '../services/pme-quota.js';

async function assertAgencyWorkspace(workspaceId: string) {
  const ws = await one<{
    id: string;
    organization_id: string;
    account_type: string;
    parent_workspace_id: string | null;
  }>(
    getPool(),
    `SELECT id, organization_id, account_type, parent_workspace_id FROM workspaces WHERE id = $1`,
    [workspaceId],
  );
  if (!ws) throw notFound('Workspace');
  if (ws.parent_workspace_id) {
    throw forbidden('Workspaces filhos de clientes PME não podem criar sub-workspaces.');
  }
  if (ws.account_type !== 'AGENCY') {
    throw forbidden('Recurso disponível apenas para workspaces com plano Agência / Parceiro.');
  }
  return ws;
}

export async function agencyRoutes(app: FastifyInstance) {
  app.get('/v1/agency/workspaces', { preHandler: requireRoles(...CAN.manageData) }, async (req) => {
    const a = actor(req);
    await assertAgencyWorkspace(a.workspaceId);

    const db = getPool();
    const poolSummary = await getPmeBillingSummary(db, a.workspaceId);
    const children = await q<{
      id: string;
      name: string;
      active: boolean;
      created_at: string;
      allocated_minutes_cap: number | null;
      max_concurrent_calls: number | null;
      byok_enabled: boolean | null;
      quota_paused_at: string | null;
    }>(
      db,
      `SELECT w.id, w.name, w.active, w.created_at,
              p.allocated_minutes_cap, p.max_concurrent_calls, p.byok_enabled, p.quota_paused_at
         FROM workspaces w
         LEFT JOIN tenant_billing_plans p ON p.workspace_id = w.id
        WHERE w.parent_workspace_id = $1
        ORDER BY w.created_at DESC`,
      [a.workspaceId],
    );

    const items = await Promise.all(
      children.map(async (c) => {
        const s = await getPmeBillingSummary(db, c.id);
        return {
          workspaceId: c.id,
          name: c.name,
          active: c.active,
          createdAt: c.created_at,
          allocatedMinutesCap: c.allocated_minutes_cap ?? 0,
          usedMinutes: s.usedMinutes,
          remainingMinutes: s.remainingMinutes,
          maxConcurrentCalls: c.max_concurrent_calls ?? 2,
          byokEnabled: Boolean(c.byok_enabled),
          pausedByQuota: s.pausedByQuota,
        };
      }),
    );

    return {
      agencyPool: poolSummary,
      items,
    };
  });

  app.post('/v1/agency/workspaces', { preHandler: requireRoles(...CAN.manageData) }, async (req, reply) => {
    const a = actor(req);
    const parent = await assertAgencyWorkspace(a.workspaceId);
    const body = parse(AgencyCreateWorkspaceSchema, req.body);

    const created = await tx(async (c) => {
      const ws = await one<{ id: string; name: string }>(
        c,
        `INSERT INTO workspaces (organization_id, name, is_master, active, plan_code, parent_workspace_id, account_type)
         VALUES ($1, $2, false, true, 'STARTER', $3, 'PME')
         RETURNING id, name`,
        [parent.organization_id, body.name, parent.id],
      );

      await c.query(
        `INSERT INTO tenant_billing_plans (
           workspace_id, plan_name, plan_tier, billing_mode, monthly_included_minutes,
           allocated_minutes_cap, max_concurrent_calls, byok_enabled, subscription_status
         )
         VALUES ($1, $2, 'STARTER', 'PREPAID', $3, $3, $4, $5, 'ACTIVE')
         ON CONFLICT (workspace_id) DO UPDATE SET
           allocated_minutes_cap = EXCLUDED.allocated_minutes_cap,
           max_concurrent_calls = EXCLUDED.max_concurrent_calls,
           byok_enabled = EXCLUDED.byok_enabled`,
        [ws!.id, `Cliente Agência · ${body.name}`, body.allocatedMinutesCap, body.maxConcurrentCalls, body.byokEnabled],
      );

      // Concede acesso administrativo ao criador da Agência no workspace filho
      await c.query(
        `INSERT INTO user_workspaces (user_id, workspace_id, role, is_default)
         VALUES ($1, $2, 'ADMIN', false)
         ON CONFLICT (user_id, workspace_id) DO NOTHING`,
        [a.userId, ws!.id],
      );

      await audit(c, a, 'agency.workspace.create', 'workspace', ws!.id, {
        after: {
          parentWorkspaceId: parent.id,
          name: body.name,
          allocatedMinutesCap: body.allocatedMinutesCap,
          maxConcurrentCalls: body.maxConcurrentCalls,
          byokEnabled: body.byokEnabled,
        },
      });

      return ws!;
    });

    return reply.code(201).send({
      workspaceId: created.id,
      parentWorkspaceId: parent.id,
      name: created.name,
      allocatedMinutesCap: body.allocatedMinutesCap,
      maxConcurrentCalls: body.maxConcurrentCalls,
      byokEnabled: body.byokEnabled,
    });
  });

  app.patch<{ Params: { childId: string } }>(
    '/v1/agency/workspaces/:childId',
    { preHandler: requireRoles(...CAN.manageData) },
    async (req) => {
      const a = actor(req);
      await assertAgencyWorkspace(a.workspaceId);
      const body = parse(AgencyUpdateWorkspaceSchema, req.body);

      const updated = await tx(async (c) => {
        const child = await one<{ id: string; name: string; active: boolean }>(
          c,
          `SELECT id, name, active FROM workspaces WHERE id = $1 AND parent_workspace_id = $2 FOR UPDATE`,
          [req.params.childId, a.workspaceId],
        );
        if (!child) throw notFound('Workspace filho');

        if (body.name !== undefined || body.active !== undefined) {
          await c.query(
            `UPDATE workspaces SET name = COALESCE($2, name), active = COALESCE($3, active) WHERE id = $1`,
            [child.id, body.name ?? null, body.active ?? null],
          );
        }

        if (
          body.allocatedMinutesCap !== undefined ||
          body.maxConcurrentCalls !== undefined ||
          body.byokEnabled !== undefined
        ) {
          await c.query(
            `UPDATE tenant_billing_plans
                SET allocated_minutes_cap = COALESCE($2, allocated_minutes_cap),
                    monthly_included_minutes = COALESCE($2, monthly_included_minutes),
                    max_concurrent_calls = COALESCE($3, max_concurrent_calls),
                    byok_enabled = COALESCE($4, byok_enabled),
                    quota_paused_at = CASE WHEN $2 IS NOT NULL THEN NULL ELSE quota_paused_at END,
                    updated_at = now()
              WHERE workspace_id = $1`,
            [
              child.id,
              body.allocatedMinutesCap ?? null,
              body.maxConcurrentCalls ?? null,
              body.byokEnabled ?? null,
            ],
          );
        }

        await audit(c, a, 'agency.workspace.update', 'workspace', child.id, { after: body });
        return getPmeBillingSummary(c, child.id);
      });

      return updated;
    },
  );
}
