/**
 * Área Telefonia Multi-Tenant (Voll Connect integrado):
 * Proxy autenticado e isolado por empresa (workspace) para o cluster de voz (`voice-app`),
 * com Troncos Default (read-only/mascarados), Troncos & Chaves IA BYOK por tenant,
 * idempotência na originação e sanitização estrita (tempo-apenas para clientes).
 */
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  InboundRouteSimulateSchema,
  InboundRouteUpsertSchema,
  isReadOnlyRole,
  isSuperAdminRole,
  PublicWebRtcOfferSchema,
  type VoiceAgentUsageSummary,
  type VoiceRoutingSource,
} from '@voll/shared';
import { getPool, one, q } from '../db/pool.js';
import { actor, requireRoles, CAN } from '../auth/context.js';
import { HttpError, parse } from '../lib/problem.js';
import { audit } from '../lib/audit.js';
import { decryptSecret, encryptSecret, maskSecret } from '../lib/crypto.js';
import { idempotencyGuard } from '../lib/idempotency.js';
import { loadWorkspaceTrunkSnapshot } from '../engine/trunk-capacity.js';
import { computeSetupSteps, loadSetupSnapshot } from '../lib/telephony-setup.js';
import { verifyEphemeralDemoToken } from '../services/public-demo.js';

const DEFAULT_TIMEOUT_MS = 8000;
const LONG_TIMEOUT_MS = 20000;
const enc = encodeURIComponent;

type VoiceResourceType = 'agent' | 'trunk' | 'extension' | 'route' | 'outbound_route';

type ResourceOwnership = {
  resource_id: string;
  workspace_id: string | null;
  is_global_default: boolean;
  owner_mode: 'GLOBAL_DEFAULT' | 'TENANT_BYOK';
};

async function getMasterWorkspaceId(): Promise<string | null> {
  const row = await one<{ id: string }>(
    getPool(),
    `SELECT id FROM workspaces ORDER BY COALESCE(is_master, false) DESC, created_at ASC LIMIT 1`,
  ).catch(() => null);
  return row?.id ?? null;
}

export async function syncAndFetchOwnership(
  type: VoiceResourceType,
  gatewayItems: any[],
): Promise<Map<string, ResourceOwnership>> {
  const pool = getPool();
  const rows = await q<ResourceOwnership>(
    pool,
    `SELECT resource_id, workspace_id, is_global_default, owner_mode
       FROM workspace_voice_resources
      WHERE resource_type = $1`,
    [type],
  ).catch(() => []);

  const map = new Map<string, ResourceOwnership>();
  for (const r of rows) map.set(r.resource_id, r);

  const missingIds = gatewayItems
    .map((it) => String(it?.id ?? it?.extension ?? it?.name ?? '').trim())
    .filter((id) => id && !map.has(id));

  if (missingIds.length > 0) {
    const masterId = await getMasterWorkspaceId();
    const defaultAsGlobal = type === 'trunk';
    for (const rid of missingIds) {
      await pool
        .query(
          `INSERT INTO workspace_voice_resources (resource_type, resource_id, workspace_id, is_global_default, owner_mode)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (resource_type, resource_id) DO NOTHING`,
          [
            type,
            rid,
            defaultAsGlobal ? null : masterId,
            defaultAsGlobal,
            defaultAsGlobal ? 'GLOBAL_DEFAULT' : 'TENANT_BYOK',
          ],
        )
        .catch(() => {});

      map.set(rid, {
        resource_id: rid,
        workspace_id: defaultAsGlobal ? null : masterId,
        is_global_default: defaultAsGlobal,
        owner_mode: defaultAsGlobal ? 'GLOBAL_DEFAULT' : 'TENANT_BYOK',
      });
    }
  }

  return map;
}

async function getWorkspaceResourceIds(workspaceId: string, type: VoiceResourceType): Promise<Set<string>> {
  const rows = await q<{ resource_id: string }>(
    getPool(),
    `SELECT resource_id FROM workspace_voice_resources WHERE resource_type = $1 AND workspace_id = $2`,
    [type, workspaceId],
  ).catch(() => []);
  return new Set(rows.map((r) => r.resource_id));
}

async function assertCanCreateOrModifyResource(
  type: VoiceResourceType,
  resourceId: string,
  workspaceId: string,
  role: string,
  requestedGlobalDefault = false,
) {
  const isSuper = isSuperAdminRole(role);
  if (requestedGlobalDefault && !isSuper) {
    throw new HttpError(403, 'Acesso restrito ao Super Admin', 'Somente Super Admin pode publicar Troncos Globais Default.');
  }

  const existing = await one<ResourceOwnership>(
    getPool(),
    `SELECT resource_id, workspace_id, is_global_default, owner_mode
       FROM workspace_voice_resources
      WHERE resource_type = $1 AND resource_id = $2`,
    [type, resourceId],
  ).catch(() => null);

  if (!existing) return;
  if (existing.is_global_default && !isSuper) {
    throw new HttpError(403, 'Recurso global protegido', 'Este tronco padrão da plataforma está em modo somente-leitura.');
  }
  if (!existing.is_global_default && existing.workspace_id && existing.workspace_id !== workspaceId) {
    throw new HttpError(403, 'Conflito multi-tenant', 'Este recurso pertence a outra empresa.');
  }
}

async function upsertResourceOwnership(
  type: VoiceResourceType,
  resourceId: string,
  workspaceId: string,
  isGlobalDefault: boolean,
) {
  await getPool().query(
    `INSERT INTO workspace_voice_resources (resource_type, resource_id, workspace_id, is_global_default, owner_mode, updated_at)
     VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (resource_type, resource_id) DO UPDATE
     SET workspace_id = EXCLUDED.workspace_id,
         is_global_default = EXCLUDED.is_global_default,
         owner_mode = EXCLUDED.owner_mode,
         updated_at = now()`,
    [
      type,
      resourceId,
      isGlobalDefault ? null : workspaceId,
      isGlobalDefault,
      isGlobalDefault ? 'GLOBAL_DEFAULT' : 'TENANT_BYOK',
    ],
  );
}

function sanitizeCallItem(item: any, isSuper: boolean) {
  if (!item || typeof item !== 'object') return item;
  if (isSuper) return item;
  const {
    costUsd: _c1,
    costBrl: _c2,
    aiCostUsd: _c3,
    aiCostBrl: _c4,
    inputTokens: _t1,
    outputTokens: _t2,
    totalTokens: _t3,
    tokens: _t4,
    costBreakdown: _cb,
    billing: _b,
    ...rest
  } = item;
  return rest;
}

function sanitizeTrunkForTenant(trunk: any, own: ResourceOwnership | undefined, isSuper: boolean, isReadOnly = false) {
  const isGlobal = Boolean(own?.is_global_default);
  const readOnly = isReadOnly || (isGlobal && !isSuper);
  if (isGlobal && !isSuper) {
    return {
      ...trunk,
      ownerMode: 'GLOBAL_DEFAULT',
      isGlobalDefault: true,
      readOnly: true,
      username: trunk.username ? maskSecret(String(trunk.username)) : 'Configuração Gerenciada',
      password: '',
      authPassword: '',
      secret: '',
    };
  }
  return {
    ...trunk,
    ownerMode: isGlobal ? 'GLOBAL_DEFAULT' : 'TENANT_BYOK',
    isGlobalDefault: isGlobal,
    readOnly,
    password: '',
    authPassword: '',
    secret: '',
  };
}

function extractRecordingTenantId(recordingId: string): string | null {
  const clean = String(recordingId || '').trim().replace(/\.(wav|txt)$/i, '');
  const dated = clean.match(/^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}_([^_]+)_/);
  if (dated) return dated[1];
  const simple = clean.match(/^([a-z0-9-]+)_[^_]+$/i);
  if (simple) return simple[1];
  return null;
}

function recordingMatchesAgent(recordingId: string, agentIds: Set<string>, isMasterWorkspace: boolean): boolean {
  if (agentIds.size === 0) return false;
  const tid = extractRecordingTenantId(recordingId);
  if (tid) return agentIds.has(tid);
  return isMasterWorkspace && !recordingId.includes('_');
}

async function ensureOwnershipSynced(workspaceId: string, type: VoiceResourceType, gwPath: string, listKey: string) {
  const raw = await proxyJson(workspaceId, gwPath).catch(() => ({}));
  const list = Array.isArray(raw?.[listKey]) ? raw[listKey] : [];
  await syncAndFetchOwnership(type, list);
  return list;
}

async function assertCallOwnership(workspaceId: string, callId: string, role: string) {
  const [call, tenantsRaw] = await Promise.all([
    proxyJson(workspaceId, `/v1/calls/${enc(callId)}`),
    proxyJson(workspaceId, '/v1/tenants').catch(() => ({ tenants: [] })),
  ]);
  await syncAndFetchOwnership('agent', tenantsRaw?.tenants ?? []);
  const [allowedAgents, allowedExts, masterId] = await Promise.all([
    getWorkspaceResourceIds(workspaceId, 'agent'),
    getWorkspaceResourceIds(workspaceId, 'extension'),
    getMasterWorkspaceId(),
  ]);
  const tid = String(call?.tenantId || '').trim();
  const isMaster = masterId === workspaceId;
  const ownsByAgent = tid ? allowedAgents.has(tid) : (isMaster && allowedAgents.size === 0 && isSuperAdminRole(role));
  const ownsByExt = allowedExts.has(String(call?.caller || '')) || allowedExts.has(String(call?.called || ''));
  if (!ownsByAgent && !ownsByExt) {
    throw new HttpError(403, 'Acesso negado à chamada', 'Esta chamada pertence a outra empresa.');
  }
  return call;
}

async function computeWorkspaceCallDurationStats(workspaceId: string, gatewayCallsHistory: any[]) {
  const agentIds = await getWorkspaceResourceIds(workspaceId, 'agent');
  const filtered = gatewayCallsHistory.filter((h) => agentIds.has(String(h?.tenantId || 'default')));
  const monthStart = new Date();
  monthStart.setUTCDate(1);
  monthStart.setUTCHours(0, 0, 0, 0);
  const monthItems = filtered.filter((h) => {
    const dt = new Date(h?.startedAt || h?.endedAt || 0).getTime();
    return Number.isFinite(dt) && dt >= monthStart.getTime();
  });
  const monthDurationSec = monthItems.reduce((acc, h) => acc + Math.max(0, Number(h?.durationSec ?? 0)), 0);
  return {
    monthDurationSec,
    monthCallsCount: monthItems.length,
    totalCallsCount: filtered.length,
  };
}

export async function gatewayFor(workspaceId: string): Promise<{ baseUrl: string; token: string }> {
  const ep = await one<{ config: any }>(
    getPool(),
    `SELECT config FROM workspace_channel_endpoints WHERE workspace_id=$1`,
    [workspaceId],
  ).catch(() => null);

  let baseUrl = String(ep?.config?.voice?.voiceAppBaseUrl || '').trim();
  let token = String(ep?.config?.voice?.voiceAppToken || '').trim();

  if (!baseUrl) {
    const c = await one<{ config: any }>(
      getPool(),
      `SELECT config FROM connections WHERE workspace_id=$1 AND provider='VOICE_APP' AND config->>'voiceAppBaseUrl' <> '' ORDER BY active DESC, created_at LIMIT 1`,
      [workspaceId],
    ).catch(() => null);
    baseUrl = String(c?.config?.voiceAppBaseUrl || '').trim();
    token ||= String(c?.config?.voiceAppToken || '').trim();
  }

  if (!baseUrl) {
    baseUrl = String(process.env.VOICE_APP_BASE_URL || '').trim();
  }
  token ||= String(process.env.VOICE_APP_TOKEN || process.env.API_AUTH_TOKEN || '').trim();

  if (!baseUrl) {
    throw new HttpError(
      409,
      'Gateway de voz não configurado',
      'Informe o endereço do gateway em Canais > Endereços técnicos ou configure VOICE_APP_BASE_URL.',
    );
  }
  return { baseUrl: baseUrl.replace(/\/+$/, ''), token };
}

async function callGateway(
  workspaceId: string,
  path: string,
  init: RequestInit = {},
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<Response> {
  const gw = await gatewayFor(workspaceId);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(`${gw.baseUrl}${path}`, {
      ...init,
      headers: {
        Accept: 'application/json',
        ...(gw.token ? { Authorization: `Bearer ${gw.token}` } : {}),
        ...(init.headers ?? {}),
      },
      signal: controller.signal,
    });
  } catch (err: any) {
    throw new HttpError(
      502,
      'Gateway de voz indisponível',
      err?.name === 'AbortError' ? 'Tempo esgotado ao falar com o gateway de voz.' : String(err?.message ?? err),
    );
  } finally {
    clearTimeout(timer);
  }
}

export async function proxyJson(
  workspaceId: string,
  path: string,
  init?: RequestInit,
  timeoutMs = DEFAULT_TIMEOUT_MS,
) {
  const res = await callGateway(workspaceId, path, init, timeoutMs);
  const text = await res.text();
  let body: any = {};
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = { message: text };
    }
  }
  if (!res.ok) {
    const status = res.status >= 400 && res.status < 500 ? res.status : 502;
    throw new HttpError(status, 'Gateway de voz recusou', body?.message || body?.error || `HTTP ${res.status}`);
  }
  return body;
}

type CrosstalkMode = 'atual' | 'wespeaker' | 'ecapa' | 'none';

export type AudioFiltersConfig = {
  crosstalkMode: CrosstalkMode;
  crosstalkRatio: number;
  crosstalkDynamicEcapaEnabled: boolean;
  aecSonarEnabled: boolean;
  energyVadEnabled: boolean;
  noiseSuppressionEnabled: boolean;
  inputGainAttenuationEnabled: boolean;
  bargeinEnabled: boolean;
  bargeinLevel: number;
  bargeinGraceEnabled: boolean;
  bargeinGraceSec: number;
  frameVadEnabled: boolean;
  firAntialiasingEnabled: boolean;
};

const DEFAULT_AUDIO_FILTERS: AudioFiltersConfig = {
  crosstalkMode: 'atual',
  crosstalkRatio: 0.45,
  crosstalkDynamicEcapaEnabled: true,
  aecSonarEnabled: true,
  energyVadEnabled: true,
  noiseSuppressionEnabled: false,
  inputGainAttenuationEnabled: true,
  bargeinEnabled: true,
  bargeinLevel: 3,
  bargeinGraceEnabled: true,
  bargeinGraceSec: 8,
  frameVadEnabled: true,
  firAntialiasingEnabled: true,
};

function normalizeCrosstalkMode(raw: unknown, fallback: CrosstalkMode = 'atual'): CrosstalkMode {
  const s = String(raw ?? '').toLowerCase().trim();
  if (s === 'dsp' || s === 'atual') return 'atual';
  if (s === 'wespeaker' || s === 'ecapa' || s === 'none') return s;
  return fallback;
}

function normalizeAudioFilters(raw: unknown, base: AudioFiltersConfig = DEFAULT_AUDIO_FILTERS): AudioFiltersConfig {
  const src = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const bool = (key: keyof AudioFiltersConfig, fb: boolean) =>
    typeof src[key] === 'boolean' ? (src[key] as boolean) : fb;
  const num = (key: keyof AudioFiltersConfig, fb: number, min: number, max: number) => {
    const n = Number(src[key]);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fb;
  };
  const bargeinEnabled = bool('bargeinEnabled', base.bargeinEnabled);
  const rawLevel = num('bargeinLevel', base.bargeinLevel, 0, 5);
  const bargeinLevel = bargeinEnabled ? (rawLevel > 0 ? Math.round(rawLevel) : 3) : 0;
  const bargeinGraceEnabled = bool('bargeinGraceEnabled', base.bargeinGraceEnabled);
  const rawGrace = num('bargeinGraceSec', base.bargeinGraceSec, 0, 30);
  const bargeinGraceSec = bargeinGraceEnabled ? (rawGrace > 0 ? Math.round(rawGrace) : 8) : 0;

  return {
    crosstalkMode: normalizeCrosstalkMode(src.crosstalkMode, base.crosstalkMode),
    crosstalkRatio: Number(num('crosstalkRatio', base.crosstalkRatio, 0.15, 0.85).toFixed(2)),
    crosstalkDynamicEcapaEnabled: bool('crosstalkDynamicEcapaEnabled', base.crosstalkDynamicEcapaEnabled),
    aecSonarEnabled: bool('aecSonarEnabled', base.aecSonarEnabled),
    energyVadEnabled: bool('energyVadEnabled', base.energyVadEnabled),
    noiseSuppressionEnabled: bool('noiseSuppressionEnabled', base.noiseSuppressionEnabled),
    inputGainAttenuationEnabled: bool('inputGainAttenuationEnabled', base.inputGainAttenuationEnabled),
    bargeinEnabled,
    bargeinLevel,
    bargeinGraceEnabled,
    bargeinGraceSec,
    frameVadEnabled: bool('frameVadEnabled', base.frameVadEnabled),
    firAntialiasingEnabled: bool('firAntialiasingEnabled', base.firAntialiasingEnabled),
  };
}

export const PUBLIC_WEBRTC_LONG_TIMEOUT_MS = LONG_TIMEOUT_MS;

function matchInboundPattern(pattern: unknown, value: unknown, normalizePhone: boolean): boolean {
  const rawP = String(pattern ?? '*').trim().replace(/\/+$/, '');
  const rawV = String(value ?? '').trim().replace(/\/+$/, '');
  if (!rawP || rawP === '*') return true;
  if (!rawV) return false;
  const cleanPhone = (s: string) => s.replace(/^sip:/i, '').replace(/@.*$/, '').replace(/^\+/, '').trim();
  const p = normalizePhone ? cleanPhone(rawP) : rawP.toLowerCase();
  const v = normalizePhone ? cleanPhone(rawV) : rawV.toLowerCase();
  if (p.startsWith('re:')) {
    try {
      return new RegExp(rawP.slice(3), 'i').test(v);
    } catch {
      return false;
    }
  }
  if (p.endsWith('*')) return v.startsWith(p.slice(0, -1));
  return v === p;
}

export type InboundVoiceRoutingResolution = {
  tenantId: string | null;
  source: VoiceRoutingSource;
  matchedRule: any | null;
  trace: Array<{ rule: string; name?: string; matched: boolean; reason: string }>;
};

export async function resolveInboundVoiceRouting(ctx: {
  workspaceId: string;
  channelType: 'VOICE' | 'WEBRTC';
  connectionId?: string | null;
  trunkId?: string | null;
  did?: string | null;
  callerId?: string | null;
  origin?: string | null;
  channelDefaultTenantId?: string | null;
}): Promise<InboundVoiceRoutingResolution> {
  const trace: Array<{ rule: string; name?: string; matched: boolean; reason: string }> = [];
  const rawRoutes = await proxyJson(ctx.workspaceId, '/v1/routes').catch(() => null);
  const routes = Array.isArray(rawRoutes?.routes) ? rawRoutes.routes : [];

  if (routes.length > 0) {
    const ownership = await syncAndFetchOwnership('route', routes);
    const agentOwnership = await syncAndFetchOwnership('agent', []);
    const workspaceRoutes = routes
      .filter((r: any) => ownership.get(String(r?.id ?? ''))?.workspace_id === ctx.workspaceId)
      .sort((a: any, b: any) => Number(a?.priority ?? 9999) - Number(b?.priority ?? 9999));

    for (const r of workspaceRoutes) {
      if (r?.active === false) {
        trace.push({ rule: String(r.id), name: r.name, matched: false, reason: 'inativa' });
        continue;
      }
      const rCh = String(r?.channelType || '*').trim();
      const rConn = String(r?.connectionId || '*').trim();
      const rTrunk = String(r?.trunkId || '*').trim();
      const okChannel = rCh === '*' || rCh === ctx.channelType;
      const okConn = rConn === '*' || (Boolean(ctx.connectionId) && rConn === ctx.connectionId);
      const okTrunk = rTrunk === '*' || (Boolean(ctx.trunkId) && rTrunk === ctx.trunkId);
      const okDid = matchInboundPattern(r?.didPattern, ctx.did, true);
      const okCaller = matchInboundPattern(r?.callerPattern, ctx.callerId, true);
      const okOrigin = matchInboundPattern(r?.originPattern, ctx.origin, false);
      const matched = okChannel && okConn && okTrunk && okDid && okCaller && okOrigin;
      trace.push({
        rule: String(r.id),
        name: r.name,
        matched,
        reason: matched
          ? 'casou'
          : `não casou (${[
              !okChannel && 'canal',
              !okConn && 'conexão',
              !okTrunk && 'tronco',
              !okDid && 'DID',
              !okCaller && 'caller',
              !okOrigin && 'origem',
            ]
              .filter(Boolean)
              .join(', ')})`,
      });
      if (matched && r?.tenantId) {
        const tid = String(r.tenantId).trim();
        const own = agentOwnership.get(tid);
        if (own && own.workspace_id && own.workspace_id !== ctx.workspaceId && !own.is_global_default) {
          continue;
        }
        return { tenantId: tid, source: 'inbound_route', matchedRule: r, trace };
      }
    }
  }

  const chDefault = String(ctx.channelDefaultTenantId ?? '').trim();
  if (chDefault) {
    const valid = await resolveWorkspaceVoiceAgent(ctx.workspaceId, chDefault);
    if (valid) return { tenantId: valid, source: 'channel_default', matchedRule: null, trace };
  }

  const wsDefault = await resolveWorkspaceVoiceAgent(ctx.workspaceId, null);
  if (wsDefault) return { tenantId: wsDefault, source: 'workspace_default', matchedRule: null, trace };
  return { tenantId: null, source: 'none', matchedRule: null, trace };
}

export async function resolveWorkspaceVoiceAgent(
  workspaceId: string,
  configuredTenantId?: string | null,
): Promise<string | null> {
  const preferred = String(configuredTenantId ?? '').trim();
  if (preferred) {
    const own = await one<{ workspace_id: string | null; is_global_default: boolean }>(
      getPool(),
      `SELECT workspace_id, is_global_default
         FROM workspace_voice_resources
        WHERE resource_type = 'agent' AND resource_id = $1`,
      [preferred],
    ).catch(() => null);
    if (own && own.workspace_id && own.workspace_id !== workspaceId && !own.is_global_default) {
      throw new HttpError(403, 'Agente de voz inválido', 'O agente vinculado ao canal pertence a outro workspace.');
    }
    return preferred;
  }

  const fallback = await one<{ resource_id: string }>(
    getPool(),
    `SELECT resource_id
       FROM workspace_voice_resources
      WHERE resource_type = 'agent'
        AND (workspace_id = $1 OR is_global_default = true)
      ORDER BY (workspace_id = $1) DESC, created_at ASC
      LIMIT 1`,
    [workspaceId],
  ).catch(() => null);
  return fallback?.resource_id ?? null;
}

const publicWebRtcCallWorkspace = new Map<string, { workspaceId: string; expiresAt: number }>();
const publicOfferIpHits = new Map<string, number[]>();

function checkPublicOfferRateLimit(ip: string, limit = 20, windowMs = 60_000): boolean {
  const now = Date.now();
  const hits = (publicOfferIpHits.get(ip) ?? []).filter((t) => now - t < windowMs);
  if (hits.length >= limit) {
    publicOfferIpHits.set(ip, hits);
    return false;
  }
  hits.push(now);
  publicOfferIpHits.set(ip, hits);
  if (publicOfferIpHits.size > 2000) {
    for (const [k, list] of publicOfferIpHits) {
      if (list.every((t) => now - t >= windowMs)) publicOfferIpHits.delete(k);
    }
  }
  return true;
}

function extractRequestOrigin(req: any): string {
  const rawOrigin = String(req.headers?.origin || '').trim().replace(/\/+$/, '');
  if (rawOrigin) return rawOrigin;
  const referer = String(req.headers?.referer || '').trim();
  if (referer) {
    try {
      return new URL(referer).origin;
    } catch {
      return '';
    }
  }
  return '';
}

async function fetchWidgetScript(): Promise<string> {
  const masterId = await getMasterWorkspaceId();
  const baseUrl = String(process.env.VOICE_APP_BASE_URL || '').trim().replace(/\/+$/, '');
  let res: Response;
  if (masterId) {
    res = await callGateway(masterId, '/voll-voice-widget.js');
  } else if (baseUrl) {
    const token = String(process.env.VOICE_APP_TOKEN || process.env.API_AUTH_TOKEN || '').trim();
    res = await fetch(`${baseUrl}/voll-voice-widget.js`, {
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
  } else {
    throw new HttpError(503, 'Widget WebRTC indisponível', 'Gateway de voz não configurado.');
  }
  if (!res.ok) {
    throw new HttpError(res.status === 404 ? 404 : 502, 'Widget WebRTC indisponível', `HTTP ${res.status}`);
  }
  return res.text();
}

async function resolvePublicCallWorkspace(callId: string, req: any): Promise<string | null> {
  const cached = publicWebRtcCallWorkspace.get(callId);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.workspaceId;
  }
  const widgetKey = String(req.headers?.['x-widget-key'] || '').trim();
  if (widgetKey) {
    const row = await one<{ workspace_id: string }>(
      getPool(),
      `SELECT workspace_id FROM connections WHERE channel_type='WEBRTC'::channel_type AND config->>'publicWidgetKey'=$1 LIMIT 1`,
      [widgetKey],
    ).catch(() => null);
    if (row?.workspace_id) return row.workspace_id;
  }
  return getMasterWorkspaceId();
}

export function jsonInit(method: string, body?: unknown): RequestInit {
  if (body === undefined || method === 'GET' || method === 'HEAD') {
    return { method };
  }
  return {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

export async function telephonyPublicRoutes(app: FastifyInstance) {
  app.get('/telephony/webrtc/widget.js', async (_req, reply) => {
    const script = await fetchWidgetScript();
    reply.header('Content-Type', 'application/javascript; charset=utf-8');
    return reply.send(script);
  });

  app.options('/public/webrtc/*', async (_req, reply) => {
    reply
      .header('Access-Control-Allow-Origin', '*')
      .header('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
      .header('Access-Control-Allow-Headers', 'Content-Type, X-WebRTC-Control-Token, X-Widget-Key')
      .code(204);
    return reply.send();
  });

  app.get('/public/webrtc/widget.js', async (_req, reply) => {
    const script = await fetchWidgetScript();
    reply
      .header('Content-Type', 'application/javascript; charset=utf-8')
      .header('Access-Control-Allow-Origin', '*')
      .header('Cache-Control', 'no-store');
    return reply.send(script);
  });

  app.post('/public/webrtc/offer', async (req, reply) => {
    reply.header('Access-Control-Allow-Origin', '*');
    const clientIp =
      String(req.headers['x-forwarded-for'] ?? '')
        .split(',')[0]
        ?.trim() ||
      req.ip ||
      'unknown';
    if (!checkPublicOfferRateLimit(clientIp)) {
      throw new HttpError(429, 'Limite excedido', 'Muitas tentativas de conexão WebRTC. Aguarde um minuto.');
    }

    const body = parse(PublicWebRtcOfferSchema, req.body);
    const conn = await one<{ id: string; workspace_id: string; active: boolean; config: any }>(
      getPool(),
      `SELECT id, workspace_id, active, config
         FROM connections
        WHERE channel_type = 'WEBRTC'::channel_type
          AND config->>'publicWidgetKey' = $1
        LIMIT 1`,
      [body.publicWidgetKey],
    );
    if (!conn) {
      throw new HttpError(401, 'Chave do widget inválida', 'Chave pública WebRTC não reconhecida.');
    }
    if (!conn.active) {
      throw new HttpError(403, 'Canal WebRTC inativo', 'Este canal WebRTC está desabilitado no momento.');
    }
    const mode = conn.config?.webrtcMode ?? 'BOTH';
    if (mode === 'WHATSAPP_CALLING') {
      throw new HttpError(403, 'Modo Web desabilitado', 'Este canal WebRTC opera somente para WhatsApp Calling.');
    }

    const requestOrigin = extractRequestOrigin(req);
    const allowedOrigins: string[] = Array.isArray(conn.config?.allowedOrigins) ? conn.config.allowedOrigins : [];
    if (allowedOrigins.length > 0 && !allowedOrigins.includes('*')) {
      if (!requestOrigin || !allowedOrigins.includes(requestOrigin)) {
        throw new HttpError(403, 'Origem não autorizada', 'Domínio de origem não permitido para este widget.');
      }
    }

    const routing = await resolveInboundVoiceRouting({
      workspaceId: conn.workspace_id,
      channelType: 'WEBRTC',
      connectionId: conn.id,
      callerId: body.caller || 'web-visitor',
      origin: requestOrigin,
      channelDefaultTenantId: conn.config?.tenantId,
    });
    if (!routing.tenantId) {
      throw new HttpError(
        422,
        'Agente de voz pendente',
        'Vincule um agente de voz ao canal WebRTC em Configuração → Canais antes de atender chamadas.',
      );
    }

    const demoTokenHeader =
      typeof req.headers['x-voll-demo-token'] === 'string' ? req.headers['x-voll-demo-token'].trim() : '';
    const demoPayload = demoTokenHeader ? verifyEphemeralDemoToken(demoTokenHeader) : null;
    if (demoTokenHeader && !demoPayload) {
      throw new HttpError(401, 'Token de demonstração inválido', 'A sessão de demonstração expirou. Clique novamente para iniciar.');
    }

    const gwRes = await proxyJson(
      conn.workspace_id,
      '/v1/webrtc/offer',
      jsonInit('POST', {
        tenantId: routing.tenantId,
        sdpOffer: body.sdpOffer,
        caller: body.caller || 'web-visitor',
        ...(demoPayload ? { maxDurationSec: demoPayload.maxDurationSec } : {}),
        metadata: {
          ...(body.metadata ?? {}),
          source: demoPayload ? 'public_demo_showcase' : 'web_widget',
          connectionId: conn.id,
          workspaceId: conn.workspace_id,
          agentSource: routing.source,
          ...(demoPayload ? { demoSessionId: demoPayload.sid, maxDurationSec: demoPayload.maxDurationSec } : {}),
          ...(routing.matchedRule?.id ? { routeId: routing.matchedRule.id } : {}),
        },
      }),
      LONG_TIMEOUT_MS,
    );

    if (gwRes?.callId) {
      publicWebRtcCallWorkspace.set(String(gwRes.callId), {
        workspaceId: conn.workspace_id,
        expiresAt: Date.now() + 2 * 60 * 60 * 1000,
      });
    }
    return gwRes;
  });

  app.post<{ Params: { callId: string } }>('/public/webrtc/:callId/ice', async (req, reply) => {
    reply.header('Access-Control-Allow-Origin', '*');
    const workspaceId = await resolvePublicCallWorkspace(req.params.callId, req);
    if (!workspaceId) {
      throw new HttpError(404, 'Sessão WebRTC não encontrada', 'Sessão expirada ou inexistente.');
    }
    const controlToken = String(req.headers['x-webrtc-control-token'] || (req.body as any)?.controlToken || '').trim();
    return proxyJson(workspaceId, `/v1/webrtc/${enc(req.params.callId)}/ice`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(controlToken ? { 'X-WebRTC-Control-Token': controlToken } : {}),
      },
      body: JSON.stringify(req.body ?? {}),
    });
  });

  app.delete<{ Params: { callId: string } }>('/public/webrtc/:callId', async (req, reply) => {
    reply.header('Access-Control-Allow-Origin', '*');
    const workspaceId = await resolvePublicCallWorkspace(req.params.callId, req);
    if (!workspaceId) {
      throw new HttpError(404, 'Sessão WebRTC não encontrada', 'Sessão expirada ou inexistente.');
    }
    const controlToken = String(req.headers['x-webrtc-control-token'] || (req.query as any)?.controlToken || '').trim();
    const out = await proxyJson(workspaceId, `/v1/webrtc/${enc(req.params.callId)}`, {
      method: 'DELETE',
      headers: controlToken ? { 'X-WebRTC-Control-Token': controlToken } : undefined,
    });
    publicWebRtcCallWorkspace.delete(req.params.callId);
    return out;
  });
}

export async function telephonyRoutes(app: FastifyInstance) {
  const manageGuard = { preHandler: requireRoles(...CAN.admin) };
  const operateGuard = { preHandler: requireRoles(...CAN.supervise, ...CAN.operate) };

  // ---------------- Status, Cluster & Features ----------------
  app.get<{ Querystring: { mode?: string } }>('/telephony/setup-status', async (req) => {
    const a = actor(req);
    const isSuper = isSuperAdminRole(a.role);
    const mode = req.query?.mode === 'basic' ? 'basic' : 'advanced';
    const snapshot = await loadSetupSnapshot(a.workspaceId, (path) => proxyJson(a.workspaceId, path));
    const status = computeSetupSteps(snapshot, { mode, isSuper });
    req.log.info(
      { workspaceId: a.workspaceId, mode, pendingCount: status.pendingCount, partial: status.partial },
      'telephony.setup_status',
    );
    return status;
  });

  app.get('/telephony/status', async (req) => proxyJson(actor(req).workspaceId, '/v1/status'));
  app.get('/telephony/cluster/nodes', async (req) => proxyJson(actor(req).workspaceId, '/v1/cluster/nodes'));
  app.get('/telephony/commands', async (req) => proxyJson(actor(req).workspaceId, '/v1/commands'));

  app.get<{ Querystring: { test?: string } }>('/telephony/features', async (req) => {
    const qs = req.query.test === 'true' ? '?test=true' : '';
    return proxyJson(
      actor(req).workspaceId,
      `/v1/features${qs}`,
      undefined,
      req.query.test === 'true' ? LONG_TIMEOUT_MS : DEFAULT_TIMEOUT_MS,
    );
  });

  app.post('/telephony/features/test', operateGuard, async (req) =>
    proxyJson(actor(req).workspaceId, '/v1/features/test', jsonInit('POST', req.body ?? {}), LONG_TIMEOUT_MS),
  );

  app.post<{ Params: { id: string } }>('/telephony/features/:id/test', operateGuard, async (req) =>
    proxyJson(actor(req).workspaceId, `/v1/features/${enc(req.params.id)}/test`, jsonInit('POST', req.body ?? {}), LONG_TIMEOUT_MS),
  );

  app.get<{ Querystring: { tenantId?: string } }>('/telephony/features/crosstalk/mode', async (req) => {
    const a = actor(req);
    const tid = req.query.tenantId ? String(req.query.tenantId).trim() : '';
    if (tid) {
      await ensureOwnershipSynced(a.workspaceId, 'agent', '/v1/tenants', 'tenants');
      const allowed = await getWorkspaceResourceIds(a.workspaceId, 'agent');
      if (!allowed.has(tid) && !isSuperAdminRole(a.role)) {
        throw new HttpError(403, 'Acesso negado ao agente', 'Este agente pertence a outra empresa.');
      }
    }
    const qs = tid ? `?tenantId=${enc(tid)}` : '';
    return proxyJson(a.workspaceId, `/v1/features/crosstalk/mode${qs}`);
  });

  const handleCrosstalkMode = async (req: any) => {
    const a = actor(req);
    const body = (req.body ?? {}) as Record<string, any>;
    const tid = body.tenantId ? String(body.tenantId).trim() : '';
    if (tid) {
      await ensureOwnershipSynced(a.workspaceId, 'agent', '/v1/tenants', 'tenants');
      const allowed = await getWorkspaceResourceIds(a.workspaceId, 'agent');
      if (!allowed.has(tid) && !isSuperAdminRole(a.role)) {
        throw new HttpError(403, 'Acesso negado ao agente', 'Você só pode alterar o filtro de voz de agentes da sua empresa.');
      }
    } else if (!isSuperAdminRole(a.role)) {
      throw new HttpError(403, 'Acesso restrito ao Super Admin', 'Somente Super Admin pode alterar o filtro de voz global do gateway.');
    }
    const res = await proxyJson(a.workspaceId, '/v1/features/crosstalk/mode', jsonInit('POST', body));
    await audit(getPool(), a, 'telephony.crosstalk_mode', 'gateway', tid || 'global', { after: body });
    return res;
  };
  app.post('/telephony/features/crosstalk/mode', manageGuard, handleCrosstalkMode);
  app.put('/telephony/features/crosstalk/mode', manageGuard, handleCrosstalkMode);

  app.get('/telephony/audio-filters', async (req) => {
    const a = actor(req);
    const savedRow = await one<{ config: unknown; updated_at: string }>(
      getPool(),
      `SELECT config, updated_at FROM workspace_audio_filters WHERE workspace_id = $1`,
      [a.workspaceId],
    ).catch(() => null);

    const [gwXtalk, gwTenant, gwGranular, gwFeatures] = await Promise.all([
      proxyJson(a.workspaceId, '/v1/features/crosstalk/mode').catch(() => null),
      proxyJson(a.workspaceId, '/v1/tenants/default').catch(() => null),
      proxyJson(a.workspaceId, '/v1/features/audio-filters').catch(() => null),
      proxyJson(a.workspaceId, '/v1/features').catch(() => null),
    ]);

    const gatewayOnline = Boolean(gwXtalk || gwTenant || gwFeatures);
    const base = normalizeAudioFilters(savedRow?.config, DEFAULT_AUDIO_FILTERS);
    const liveOverlay: Partial<AudioFiltersConfig> = {};
    if (gwXtalk?.mode || gwXtalk?.crosstalkFilter?.mode) {
      liveOverlay.crosstalkMode = normalizeCrosstalkMode(
        gwXtalk?.crosstalkFilter?.mode ?? gwXtalk?.mode,
        base.crosstalkMode,
      );
    }
    if (gwXtalk?.crosstalkFilter?.ratio != null) {
      liveOverlay.crosstalkRatio = Number(gwXtalk.crosstalkFilter.ratio);
    }
    if (gwTenant) {
      if (typeof gwTenant.bargeinLevel === 'number') {
        liveOverlay.bargeinEnabled = gwTenant.bargeinLevel > 0;
        liveOverlay.bargeinLevel = gwTenant.bargeinLevel;
      }
      if (typeof gwTenant.bargeinGraceSec === 'number') {
        liveOverlay.bargeinGraceEnabled = gwTenant.bargeinGraceSec > 0;
        liveOverlay.bargeinGraceSec = gwTenant.bargeinGraceSec;
      }
      if (typeof gwTenant.audioCodec === 'string') {
        liveOverlay.firAntialiasingEnabled = gwTenant.audioCodec !== 'g711_ulaw';
      }
    }
    if (gwGranular?.filters && typeof gwGranular.filters === 'object') {
      Object.assign(liveOverlay, gwGranular.filters);
    }

    const filters = normalizeAudioFilters({ ...base, ...liveOverlay }, base);
    return {
      ok: true,
      gatewayOnline,
      gatewaySupportsGranularFilters: Boolean(gwGranular?.ok),
      canManageGlobal: isSuperAdminRole(a.role),
      filters,
      features: Array.isArray(gwFeatures?.features) ? gwFeatures.features : [],
      updatedAt: savedRow?.updated_at ?? null,
    };
  });

  app.put('/telephony/audio-filters', manageGuard, async (req) => {
    const a = actor(req);
    if (!isSuperAdminRole(a.role)) {
      throw new HttpError(403, 'Acesso restrito ao Super Admin', 'Somente Super Admin pode alterar os filtros de áudio globais do gateway.');
    }
    const rawBody = (req.body ?? {}) as Record<string, unknown>;
    const applyToCallId = typeof rawBody.applyToCallId === 'string' ? rawBody.applyToCallId.trim() : '';
    const existingRow = await one<{ config: unknown }>(
      getPool(),
      `SELECT config FROM workspace_audio_filters WHERE workspace_id = $1`,
      [a.workspaceId],
    ).catch(() => null);
    const prev = normalizeAudioFilters(existingRow?.config, DEFAULT_AUDIO_FILTERS);
    const next = normalizeAudioFilters(rawBody.filters ?? rawBody, prev);

    await getPool().query(
      `INSERT INTO workspace_audio_filters (workspace_id, config, updated_by, updated_at)
       VALUES ($1, $2::jsonb, $3, now())
       ON CONFLICT (workspace_id) DO UPDATE
         SET config = EXCLUDED.config,
             updated_by = EXCLUDED.updated_by,
             updated_at = now()`,
      [a.workspaceId, JSON.stringify(next), a.userId],
    );

    let gatewaySync: 'full' | 'partial' | 'offline' = 'offline';
    const xtalkOk = await proxyJson(
      a.workspaceId,
      '/v1/features/crosstalk/mode',
      jsonInit('POST', { mode: next.crosstalkMode, ratio: next.crosstalkRatio }),
    )
      .then(() => true)
      .catch(() => false);

    const tenantOk = await proxyJson(
      a.workspaceId,
      '/v1/tenants/default',
      jsonInit('PUT', {
        id: 'default',
        bargeinLevel: next.bargeinLevel,
        bargeinGraceSec: next.bargeinGraceSec,
        audioCodec: next.firAntialiasingEnabled ? 'pcm24k' : 'g711_ulaw',
        crosstalkFilter: {
          mode: next.crosstalkMode,
          ratio: next.crosstalkRatio,
        },
      }),
    )
      .then(() => true)
      .catch(() => false);

    const granularOk = await proxyJson(
      a.workspaceId,
      '/v1/features/audio-filters',
      jsonInit('PUT', { filters: next, applyToCallId: applyToCallId || undefined }),
    )
      .then(() => true)
      .catch(() => false);

    if (granularOk) {
      gatewaySync = 'full';
    } else if (xtalkOk || tenantOk) {
      gatewaySync = 'partial';
    }

    if (applyToCallId) {
      await proxyJson(
        a.workspaceId,
        `/v1/calls/${enc(applyToCallId)}/crosstalk`,
        jsonInit('POST', { mode: next.crosstalkMode }),
      ).catch(() => null);
    }

    await audit(getPool(), a, 'telephony.audio_filters', 'gateway', a.workspaceId, {
      before: prev,
      after: { ...next, gatewaySync },
    });

    return {
      ok: true,
      filters: next,
      gatewaySync,
      gatewaySupportsGranularFilters: granularOk,
    };
  });

  // ---------------- Chamadas Ao Vivo, Histórico & Comandos In-Call ----------------
  app.get('/telephony/calls', async (req) => {
    const a = actor(req);
    const isSuper = isSuperAdminRole(a.role);
    const [raw, tenantsRaw] = await Promise.all([
      proxyJson(a.workspaceId, '/v1/calls'),
      proxyJson(a.workspaceId, '/v1/tenants').catch(() => ({ tenants: [] })),
    ]);
    await syncAndFetchOwnership('agent', tenantsRaw?.tenants ?? []);
    const [allowedAgents, allowedExts, masterId] = await Promise.all([
      getWorkspaceResourceIds(a.workspaceId, 'agent'),
      getWorkspaceResourceIds(a.workspaceId, 'extension'),
      getMasterWorkspaceId(),
    ]);
    const isMaster = masterId === a.workspaceId;
    const filtered = (Array.isArray(raw?.calls) ? raw.calls : []).filter((c: any) => {
      if (!c?.tenantId && isMaster && allowedAgents.size === 0) return true;
      const tid = String(c?.tenantId || 'default');
      return allowedAgents.has(tid) || allowedExts.has(String(c?.caller || '')) || allowedExts.has(String(c?.called || ''));
    });
    return {
      count: filtered.length,
      calls: filtered.map((c: any) => sanitizeCallItem(c, isSuper)),
      viewMode: isSuper ? 'SUPER_ADMIN_FULL' : 'CLIENT_TIME_ONLY',
    };
  });

  app.post(
    '/telephony/calls',
    { preHandler: [requireRoles(...CAN.supervise, ...CAN.operate), idempotencyGuard('telephony.originate')] },
    async (req) => {
      const a = actor(req);
      const body = { ...(req.body ?? {}) } as Record<string, any>;
      const tenantsRaw = await proxyJson(a.workspaceId, '/v1/tenants').catch(() => ({ tenants: [] }));
      await syncAndFetchOwnership('agent', tenantsRaw?.tenants ?? []);
      const allowedAgents = await getWorkspaceResourceIds(a.workspaceId, 'agent');

      if (!body.tenantId && allowedAgents.size > 0) {
        body.tenantId = [...allowedAgents][0];
      }
      const targetTenant = String(body.tenantId || '').trim();
      if (!targetTenant || !allowedAgents.has(targetTenant)) {
        throw new HttpError(
          403,
          'Agente de Voz não pertence à empresa',
          allowedAgents.size === 0
            ? 'Crie primeiro um Agente de Voz (Tenant) para esta empresa antes de originar chamadas.'
            : `O agente "${targetTenant}" pertence a outra empresa.`,
        );
      }

      const r = await proxyJson(a.workspaceId, '/v1/calls', jsonInit('POST', body), LONG_TIMEOUT_MS);
      await audit(getPool(), a, 'telephony.originate', 'call', String(r?.callId ?? 'outbound'), {
        after: { to: body.to, tenantId: targetTenant },
      });
      return sanitizeCallItem(r, isSuperAdminRole(a.role));
    },
  );

  app.get<{ Querystring: { limit?: string; search?: string; direction?: string; tenantId?: string } }>(
    '/telephony/calls/history',
    async (req) => {
      const a = actor(req);
      const isSuper = isSuperAdminRole(a.role);
      const qs = new URLSearchParams();
      if (req.query.limit) qs.set('limit', String(req.query.limit));
      if (req.query.search) qs.set('search', String(req.query.search));
      if (req.query.direction) qs.set('direction', String(req.query.direction));

      const [raw, tenantsRaw] = await Promise.all([
        proxyJson(a.workspaceId, `/v1/calls/history${qs.size ? `?${qs}` : ''}`),
        proxyJson(a.workspaceId, '/v1/tenants').catch(() => ({ tenants: [] })),
      ]);
      await syncAndFetchOwnership('agent', tenantsRaw?.tenants ?? []);
      const allowedAgents = await getWorkspaceResourceIds(a.workspaceId, 'agent');
      const reqTid = req.query.tenantId ? String(req.query.tenantId) : null;
      if (reqTid && !allowedAgents.has(reqTid)) {
        return { total: 0, history: [], viewMode: isSuper ? 'SUPER_ADMIN_FULL' : 'CLIENT_TIME_ONLY' };
      }

      const canSeeCosts = isSuper || a.role === 'ADMIN';
      const history = (Array.isArray(raw?.history) ? raw.history : [])
        .filter((h: any) => {
          const tid = String(h?.tenantId || 'default');
          if (reqTid && tid !== reqTid) return false;
          return allowedAgents.has(tid);
        })
        .map((h: any) => sanitizeCallItem(h, canSeeCosts));

      return {
        total: history.length,
        history,
        viewMode: isSuper ? 'SUPER_ADMIN_FULL' : 'CLIENT_TIME_ONLY',
      };
    },
  );

  app.get<{ Params: { id: string } }>('/telephony/calls/:id', async (req) => {
    const a = actor(req);
    const call = await assertCallOwnership(a.workspaceId, req.params.id, a.role);
    return sanitizeCallItem(call, isSuperAdminRole(a.role) || a.role === 'ADMIN');
  });

  app.get<{ Params: { id: string } }>('/telephony/calls/:id/transcript', async (req) => {
    const a = actor(req);
    await assertCallOwnership(a.workspaceId, req.params.id, a.role);
    return proxyJson(a.workspaceId, `/v1/calls/${enc(req.params.id)}/transcript`);
  });

  app.get<{ Params: { id: string } }>('/telephony/calls/:id/monitor/events', async (req, reply: FastifyReply) => {
    const a = actor(req);
    await assertCallOwnership(a.workspaceId, req.params.id, a.role);
    const gw = await gatewayFor(a.workspaceId);
    const controller = new AbortController();
    req.raw.on('close', () => controller.abort());

    const upstream = await fetch(`${gw.baseUrl}/v1/calls/${enc(req.params.id)}/monitor/events`, {
      headers: { Accept: 'text/event-stream', ...(gw.token ? { Authorization: `Bearer ${gw.token}` } : {}) },
      signal: controller.signal,
    }).catch((err: any) => {
      throw new HttpError(502, 'Monitor indisponível', String(err?.message ?? err));
    });

    if (!upstream.ok || !upstream.body) {
      throw new HttpError(upstream.status === 404 ? 404 : 502, 'Monitor ao vivo indisponível', `HTTP ${upstream.status}`);
    }
    reply.code(200);
    reply.header('Content-Type', 'text/event-stream; charset=utf-8');
    reply.header('Cache-Control', 'no-cache, no-transform');
    reply.header('X-Accel-Buffering', 'no');
    return reply.send(Readable.fromWeb(upstream.body as any));
  });

  app.get<{ Params: { id: string }; Querystring: { channel?: string } }>(
    '/telephony/calls/:id/monitor/audio',
    operateGuard,
    async (req, reply: FastifyReply) => {
      const a = actor(req);
      await assertCallOwnership(a.workspaceId, req.params.id, a.role);
      const ch = ['stereo', 'caller', 'agent'].includes(String(req.query.channel)) ? String(req.query.channel) : 'stereo';
      const gw = await gatewayFor(a.workspaceId);
      const controller = new AbortController();
      req.raw.on('close', () => controller.abort());

      const upstream = await fetch(`${gw.baseUrl}/v1/calls/${enc(req.params.id)}/monitor/audio?channel=${enc(ch)}`, {
        headers: { ...(gw.token ? { Authorization: `Bearer ${gw.token}` } : {}) },
        signal: controller.signal,
      }).catch((err: any) => {
        throw new HttpError(502, 'Áudio ao vivo indisponível', String(err?.message ?? err));
      });

      if (!upstream.ok || !upstream.body) {
        throw new HttpError(upstream.status === 404 ? 404 : 502, 'Stream ao vivo indisponível', `HTTP ${upstream.status}`);
      }
      reply.code(200);
      reply.header('Content-Type', upstream.headers.get('content-type') ?? 'audio/l16; rate=8000; channels=2');
      reply.header('Cache-Control', 'no-cache, no-store');
      reply.header('X-Accel-Buffering', 'no');
      return reply.send(Readable.fromWeb(upstream.body as any));
    },
  );

  app.delete<{ Params: { id: string } }>('/telephony/calls/:id', operateGuard, async (req) => {
    const a = actor(req);
    await assertCallOwnership(a.workspaceId, req.params.id, a.role);
    const r = await proxyJson(a.workspaceId, `/v1/calls/${enc(req.params.id)}`, { method: 'DELETE' });
    await audit(getPool(), a, 'telephony.hangup', 'call', req.params.id, { reason: 'Encerrada via DELETE no portal' });
    return r;
  });

  app.post<{ Params: { id: string }; Body: { reason?: string } }>(
    '/telephony/calls/:id/hangup',
    operateGuard,
    async (req) => {
      const a = actor(req);
      await assertCallOwnership(a.workspaceId, req.params.id, a.role);
      const reason = String(req.body?.reason || 'Encerrada pelo operador no Voll Plan');
      const r = await proxyJson(a.workspaceId, `/v1/calls/${enc(req.params.id)}/hangup`, jsonInit('POST', { reason }));
      await audit(getPool(), a, 'telephony.hangup', 'call', req.params.id, { reason });
      return r;
    },
  );

  for (const action of ['say', 'interrupt', 'transfer', 'dtmf', 'play', 'mute', 'unmute', 'hold', 'unhold', 'recording', 'crosstalk'] as const) {
    app.post<{ Params: { id: string } }>(
      `/telephony/calls/:id/${action}`,
      operateGuard,
      async (req) => {
        const a = actor(req);
        await assertCallOwnership(a.workspaceId, req.params.id, a.role);
        const r = await proxyJson(
          a.workspaceId,
          `/v1/calls/${enc(req.params.id)}/${action}`,
          jsonInit('POST', req.body ?? {}),
        );
        if (action === 'transfer' || action === 'recording') {
          await audit(getPool(), a, `telephony.${action}`, 'call', req.params.id, { after: req.body ?? {} });
        }
        return r;
      },
    );
  }

  // ---------------- Gravações Estéreo (.wav + .txt) ----------------
  app.get('/telephony/recordings', async (req) => {
    const a = actor(req);
    const tenantsRaw = await proxyJson(a.workspaceId, '/v1/tenants').catch(() => ({ tenants: [] }));
    await syncAndFetchOwnership('agent', tenantsRaw?.tenants ?? []);
    const allowedAgents = await getWorkspaceResourceIds(a.workspaceId, 'agent');
    if (allowedAgents.size === 0) return { count: 0, recordings: [] };

    const qs = `?tenantIds=${enc([...allowedAgents].join(','))}`;
    return proxyJson(a.workspaceId, `/v1/recordings${qs}`);
  });

  app.post<{ Body: { ids?: string[]; baseNames?: string[] } }>(
    '/telephony/recordings/batch-delete',
    manageGuard,
    async (req) => {
      const a = actor(req);
      const ids = Array.isArray(req.body?.ids) ? req.body.ids : Array.isArray(req.body?.baseNames) ? req.body.baseNames : [];
      const allowedAgents = await getWorkspaceResourceIds(a.workspaceId, 'agent');
      const masterId = await getMasterWorkspaceId();
      const isMaster = masterId === a.workspaceId;
      for (const recId of ids) {
        if (!recordingMatchesAgent(String(recId), allowedAgents, isMaster)) {
          throw new HttpError(403, 'Acesso negado à gravação', `A gravação "${recId}" pertence a outra empresa.`);
        }
      }
      const r = await proxyJson(a.workspaceId, '/v1/recordings/batch-delete', jsonInit('POST', { ids }));
      await audit(getPool(), a, 'telephony.recordings_batch_delete', 'recording', `batch(${ids.length})`, { after: { ids } });
      return r;
    },
  );

  app.get<{ Params: { id: string } }>('/telephony/recordings/:id/transcript', async (req) => {
    const a = actor(req);
    const allowedAgents = await getWorkspaceResourceIds(a.workspaceId, 'agent');
    const masterId = await getMasterWorkspaceId();
    if (!recordingMatchesAgent(req.params.id, allowedAgents, masterId === a.workspaceId)) {
      throw new HttpError(403, 'Acesso negado à gravação', 'Esta gravação pertence a outra empresa.');
    }
    return proxyJson(a.workspaceId, `/v1/recordings/${enc(req.params.id)}/transcript`);
  });

  app.delete<{ Params: { id: string } }>('/telephony/recordings/:id', manageGuard, async (req) => {
    const a = actor(req);
    const allowedAgents = await getWorkspaceResourceIds(a.workspaceId, 'agent');
    const masterId = await getMasterWorkspaceId();
    if (!recordingMatchesAgent(req.params.id, allowedAgents, masterId === a.workspaceId)) {
      throw new HttpError(403, 'Acesso negado à gravação', 'Esta gravação pertence a outra empresa.');
    }
    const r = await proxyJson(a.workspaceId, `/v1/recordings/${enc(req.params.id)}`, { method: 'DELETE' });
    await audit(getPool(), a, 'telephony.recording_deleted', 'recording', req.params.id);
    return r;
  });

  app.get<{ Params: { id: string } }>('/telephony/recordings/:id/audio', async (req, reply: FastifyReply) => {
    const a = actor(req);
    const allowedAgents = await getWorkspaceResourceIds(a.workspaceId, 'agent');
    const masterId = await getMasterWorkspaceId();
    if (!recordingMatchesAgent(req.params.id, allowedAgents, masterId === a.workspaceId)) {
      throw new HttpError(403, 'Acesso negado à gravação', 'Esta gravação pertence a outra empresa.');
    }
    const reqHeaders: Record<string, string> = {};
    if (req.headers.range) reqHeaders.Range = String(req.headers.range);
    const res = await callGateway(
      a.workspaceId,
      `/v1/recordings/${enc(req.params.id)}/audio`,
      { headers: reqHeaders },
      LONG_TIMEOUT_MS,
    );
    if (!res.ok || !res.body) {
      throw new HttpError(res.status === 404 ? 404 : 502, 'Gravação indisponível', `HTTP ${res.status}`);
    }
    if (!req.headers.range) {
      await audit(getPool(), a, 'telephony.recording_played', 'recording', req.params.id);
    }
    reply.code(res.status === 206 ? 206 : 200);
    reply.header('Content-Type', res.headers.get('content-type') ?? 'audio/wav');
    reply.header('Accept-Ranges', res.headers.get('accept-ranges') ?? 'bytes');
    const cr = res.headers.get('content-range');
    if (cr) reply.header('Content-Range', cr);
    const len = res.headers.get('content-length');
    if (len) reply.header('Content-Length', len);
    reply.header('Cache-Control', 'private, no-store');
    return reply.send(res.body);
  });

  // ---------------- Agentes de Voz & Mapa de Vínculos ----------------
  async function getVoiceAgentUsagesMap(workspaceId: string, singleAgentId?: string): Promise<Map<string, VoiceAgentUsageSummary>> {
    const map = new Map<string, VoiceAgentUsageSummary>();
    const ensureEntry = (agentId: string): VoiceAgentUsageSummary => {
      let cur = map.get(agentId);
      if (!cur) {
        cur = { agentId, channels: [], routes: [], campaigns: [], templates: [], totalReferences: 0 };
        map.set(agentId, cur);
      }
      return cur;
    };
    if (singleAgentId) ensureEntry(singleAgentId);

    const connRows = await q<{ id: string; name: string; channel_type: string; active: boolean; tenant_id: string }>(
      getPool(),
      `SELECT id, name, channel_type::text AS channel_type, active, config->>'tenantId' AS tenant_id
         FROM connections
        WHERE workspace_id = $1
          AND COALESCE(config->>'tenantId', '') <> ''
          AND ($2::text IS NULL OR config->>'tenantId' = $2)`,
      [workspaceId, singleAgentId ?? null],
    ).catch(() => []);
    for (const row of connRows) {
      ensureEntry(row.tenant_id).channels.push({
        id: row.id,
        name: row.name,
        channelType: row.channel_type,
        active: Boolean(row.active),
      });
    }

    const campRows = await q<{ id: string; name: string; status: string; voice_agent_id: string }>(
      getPool(),
      `SELECT id, name, status::text AS status, voice_agent_id
         FROM campaigns
        WHERE workspace_id = $1
          AND status <> 'ARCHIVED'
          AND COALESCE(voice_agent_id, '') <> ''
          AND ($2::text IS NULL OR voice_agent_id = $2)`,
      [workspaceId, singleAgentId ?? null],
    ).catch(() => []);
    for (const row of campRows) {
      ensureEntry(row.voice_agent_id).campaigns.push({
        id: row.id,
        name: row.name,
        status: row.status,
      });
    }

    const tplRows = await q<{ id: string; name: string; voice_agent_id: string }>(
      getPool(),
      `SELECT ct.id, ct.name, c.voice_agent_id
         FROM campaign_templates ct
         JOIN campaigns c ON c.id = ct.source_campaign_id
        WHERE ct.workspace_id = $1
          AND COALESCE(c.voice_agent_id, '') <> ''
          AND ($2::text IS NULL OR c.voice_agent_id = $2)`,
      [workspaceId, singleAgentId ?? null],
    ).catch(() => []);
    for (const row of tplRows) {
      ensureEntry(row.voice_agent_id).templates.push({
        id: row.id,
        name: row.name,
      });
    }

    const rawRoutes = await proxyJson(workspaceId, '/v1/routes').catch(() => ({ routes: [] }));
    const gwRoutes = Array.isArray(rawRoutes?.routes) ? rawRoutes.routes : [];
    if (gwRoutes.length > 0) {
      const routeOwnership = await syncAndFetchOwnership('route', gwRoutes);
      for (const rt of gwRoutes) {
        const rid = String(rt?.id ?? '');
        const tid = String(rt?.tenantId ?? '').trim();
        if (!rid || !tid) continue;
        if (singleAgentId && tid !== singleAgentId) continue;
        if (routeOwnership.get(rid)?.workspace_id !== workspaceId) continue;
        ensureEntry(tid).routes.push({
          id: rid,
          name: String(rt?.name || rid),
          channelType: String(rt?.channelType || '*'),
          active: rt?.active !== false,
        });
      }
    }

    for (const entry of map.values()) {
      entry.totalReferences =
        entry.channels.length + entry.routes.length + entry.campaigns.length + entry.templates.length;
    }
    return map;
  }

  app.get('/telephony/tenants/usages', async (req) => {
    const a = actor(req);
    const map = await getVoiceAgentUsagesMap(a.workspaceId);
    return { items: Object.fromEntries(map.entries()) };
  });

  app.get<{ Params: { id: string } }>('/telephony/tenants/:id/usages', async (req) => {
    const a = actor(req);
    await ensureOwnershipSynced(a.workspaceId, 'agent', '/v1/tenants', 'tenants');
    await assertCanCreateOrModifyResource('agent', req.params.id, a.workspaceId, a.role);
    const map = await getVoiceAgentUsagesMap(a.workspaceId, req.params.id);
    return map.get(req.params.id)!;
  });

  app.get('/telephony/tenants', async (req) => {
    const a = actor(req);
    const raw = await proxyJson(a.workspaceId, '/v1/tenants');
    const list = Array.isArray(raw?.tenants) ? raw.tenants : [];
    const ownership = await syncAndFetchOwnership('agent', list);
    const filtered = list.filter((t: any) => ownership.get(String(t?.id ?? ''))?.workspace_id === a.workspaceId);
    return { count: filtered.length, tenants: filtered };
  });

  app.get<{ Params: { id: string } }>('/telephony/tenants/:id', async (req) => {
    const a = actor(req);
    await ensureOwnershipSynced(a.workspaceId, 'agent', '/v1/tenants', 'tenants');
    await assertCanCreateOrModifyResource('agent', req.params.id, a.workspaceId, a.role);
    return proxyJson(a.workspaceId, `/v1/tenants/${enc(req.params.id)}`);
  });

  app.post('/telephony/tenants/pipeline-health', manageGuard, async (req) => {
    const body = (req.body ?? {}) as { tenantId?: string; pipelineConfig?: Record<string, any> };
    return proxyJson(actor(req).workspaceId, '/v1/tenants/pipeline-health', jsonInit('POST', body));
  });

  app.post('/telephony/tenants/provider-health', manageGuard, async (req) => {
    const body = (req.body ?? {}) as {
      tenantId?: string;
      stsEngine?: string;
      inworldConfig?: Record<string, any>;
      cartesiaConfig?: Record<string, any>;
      geminiLiveConfig?: Record<string, any>;
    };
    return proxyJson(actor(req).workspaceId, '/v1/tenants/provider-health', jsonInit('POST', body));
  });

function redactTenantAuditPayload(body: Record<string, any> | undefined | null) {
  const b = body ?? {};
  const stripObjKey = (obj: any, ...keys: string[]) => {
    if (!obj || typeof obj !== 'object') return obj;
    const copy = { ...obj };
    for (const k of keys) {
      if (k in copy) copy[k] = undefined;
    }
    return copy;
  };
  return {
    ...b,
    openaiApiKey: undefined,
    elevenlabsApiKey: undefined,
    inworldConfig: stripObjKey(b.inworldConfig, 'apiKey'),
    cartesiaConfig: stripObjKey(b.cartesiaConfig, 'apiKey', 'llmApiKey'),
    geminiLiveConfig: stripObjKey(b.geminiLiveConfig, 'apiKey'),
    pipelineConfig: b.pipelineConfig
      ? {
          ...b.pipelineConfig,
          stt: stripObjKey(b.pipelineConfig.stt, 'apiKey'),
          llm: stripObjKey(b.pipelineConfig.llm, 'apiKey'),
          tts: stripObjKey(b.pipelineConfig.tts, 'apiKey'),
        }
      : b.pipelineConfig,
  };
}

  app.post('/telephony/tenants', manageGuard, async (req) => {
    const a = actor(req);
    const body = (req.body ?? {}) as Record<string, any>;
    const rid = String(body.id || '').trim();
    if (!rid || !/^[a-z0-9][a-z0-9_-]{2,48}$/i.test(rid)) {
      throw new HttpError(400, 'ID de agente inválido', 'Use entre 3 e 48 caracteres alfanuméricos, "-" ou "_".');
    }
    await ensureOwnershipSynced(a.workspaceId, 'agent', '/v1/tenants', 'tenants');
    await assertCanCreateOrModifyResource('agent', rid, a.workspaceId, a.role);
    const r = await proxyJson(a.workspaceId, '/v1/tenants', jsonInit('POST', body));
    const savedId = String(r?.tenant?.id || r?.id || rid || '');
    if (savedId) await upsertResourceOwnership('agent', savedId, a.workspaceId, false);
    await audit(getPool(), a, 'telephony.tenant_upsert', 'tenant', savedId || 'new', { after: redactTenantAuditPayload(body) });
    return r;
  });

  app.put<{ Params: { id: string } }>('/telephony/tenants/:id', manageGuard, async (req) => {
    const a = actor(req);
    await ensureOwnershipSynced(a.workspaceId, 'agent', '/v1/tenants', 'tenants');
    await assertCanCreateOrModifyResource('agent', req.params.id, a.workspaceId, a.role);
    const r = await proxyJson(a.workspaceId, `/v1/tenants/${enc(req.params.id)}`, jsonInit('PUT', req.body ?? {}));
    await upsertResourceOwnership('agent', req.params.id, a.workspaceId, false);
    await audit(getPool(), a, 'telephony.tenant_upsert', 'tenant', req.params.id, { after: redactTenantAuditPayload(req.body ?? {}) });
    return r;
  });

  app.delete<{ Params: { id: string } }>('/telephony/tenants/:id', manageGuard, async (req) => {
    const a = actor(req);
    await ensureOwnershipSynced(a.workspaceId, 'agent', '/v1/tenants', 'tenants');
    await assertCanCreateOrModifyResource('agent', req.params.id, a.workspaceId, a.role);
    const usageMap = await getVoiceAgentUsagesMap(a.workspaceId, req.params.id);
    const usage = usageMap.get(req.params.id);
    if (usage && usage.totalReferences > 0) {
      const parts: string[] = [];
      if (usage.channels.length) parts.push(`${usage.channels.length} canal(is): ${usage.channels.map((c) => c.name).join(', ')}`);
      if (usage.routes.length) parts.push(`${usage.routes.length} rota(s): ${usage.routes.map((r) => r.name).join(', ')}`);
      if (usage.campaigns.length) parts.push(`${usage.campaigns.length} campanha(s): ${usage.campaigns.map((c) => c.name).join(', ')}`);
      if (usage.templates.length) parts.push(`${usage.templates.length} modelo(s): ${usage.templates.map((t) => t.name).join(', ')}`);
      throw new HttpError(
        409,
        'Agente em uso',
        `Desvincule este agente antes de excluir (${parts.join(' | ')}).`,
      );
    }
    const r = await proxyJson(a.workspaceId, `/v1/tenants/${enc(req.params.id)}`, { method: 'DELETE' });
    await getPool()
      .query(`DELETE FROM workspace_voice_resources WHERE resource_type='agent' AND resource_id=$1`, [req.params.id])
      .catch(() => {});
    await audit(getPool(), a, 'telephony.tenant_delete', 'tenant', req.params.id);
    return r;
  });

  // ---------------- Ramais SIP & Softphones (1000-1010, 9000, *99) ----------------
  app.get('/telephony/extensions/config', async (req) => proxyJson(actor(req).workspaceId, '/v1/extensions/config'));

  app.post('/telephony/extensions/generate-range', manageGuard, async (req) => {
    const a = actor(req);
    const r = await proxyJson(a.workspaceId, '/v1/extensions/generate-range', jsonInit('POST', req.body ?? {}), LONG_TIMEOUT_MS);
    const list = await proxyJson(a.workspaceId, '/v1/extensions').catch(() => ({ extensions: [] }));
    const created = Array.isArray(r?.extensions) ? r.extensions : [];
    for (const ext of created) {
      const eid = String(ext?.extension || ext?.id || '');
      if (eid) await upsertResourceOwnership('extension', eid, a.workspaceId, false);
    }
    await syncAndFetchOwnership('extension', list?.extensions ?? []);
    return r;
  });

  app.post('/telephony/extensions/sync', manageGuard, async (req) =>
    proxyJson(actor(req).workspaceId, '/v1/extensions/sync', jsonInit('POST', req.body ?? {}), LONG_TIMEOUT_MS),
  );

  app.get('/telephony/extensions', async (req) => {
    const a = actor(req);
    const canSeeSipSecret = isSuperAdminRole(a.role) || CAN.admin.includes(a.role as any);
    const raw = await proxyJson(a.workspaceId, '/v1/extensions');
    const list = Array.isArray(raw?.extensions) ? raw.extensions : [];
    const ownership = await syncAndFetchOwnership('extension', list);
    const filtered = list
      .filter((e: any) => {
        const eid = String(e?.id ?? e?.extension ?? '');
        return ownership.get(eid)?.workspace_id === a.workspaceId;
      })
      .map((e: any) => (canSeeSipSecret ? e : { ...e, password: '', hasPassword: Boolean(e.password) }));
    return { ...raw, count: filtered.length, extensions: filtered };
  });

  app.post('/telephony/extensions', manageGuard, async (req) => {
    const a = actor(req);
    const body = (req.body ?? {}) as Record<string, any>;
    const eid = String(body.extension || body.id || '').trim();
    await ensureOwnershipSynced(a.workspaceId, 'extension', '/v1/extensions', 'extensions');
    if (eid) await assertCanCreateOrModifyResource('extension', eid, a.workspaceId, a.role);
    const r = await proxyJson(a.workspaceId, '/v1/extensions', jsonInit('POST', body));
    const savedId = String(r?.extension?.extension || r?.extension?.id || eid || '');
    if (savedId) await upsertResourceOwnership('extension', savedId, a.workspaceId, false);
    return r;
  });

  app.get<{ Params: { id: string } }>('/telephony/extensions/:id', async (req) => {
    const a = actor(req);
    await assertCanCreateOrModifyResource('extension', req.params.id, a.workspaceId, a.role);
    return proxyJson(a.workspaceId, `/v1/extensions/${enc(req.params.id)}`);
  });

  app.put<{ Params: { id: string } }>('/telephony/extensions/:id', manageGuard, async (req) => {
    const a = actor(req);
    await assertCanCreateOrModifyResource('extension', req.params.id, a.workspaceId, a.role);
    const r = await proxyJson(a.workspaceId, `/v1/extensions/${enc(req.params.id)}`, jsonInit('PUT', req.body ?? {}));
    await upsertResourceOwnership('extension', req.params.id, a.workspaceId, false);
    return r;
  });

  app.delete<{ Params: { id: string } }>('/telephony/extensions/:id', manageGuard, async (req) => {
    const a = actor(req);
    await assertCanCreateOrModifyResource('extension', req.params.id, a.workspaceId, a.role);
    const r = await proxyJson(a.workspaceId, `/v1/extensions/${enc(req.params.id)}`, { method: 'DELETE' });
    await getPool()
      .query(`DELETE FROM workspace_voice_resources WHERE resource_type='extension' AND resource_id=$1`, [req.params.id])
      .catch(() => {});
    return r;
  });

  app.post<{ Params: { id: string } }>('/telephony/extensions/:id/test-call', operateGuard, async (req) => {
    const a = actor(req);
    await assertCanCreateOrModifyResource('extension', req.params.id, a.workspaceId, a.role);
    return proxyJson(a.workspaceId, `/v1/extensions/${enc(req.params.id)}/test-call`, jsonInit('POST', req.body ?? {}), LONG_TIMEOUT_MS);
  });

  // ---------------- Troncos SIP Híbridos (Global Default + Tenant BYOK) & Provedores ----------------
  app.get('/telephony/trunks/availability', async (req) => {
    const a = actor(req);
    const snap = await loadWorkspaceTrunkSnapshot(getPool(), a.workspaceId);
    const qObj = (req.query as { trunkIds?: string } | undefined) ?? {};
    const requestedIds = String(qObj.trunkIds || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const allow = requestedIds.length > 0 ? new Set(requestedIds) : null;
    const outbound = snap.trunks.filter((t) => t.direction !== 'inbound');
    const scoped = allow ? outbound.filter((t) => allow.has(t.id)) : outbound;
    const onlineScoped = scoped.filter((t) => t.active && t.online);
    return {
      trunks: outbound,
      totalChannels: onlineScoped.reduce((s, t) => s + t.maxChannels, 0),
      activeCalls: scoped.reduce((s, t) => s + t.activeCalls, 0),
      availableChannels: onlineScoped.reduce((s, t) => s + t.availableChannels, 0),
      gatewayConfigured: snap.gatewayConfigured,
      gatewayOnline: snap.gatewayOnline,
    };
  });

  app.get('/telephony/trunks', async (req) => {
    const a = actor(req);
    const isSuper = isSuperAdminRole(a.role);
    const isViewer = isReadOnlyRole(a.role);
    const raw = await proxyJson(a.workspaceId, '/v1/trunks');
    const list = Array.isArray(raw?.trunks) ? raw.trunks : [];
    const ownership = await syncAndFetchOwnership('trunk', list);

    const visible = list
      .filter((t: any) => {
        const own = ownership.get(String(t?.id ?? ''));
        return own?.is_global_default || own?.workspace_id === a.workspaceId;
      })
      .map((t: any) => sanitizeTrunkForTenant(t, ownership.get(String(t?.id ?? '')), isSuper, isViewer));

    return { trunks: visible, count: visible.length };
  });

  app.post('/telephony/trunks', manageGuard, async (req) => {
    const a = actor(req);
    const body = { ...(req.body ?? {}) } as Record<string, any>;
    const tid = String(body.id || '').trim();
    const wantsGlobal = body.isGlobalDefault === true || body.ownerMode === 'GLOBAL_DEFAULT';
    await ensureOwnershipSynced(a.workspaceId, 'trunk', '/v1/trunks', 'trunks');
    if (tid) await assertCanCreateOrModifyResource('trunk', tid, a.workspaceId, a.role, wantsGlobal);
    else if (wantsGlobal && !isSuperAdminRole(a.role)) {
      throw new HttpError(403, 'Acesso restrito ao Super Admin', 'Somente Super Admin pode publicar Troncos Globais Default.');
    }

    delete body.isGlobalDefault;
    delete body.ownerMode;
    const r = await proxyJson(a.workspaceId, '/v1/trunks', jsonInit('POST', body), LONG_TIMEOUT_MS);
    const savedId = String(r?.trunk?.id || r?.id || tid || '');
    if (savedId) await upsertResourceOwnership('trunk', savedId, a.workspaceId, wantsGlobal);
    await audit(getPool(), a, 'telephony.trunk_upsert', 'trunk', savedId || 'new', {
      after: { id: savedId, proxy: body.proxy, isGlobalDefault: wantsGlobal },
    });
    return r;
  });

  app.get<{ Params: { id: string } }>('/telephony/trunks/:id', async (req) => {
    const a = actor(req);
    const isSuper = isSuperAdminRole(a.role);
    const raw = await proxyJson(a.workspaceId, `/v1/trunks/${enc(req.params.id)}`);
    const own = await one<ResourceOwnership>(
      getPool(),
      `SELECT resource_id, workspace_id, is_global_default, owner_mode FROM workspace_voice_resources WHERE resource_type='trunk' AND resource_id=$1`,
      [req.params.id],
    ).catch(() => null);
    if (own && !own.is_global_default && own.workspace_id !== a.workspaceId) {
      throw new HttpError(403, 'Acesso negado ao tronco', 'Este tronco BYOK pertence a outra empresa.');
    }
    return sanitizeTrunkForTenant(raw, own ?? undefined, isSuper);
  });

  app.get<{ Params: { id: string } }>('/telephony/trunks/:id/status', async (req) => {
    const a = actor(req);
    await ensureOwnershipSynced(a.workspaceId, 'trunk', '/v1/trunks', 'trunks');
    const own = await one<ResourceOwnership>(
      getPool(),
      `SELECT resource_id, workspace_id, is_global_default, owner_mode FROM workspace_voice_resources WHERE resource_type='trunk' AND resource_id=$1`,
      [req.params.id],
    ).catch(() => null);
    if (own && !own.is_global_default && own.workspace_id !== a.workspaceId) {
      throw new HttpError(403, 'Acesso negado ao tronco', 'Este tronco BYOK pertence a outra empresa.');
    }
    return proxyJson(a.workspaceId, `/v1/trunks/${enc(req.params.id)}/status`);
  });

  app.put<{ Params: { id: string } }>('/telephony/trunks/:id', manageGuard, async (req) => {
    const a = actor(req);
    const body = { ...(req.body ?? {}) } as Record<string, any>;
    const wantsGlobal = body.isGlobalDefault === true || body.ownerMode === 'GLOBAL_DEFAULT';
    await ensureOwnershipSynced(a.workspaceId, 'trunk', '/v1/trunks', 'trunks');
    await assertCanCreateOrModifyResource('trunk', req.params.id, a.workspaceId, a.role, wantsGlobal);
    delete body.isGlobalDefault;
    delete body.ownerMode;
    const r = await proxyJson(a.workspaceId, `/v1/trunks/${enc(req.params.id)}`, jsonInit('PUT', body), LONG_TIMEOUT_MS);
    if (isSuperAdminRole(a.role) && Object.prototype.hasOwnProperty.call(req.body ?? {}, 'isGlobalDefault')) {
      await upsertResourceOwnership('trunk', req.params.id, a.workspaceId, wantsGlobal);
    }
    return r;
  });

  app.delete<{ Params: { id: string } }>('/telephony/trunks/:id', manageGuard, async (req) => {
    const a = actor(req);
    await assertCanCreateOrModifyResource('trunk', req.params.id, a.workspaceId, a.role);
    const r = await proxyJson(a.workspaceId, `/v1/trunks/${enc(req.params.id)}`, { method: 'DELETE' }, LONG_TIMEOUT_MS);
    await getPool()
      .query(`DELETE FROM workspace_voice_resources WHERE resource_type='trunk' AND resource_id=$1`, [req.params.id])
      .catch(() => {});
    return r;
  });

  app.post<{ Params: { id: string } }>('/telephony/trunks/:id/register', manageGuard, async (req) => {
    const a = actor(req);
    await assertCanCreateOrModifyResource('trunk', req.params.id, a.workspaceId, a.role);
    return proxyJson(a.workspaceId, `/v1/trunks/${enc(req.params.id)}/register`, jsonInit('POST', req.body ?? {}), LONG_TIMEOUT_MS);
  });

  app.post<{ Params: { id: string } }>('/telephony/trunks/:id/toggle', manageGuard, async (req) => {
    const a = actor(req);
    await assertCanCreateOrModifyResource('trunk', req.params.id, a.workspaceId, a.role);
    return proxyJson(a.workspaceId, `/v1/trunks/${enc(req.params.id)}/toggle`, jsonInit('POST', req.body ?? {}));
  });

  app.get('/telephony/providers', async (req) => {
    const a = actor(req);
    const raw = await proxyJson(a.workspaceId, '/v1/providers');
    if (isSuperAdminRole(a.role)) return raw;
    const providers = (Array.isArray(raw?.providers) ? raw.providers : []).map((p: any) => ({
      ...p,
      apiKey: undefined,
      secret: undefined,
      readOnly: true,
    }));
    return { ...raw, providers };
  });
  app.post('/telephony/providers', manageGuard, async (req) => {
    const a = actor(req);
    if (!isSuperAdminRole(a.role)) {
      throw new HttpError(403, 'Acesso restrito ao Super Admin', 'Somente Super Admin gerencia provedores SIP de catálogo global.');
    }
    return proxyJson(a.workspaceId, '/v1/providers', jsonInit('POST', req.body ?? {}));
  });
  app.put<{ Params: { id: string } }>('/telephony/providers/:id', manageGuard, async (req) => {
    const a = actor(req);
    if (!isSuperAdminRole(a.role)) {
      throw new HttpError(403, 'Acesso restrito ao Super Admin', 'Somente Super Admin gerencia provedores SIP de catálogo global.');
    }
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    return proxyJson(a.workspaceId, '/v1/providers', jsonInit('POST', { ...body, id: req.params.id }));
  });
  app.delete<{ Params: { id: string } }>('/telephony/providers/:id', manageGuard, async (req) => {
    const a = actor(req);
    if (!isSuperAdminRole(a.role)) {
      throw new HttpError(403, 'Acesso restrito ao Super Admin', 'Somente Super Admin gerencia provedores SIP de catálogo global.');
    }
    return proxyJson(a.workspaceId, `/v1/providers/${enc(req.params.id)}`, { method: 'DELETE' });
  });

  // ---------------- Rotas de Entrada (DIDs) ----------------
  app.get('/telephony/routes', async (req) => {
    const a = actor(req);
    const raw = await proxyJson(a.workspaceId, '/v1/routes');
    const list = Array.isArray(raw?.routes) ? raw.routes : [];
    const ownership = await syncAndFetchOwnership('route', list);
    const filtered = list.filter((rt: any) => ownership.get(String(rt?.id ?? ''))?.workspace_id === a.workspaceId);
    return { ...raw, routes: filtered, count: filtered.length };
  });

  async function validateInboundRouteRefs(workspaceId: string, role: any, parsed: Record<string, any>) {
    if (parsed.tenantId) {
      await ensureOwnershipSynced(workspaceId, 'agent', '/v1/tenants', 'tenants');
      await assertCanCreateOrModifyResource('agent', String(parsed.tenantId), workspaceId, role);
    }
    const connId = String(parsed.connectionId || '*').trim();
    if (connId && connId !== '*') {
      const conn = await one<{ workspace_id: string }>(getPool(), `SELECT workspace_id FROM connections WHERE id=$1`, [connId]).catch(() => null);
      if (!conn || conn.workspace_id !== workspaceId) {
        throw new HttpError(403, 'Canal não autorizado', 'Este Canal pertence a outro workspace ou não existe.');
      }
    }
    const trunkId = String(parsed.trunkId || '*').trim();
    if (trunkId && trunkId !== '*') {
      await ensureOwnershipSynced(workspaceId, 'trunk', '/v1/trunks', 'trunks');
      await assertCanCreateOrModifyResource('trunk', trunkId, workspaceId, role);
    }
  }

  app.post('/telephony/routes', manageGuard, async (req) => {
    const a = actor(req);
    const body = parse(InboundRouteUpsertSchema, req.body);
    const rid = String(body.id || '').trim();
    await ensureOwnershipSynced(a.workspaceId, 'route', '/v1/routes', 'routes');
    if (rid) await assertCanCreateOrModifyResource('route', rid, a.workspaceId, a.role);
    await validateInboundRouteRefs(a.workspaceId, a.role, body);
    const r = await proxyJson(a.workspaceId, '/v1/routes', jsonInit('POST', body));
    const savedId = String(r?.route?.id || r?.id || rid || '');
    if (savedId) await upsertResourceOwnership('route', savedId, a.workspaceId, false);
    return r;
  });

  app.post<{ Body: { ids?: string[] } }>('/telephony/routes/reorder', manageGuard, async (req) => {
    const a = actor(req);
    await ensureOwnershipSynced(a.workspaceId, 'route', '/v1/routes', 'routes');
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
    for (const rid of ids) {
      await assertCanCreateOrModifyResource('route', rid, a.workspaceId, a.role);
    }
    return proxyJson(a.workspaceId, '/v1/routes/reorder', jsonInit('POST', { ids }));
  });
  app.post<{ Body: Record<string, any> }>('/telephony/routes/simulate', operateGuard, async (req) => {
    const a = actor(req);
    const raw = req.body ?? {};
    const ruleId = raw?.ruleId ? String(raw.ruleId) : '';
    if (ruleId) {
      await ensureOwnershipSynced(a.workspaceId, 'route', '/v1/routes', 'routes');
      await assertCanCreateOrModifyResource('route', ruleId, a.workspaceId, a.role);
    }
    const simInput = parse(InboundRouteSimulateSchema, raw);
    let channelDefaultTenantId: string | null = null;
    if (simInput.connectionId && simInput.connectionId !== '*') {
      const conn = await one<{ workspace_id: string; config: any }>(
        getPool(),
        `SELECT workspace_id, config FROM connections WHERE id=$1`,
        [simInput.connectionId],
      ).catch(() => null);
      if (!conn || conn.workspace_id !== a.workspaceId) {
        throw new HttpError(403, 'Canal não autorizado', 'Este Canal pertence a outro workspace.');
      }
      channelDefaultTenantId = conn.config?.tenantId ? String(conn.config.tenantId) : null;
    }
    const resolution = await resolveInboundVoiceRouting({
      workspaceId: a.workspaceId,
      channelType: simInput.channelType,
      connectionId: simInput.connectionId && simInput.connectionId !== '*' ? simInput.connectionId : null,
      trunkId: simInput.trunkId && simInput.trunkId !== '*' ? simInput.trunkId : null,
      did: simInput.did ?? '',
      callerId: simInput.callerId ?? '',
      origin: simInput.origin ?? '',
      channelDefaultTenantId,
    });
    return {
      matched: resolution.source === 'inbound_route',
      matchedRule: resolution.matchedRule,
      resolvedTenantId: resolution.tenantId,
      source: resolution.source,
      trace: resolution.trace,
    };
  });
  app.post<{ Body: { ruleId?: string; tenantId?: string } }>('/telephony/routes/test-call', operateGuard, async (req) => {
    const a = actor(req);
    const ruleId = req.body?.ruleId ? String(req.body.ruleId) : '';
    if (ruleId) {
      await ensureOwnershipSynced(a.workspaceId, 'route', '/v1/routes', 'routes');
      await assertCanCreateOrModifyResource('route', ruleId, a.workspaceId, a.role);
    }
    const tid = req.body?.tenantId ? String(req.body.tenantId) : '';
    if (tid) {
      await ensureOwnershipSynced(a.workspaceId, 'agent', '/v1/tenants', 'tenants');
      await assertCanCreateOrModifyResource('agent', tid, a.workspaceId, a.role);
    }
    return proxyJson(a.workspaceId, '/v1/routes/test-call', jsonInit('POST', req.body ?? {}), LONG_TIMEOUT_MS);
  });

  app.put<{ Params: { id: string } }>('/telephony/routes/:id', manageGuard, async (req) => {
    const a = actor(req);
    await ensureOwnershipSynced(a.workspaceId, 'route', '/v1/routes', 'routes');
    await assertCanCreateOrModifyResource('route', req.params.id, a.workspaceId, a.role);
    const raw = (req.body ?? {}) as Record<string, any>;
    await validateInboundRouteRefs(a.workspaceId, a.role, raw);
    const r = await proxyJson(a.workspaceId, `/v1/routes/${enc(req.params.id)}`, jsonInit('PUT', raw));
    await upsertResourceOwnership('route', req.params.id, a.workspaceId, false);
    return r;
  });

  app.delete<{ Params: { id: string } }>('/telephony/routes/:id', manageGuard, async (req) => {
    const a = actor(req);
    await assertCanCreateOrModifyResource('route', req.params.id, a.workspaceId, a.role);
    const r = await proxyJson(a.workspaceId, `/v1/routes/${enc(req.params.id)}`, { method: 'DELETE' });
    await getPool()
      .query(`DELETE FROM workspace_voice_resources WHERE resource_type='route' AND resource_id=$1`, [req.params.id])
      .catch(() => {});
    return r;
  });

  // ---------------- Rotas de Saída PSTN ----------------
  app.get('/telephony/outbound-routes', async (req) => {
    const a = actor(req);
    const raw = await proxyJson(a.workspaceId, '/v1/outbound-routes');
    const list = Array.isArray(raw?.routes) ? raw.routes : [];
    const ownership = await syncAndFetchOwnership('outbound_route', list);
    const filtered = list.filter((rt: any) => ownership.get(String(rt?.id ?? ''))?.workspace_id === a.workspaceId);
    return { ...raw, routes: filtered, count: filtered.length };
  });

  app.post('/telephony/outbound-routes', manageGuard, async (req) => {
    const a = actor(req);
    const body = (req.body ?? {}) as Record<string, any>;
    const rid = String(body.id || '').trim();
    await ensureOwnershipSynced(a.workspaceId, 'outbound_route', '/v1/outbound-routes', 'routes');
    if (rid) await assertCanCreateOrModifyResource('outbound_route', rid, a.workspaceId, a.role);
    const r = await proxyJson(a.workspaceId, '/v1/outbound-routes', jsonInit('POST', body), LONG_TIMEOUT_MS);
    const savedId = String(r?.route?.id || r?.id || rid || '');
    if (savedId) await upsertResourceOwnership('outbound_route', savedId, a.workspaceId, false);
    return r;
  });

  app.post<{ Body: { ids?: string[] } }>('/telephony/outbound-routes/reorder', manageGuard, async (req) => {
    const a = actor(req);
    await ensureOwnershipSynced(a.workspaceId, 'outbound_route', '/v1/outbound-routes', 'routes');
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
    for (const rid of ids) {
      await assertCanCreateOrModifyResource('outbound_route', rid, a.workspaceId, a.role);
    }
    return proxyJson(a.workspaceId, '/v1/outbound-routes/reorder', jsonInit('POST', { ids }), LONG_TIMEOUT_MS);
  });
  app.post('/telephony/outbound-routes/sync', manageGuard, async (req) =>
    proxyJson(actor(req).workspaceId, '/v1/outbound-routes/sync', jsonInit('POST', req.body ?? {}), LONG_TIMEOUT_MS),
  );

  app.put<{ Params: { id: string } }>('/telephony/outbound-routes/:id', manageGuard, async (req) => {
    const a = actor(req);
    await assertCanCreateOrModifyResource('outbound_route', req.params.id, a.workspaceId, a.role);
    const r = await proxyJson(a.workspaceId, `/v1/outbound-routes/${enc(req.params.id)}`, jsonInit('PUT', req.body ?? {}), LONG_TIMEOUT_MS);
    await upsertResourceOwnership('outbound_route', req.params.id, a.workspaceId, false);
    return r;
  });

  app.delete<{ Params: { id: string } }>('/telephony/outbound-routes/:id', manageGuard, async (req) => {
    const a = actor(req);
    await assertCanCreateOrModifyResource('outbound_route', req.params.id, a.workspaceId, a.role);
    const r = await proxyJson(a.workspaceId, `/v1/outbound-routes/${enc(req.params.id)}`, { method: 'DELETE' }, LONG_TIMEOUT_MS);
    await getPool()
      .query(`DELETE FROM workspace_voice_resources WHERE resource_type='outbound_route' AND resource_id=$1`, [req.params.id])
      .catch(() => {});
    return r;
  });

  app.post<{ Params: { id: string } }>('/telephony/outbound-routes/:id/toggle', manageGuard, async (req) => {
    const a = actor(req);
    await assertCanCreateOrModifyResource('outbound_route', req.params.id, a.workspaceId, a.role);
    return proxyJson(a.workspaceId, `/v1/outbound-routes/${enc(req.params.id)}/toggle`, jsonInit('POST', req.body ?? {}), LONG_TIMEOUT_MS);
  });

  // ---------------- Provedor de IA (BYOK por Tenant + Global Master) & Custos Sanitizados ----------------
  app.get('/telephony/ai-providers', async (req) => {
    const a = actor(req);
    const isSuper = isSuperAdminRole(a.role);
    const [raw, histRaw, epRow] = await Promise.all([
      proxyJson(a.workspaceId, '/v1/ai-providers'),
      proxyJson(a.workspaceId, '/v1/calls/history?limit=500').catch(() => ({ history: [] })),
      one<{ byok: Record<string, any> | null }>(
        getPool(),
        `SELECT config->'byokAi' AS byok FROM workspace_channel_endpoints WHERE workspace_id=$1`,
        [a.workspaceId],
      ).catch(() => null),
    ]);

    const timeStats = await computeWorkspaceCallDurationStats(a.workspaceId, histRaw?.history ?? []);
    const byokMap = epRow?.byok ?? {};

    if (isSuper) {
      return {
        ...raw,
        viewMode: 'SUPER_ADMIN_FULL',
        ...timeStats,
      };
    }

    const providers = (Array.isArray(raw?.providers) ? raw.providers : []).map((p: any) => {
      const localCfg = byokMap?.[p.id];
      const decKey = localCfg?.apiKey ? decryptSecret(String(localCfg.apiKey)) : '';
      return {
        id: p.id,
        name: p.name,
        active: localCfg?.active ?? p.active,
        defaultModel: localCfg?.defaultModel || p.defaultModel,
        defaultVoice: localCfg?.defaultVoice || p.defaultVoice,
        audioCodec: localCfg?.audioCodec || p.audioCodec,
        models: p.models,
        byokConfigured: Boolean(decKey),
        maskedByokKey: decKey ? maskSecret(decKey) : '',
      };
    });

    return {
      viewMode: 'CLIENT_TIME_ONLY',
      providers,
      ...timeStats,
    };
  });

  const handleAiProvUpdate = async (req: any) => {
    const a = actor(req);
    const providerId = String(req.params.id || '').trim();
    const body = (req.body ?? {}) as Record<string, any>;

    if (isSuperAdminRole(a.role)) {
      const r = await proxyJson(a.workspaceId, `/v1/ai-providers/${enc(providerId)}`, jsonInit('PUT', body));
      await audit(getPool(), a, 'telephony.ai_provider_update', 'ai_provider', providerId);
      return r;
    }

    // Cliente ADMIN salva chave/preferências BYOK criptografadas em seu próprio workspace
    const currentRow = await one<{ byok: Record<string, any> | null }>(
      getPool(),
      `SELECT config->'byokAi' AS byok FROM workspace_channel_endpoints WHERE workspace_id=$1`,
      [a.workspaceId],
    ).catch(() => null);
    const current = currentRow?.byok?.[providerId] ?? {};
    const encryptedKey =
      typeof body.apiKey === 'string' && body.apiKey.trim()
        ? encryptSecret(body.apiKey.trim())
        : current.apiKey ?? '';
    const nextEntry = {
      active: body.active !== undefined ? Boolean(body.active) : current.active ?? true,
      defaultModel: typeof body.defaultModel === 'string' && body.defaultModel.trim() ? body.defaultModel.trim() : current.defaultModel ?? '',
      defaultVoice: typeof body.defaultVoice === 'string' && body.defaultVoice.trim() ? body.defaultVoice.trim() : current.defaultVoice ?? '',
      audioCodec: typeof body.audioCodec === 'string' && body.audioCodec.trim() ? body.audioCodec.trim() : current.audioCodec ?? 'g711_ulaw',
      apiKey: encryptedKey,
    };
    const nextByok = { ...(currentRow?.byok ?? {}), [providerId]: nextEntry };

    await getPool().query(
      `INSERT INTO workspace_channel_endpoints (workspace_id, config, updated_at)
       VALUES ($1, jsonb_build_object('byokAi', $2::jsonb), now())
       ON CONFLICT (workspace_id) DO UPDATE
       SET config = jsonb_set(COALESCE(workspace_channel_endpoints.config, '{}'::jsonb), '{byokAi}', $2::jsonb, true),
           updated_at = now()`,
      [a.workspaceId, JSON.stringify(nextByok)],
    );
    await audit(getPool(), a, 'telephony.ai_provider_byok_update', 'ai_provider', providerId);
    const dec = decryptSecret(encryptedKey);
    return {
      ok: true,
      mode: 'TENANT_BYOK',
      provider: {
        id: providerId,
        active: nextEntry.active,
        defaultModel: nextEntry.defaultModel,
        defaultVoice: nextEntry.defaultVoice,
        audioCodec: nextEntry.audioCodec,
        byokConfigured: Boolean(dec),
        maskedByokKey: dec ? maskSecret(dec) : '',
      },
    };
  };

  app.post('/telephony/ai-providers', manageGuard, async (req) => {
    const a = actor(req);
    if (!isSuperAdminRole(a.role)) {
      throw new HttpError(403, 'Acesso restrito ao Super Admin', 'Somente Super Admin cadastra novos provedores de IA.');
    }
    const body = (req.body ?? {}) as Record<string, any>;
    const rid = String(body.id || '').trim().toLowerCase();
    if (!rid || !/^[a-z0-9][a-z0-9_-]{1,48}$/.test(rid)) {
      throw new HttpError(400, 'ID de provedor inválido', 'Use de 2 a 49 caracteres alfanuméricos, "-" ou "_".');
    }
    const r = await proxyJson(a.workspaceId, '/v1/ai-providers', jsonInit('POST', { ...body, id: rid }));
    await audit(getPool(), a, 'telephony.ai_provider_create', 'ai_provider', rid);
    return r;
  });

  app.put<{ Params: { id: string } }>('/telephony/ai-providers/:id', manageGuard, handleAiProvUpdate);
  app.post<{ Params: { id: string } }>('/telephony/ai-providers/:id', manageGuard, handleAiProvUpdate);

  app.delete<{ Params: { id: string } }>('/telephony/ai-providers/:id', manageGuard, async (req) => {
    const a = actor(req);
    const providerId = String(req.params.id || '').trim();
    if (isSuperAdminRole(a.role)) {
      const r = await proxyJson(a.workspaceId, `/v1/ai-providers/${enc(providerId)}`, { method: 'DELETE' });
      await audit(getPool(), a, 'telephony.ai_provider_delete', 'ai_provider', providerId);
      return r;
    }

    await getPool().query(
      `UPDATE workspace_channel_endpoints
          SET config = jsonb_set(
                COALESCE(config, '{}'::jsonb),
                '{byokAi}',
                COALESCE(config->'byokAi', '{}'::jsonb) - $2::text,
                true
              ),
              updated_at = now()
        WHERE workspace_id = $1`,
      [a.workspaceId, providerId],
    );
    await audit(getPool(), a, 'telephony.ai_provider_byok_delete', 'ai_provider', providerId);
    return { deleted: true, id: providerId, mode: 'TENANT_BYOK' };
  });

  app.get('/telephony/ai-costs', async (req) => {
    const a = actor(req);
    if (isSuperAdminRole(a.role)) {
      return proxyJson(a.workspaceId, '/v1/ai-costs/summary');
    }
    const histRaw = await proxyJson(a.workspaceId, '/v1/calls/history?limit=500').catch(() => ({ history: [] }));
    const timeStats = await computeWorkspaceCallDurationStats(a.workspaceId, histRaw?.history ?? []);
    return { viewMode: 'CLIENT_TIME_ONLY', ...timeStats };
  });

  app.get('/telephony/ai-costs/summary', async (req) => {
    const a = actor(req);
    if (isSuperAdminRole(a.role)) {
      return proxyJson(a.workspaceId, '/v1/ai-costs/summary');
    }
    const histRaw = await proxyJson(a.workspaceId, '/v1/calls/history?limit=500').catch(() => ({ history: [] }));
    const timeStats = await computeWorkspaceCallDurationStats(a.workspaceId, histRaw?.history ?? []);
    return { viewMode: 'CLIENT_TIME_ONLY', ...timeStats };
  });

  app.get<{ Querystring: { provider?: string; tenantId?: string; limit?: string } }>(
    '/telephony/ai-costs/statement',
    async (req) => {
      const a = actor(req);
      if (!isSuperAdminRole(a.role)) {
        const histRaw = await proxyJson(a.workspaceId, '/v1/calls/history?limit=500').catch(() => ({ history: [] }));
        const timeStats = await computeWorkspaceCallDurationStats(a.workspaceId, histRaw?.history ?? []);
        return { viewMode: 'CLIENT_TIME_ONLY', statement: [], summary: timeStats };
      }
      const qs = new URLSearchParams();
      if (req.query.provider) qs.set('provider', String(req.query.provider));
      if (req.query.tenantId) qs.set('tenantId', String(req.query.tenantId));
      if (req.query.limit) qs.set('limit', String(req.query.limit));
      return proxyJson(a.workspaceId, `/v1/ai-costs/statement${qs.size ? `?${qs}` : ''}`);
    },
  );

  // ---------------- WebRTC Portal Proxy (FR-012) ----------------
  app.post('/telephony/webrtc/token', operateGuard, async (req) => {
    const a = actor(req);
    return proxyJson(a.workspaceId, '/v1/webrtc/token', jsonInit('POST', req.body ?? {}));
  });

  app.post('/telephony/webrtc/offer', operateGuard, async (req) => {
    const a = actor(req);
    return proxyJson(a.workspaceId, '/v1/webrtc/offer', jsonInit('POST', req.body ?? {}), LONG_TIMEOUT_MS);
  });

  app.post<{ Params: { callId: string } }>('/telephony/webrtc/:callId/ice', operateGuard, async (req) => {
    const a = actor(req);
    return proxyJson(a.workspaceId, `/v1/webrtc/${enc(req.params.callId)}/ice`, jsonInit('POST', req.body ?? {}));
  });

  app.delete<{ Params: { callId: string } }>('/telephony/webrtc/:callId', operateGuard, async (req) => {
    const a = actor(req);
    return proxyJson(a.workspaceId, `/v1/webrtc/${enc(req.params.callId)}`, { method: 'DELETE' });
  });

  const ELEVENLABS_VOICE_ID_MAP: Record<string, string> = {
    rachel: '21m00Tcm4TlvDq8ikWAM',
    domi: 'AZnzlk1XvdvUeBnXmlld',
    bella: 'EXAVITQu4vr4xnSDxMaL',
    antoni: 'ErXwobaYiN019PkySvjV',
    elli: 'MF3mGyEYCl7XYWbV9V6O',
    josh: 'TxGEqnHWrfWFTfGW9XjX',
    arnold: 'VR6AewLTigWG4xSOukaG',
    adam: 'pNInz6obpgDQGcFmaJgB',
    sam: 'yoZ06aMxZJJ28mfd3POQ',
  };

  app.post<{
    Body: {
      engine?: string;
      voice?: string;
      model?: string;
      text?: string;
      speed?: number;
      stability?: number;
      similarityBoost?: number;
      optimizeLatency?: number;
    };
  }>(
    '/telephony/voice-preview',
    async (req, reply) => {
      const engine = String(req.body?.engine || 'openai').trim().toLowerCase();
      const rawVoice = String(req.body?.voice || '').trim();
      const speed = Math.min(4.0, Math.max(0.25, Number(req.body?.speed ?? 1) || 1));
      const input = String(
        req.body?.text || `Olá! Eu sou a voz ${rawVoice || 'padrão'} da Voll Solutions para atendimento telefônico.`,
      ).slice(0, 300);

      if (engine === 'kokoro' || engine === 'piper' || engine === 'openai_compatible') {
        const defaultUrl =
          engine === 'piper'
            ? (process.env.TTS_PIPER_URL || process.env.TTS_KOKORO_URL || 'http://127.0.0.1:8880')
            : (process.env.TTS_KOKORO_URL || 'http://127.0.0.1:8880');
        const baseUrl = String((req.body as any)?.baseUrl || defaultUrl).trim().replace(/\/+$/, '');
        const voice = rawVoice || (engine === 'piper' ? 'pt_BR-faber-medium' : 'pf_dora');
        const endpoint = baseUrl.endsWith('/v1') ? `${baseUrl}/audio/speech` : `${baseUrl}/v1/audio/speech`;
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: engine === 'openai_compatible' ? 'tts-1' : engine,
            voice,
            input,
            response_format: 'wav',
            speed: Math.min(2.0, Math.max(0.5, speed)),
          }),
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) {
          const errText = await res.text().catch(() => '');
          return reply.code(res.status).send({
            error: `Falha na prévia TTS (${engine}): ${errText.slice(0, 180) || res.statusText}`,
          });
        }
        const buf = Buffer.from(await res.arrayBuffer());
        return reply
          .header('Content-Type', res.headers.get('content-type') || 'audio/wav')
          .header('Cache-Control', 'no-store')
          .send(buf);
      }

      if (engine === 'inworld' || engine === 'cartesia' || engine === 'gemini_live') {
        const wsId = actor(req).workspaceId;
        try {
          const gwPreview = await proxyJson(wsId, '/v1/tenants/voice-preview', jsonInit('POST', req.body ?? {}));
          if (gwPreview?.audioBase64) {
            const buf = Buffer.from(String(gwPreview.audioBase64), 'base64');
            return reply
              .header('Content-Type', gwPreview.contentType || 'audio/wav')
              .header('Cache-Control', 'no-store')
              .send(buf);
          }
        } catch {
          if (engine === 'gemini_live') {
            return reply.code(503).send({ error: 'Falha ao gerar prévia Gemini Live no gateway (verifique GEMINI_API_KEY).' });
          }
          // Fallback direto abaixo se o gateway estiver offline e a chave vier no request/env da API
        }

        if (engine === 'inworld') {
          const rawKey = typeof (req.body as any)?.apiKey === 'string' ? (req.body as any).apiKey.trim() : '';
          const inworldKey = rawKey && !rawKey.includes('...') && !rawKey.startsWith('••••') ? rawKey : (process.env.INWORLD_API_KEY?.trim() || '');
          if (!inworldKey) {
            return reply.code(503).send({ error: 'INWORLD_API_KEY não configurada no servidor ou no agente.' });
          }
          const ttsRes = await fetch('https://api.inworld.ai/tts/v1/voice', {
            method: 'POST',
            headers: { Authorization: `Basic ${inworldKey}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              text: input,
              voiceId: rawVoice || 'Clive',
              modelId: String(req.body?.model || 'inworld-tts-2').trim(),
              audioConfig: { audioEncoding: 'LINEAR16', speakingRate: Math.min(1.5, Math.max(0.5, speed)) },
            }),
            signal: AbortSignal.timeout(10_000),
          });
          if (!ttsRes.ok) {
            const errText = await ttsRes.text().catch(() => '');
            return reply.code(ttsRes.status).send({ error: errText.slice(0, 200) || `Erro Inworld TTS (${ttsRes.status})` });
          }
          const ct = ttsRes.headers.get('content-type') || '';
          if (ct.includes('application/json')) {
            const json = await ttsRes.json().catch(() => ({}));
            const buf = Buffer.from(String(json?.audioContent || json?.audio || ''), 'base64');
            return reply.header('Content-Type', 'audio/wav').header('Cache-Control', 'no-store').send(buf);
          }
          const buf = Buffer.from(await ttsRes.arrayBuffer());
          return reply.header('Content-Type', ct || 'audio/wav').header('Cache-Control', 'no-store').send(buf);
        }

        const rawKey = typeof (req.body as any)?.apiKey === 'string' ? (req.body as any).apiKey.trim() : '';
        const cartesiaKey = rawKey && !rawKey.includes('...') && !rawKey.startsWith('••••') ? rawKey : (process.env.CARTESIA_API_KEY?.trim() || '');
        if (!cartesiaKey) {
          return reply.code(503).send({ error: 'CARTESIA_API_KEY não configurada no servidor ou no agente.' });
        }
        const apiVersion = String((req.body as any)?.apiVersion || process.env.CARTESIA_API_VERSION || '2026-08-14').trim();
        const ttsRes = await fetch('https://api.cartesia.ai/tts/bytes', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${cartesiaKey}`,
            'Cartesia-Version': apiVersion,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model_id: String(req.body?.model || 'sonic-3.6').trim(),
            transcript: input,
            voice: { mode: 'id', id: rawVoice || 'db6b0ed5-d5d3-463d-ae85-518a07d3c2b4' },
            language: String((req.body as any)?.language || 'pt'),
            output_format: { container: 'wav', encoding: 'pcm_s16le', sample_rate: 24000 },
          }),
          signal: AbortSignal.timeout(10_000),
        });
        if (!ttsRes.ok) {
          const errText = await ttsRes.text().catch(() => '');
          return reply.code(ttsRes.status).send({ error: errText.slice(0, 200) || `Erro Cartesia TTS (${ttsRes.status})` });
        }
        const buf = Buffer.from(await ttsRes.arrayBuffer());
        return reply.header('Content-Type', 'audio/wav').header('Cache-Control', 'no-store').send(buf);
      }

      if (engine === 'elevenlabs') {
        const elevenKey = process.env.ELEVENLABS_API_KEY?.trim();
        if (!elevenKey) {
          return reply.code(503).send({ error: 'ELEVENLABS_API_KEY não configurada no servidor.' });
        }
        const mapped = ELEVENLABS_VOICE_ID_MAP[rawVoice.toLowerCase()];
        const elevenVoiceId = mapped || rawVoice || ELEVENLABS_VOICE_ID_MAP.rachel;
        const modelId = String(req.body?.model || 'eleven_turbo_v2_5').trim();
        const stability = Math.min(1, Math.max(0, Number(req.body?.stability ?? 0.5)));
        const similarityBoost = Math.min(1, Math.max(0, Number(req.body?.similarityBoost ?? 0.75)));
        const optimizeLatency = Math.min(4, Math.max(0, Math.round(Number(req.body?.optimizeLatency ?? 3))));

        const res = await fetch(
          `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(elevenVoiceId)}?optimize_streaming_latency=${optimizeLatency}`,
          {
            method: 'POST',
            headers: {
              'xi-api-key': elevenKey,
              'Content-Type': 'application/json',
              Accept: 'audio/mpeg',
            },
            body: JSON.stringify({
              text: input,
              model_id: modelId,
              voice_settings: {
                stability,
                similarity_boost: similarityBoost,
                speed: Math.min(1.2, Math.max(0.7, speed)),
              },
            }),
          },
        );

        if (!res.ok) {
          const errText = await res.text().catch(() => '');
          return reply.code(res.status).send({ error: errText || `Erro ElevenLabs TTS (${res.status})` });
        }

        const buf = Buffer.from(await res.arrayBuffer());
        return reply.header('Content-Type', 'audio/mpeg').send(buf);
      }

      const apiKey = process.env.OPENAI_API_KEY?.trim();
      if (!apiKey) {
        return reply.code(503).send({ error: 'OPENAI_API_KEY não configurada no servidor.' });
      }
      const voice = (rawVoice || 'marin').toLowerCase();

      const res = await fetch('https://api.openai.com/v1/audio/speech', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'gpt-4o-mini-tts',
          voice,
          speed,
          input,
          response_format: 'mp3',
        }),
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        return reply.code(res.status).send({ error: errText || `Erro OpenAI TTS (${res.status})` });
      }

      const buf = Buffer.from(await res.arrayBuffer());
      return reply.header('Content-Type', 'audio/mpeg').send(buf);
    },
  );
}
