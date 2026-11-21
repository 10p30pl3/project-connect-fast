/**
 * Meta WhatsApp Embedded Signup — Coexistence (WhatsApp Business App) + WhatsApp Business Calling.
 *
 * Rotas autenticadas (sob /api):
 * - GET  /meta/embedded-signup/config              : retorna appId/configId/graphVersion e status de env
 * - POST /meta/embedded-signup/exchange            : troca code OAuth por token, assina webhooks (subscribed_apps),
 *                                                    dispara sync Coexistence (smb_app_data) e habilita Calling (/settings)
 * - POST /meta/connections/:id/calling             : habilita/desabilita WhatsApp Business Calling no número conectado
 * - POST /meta/connections/:id/coexistence-sync    : dispara/reexecuta sincronização smb_app_state_sync e history (janela 24h)
 */
import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  isSuperAdminRole,
  MetaCallingSettingsUpdateSchema,
  MetaCoexistenceSyncRequestSchema,
  MetaEmbeddedSignupExchangeSchema,
  type MetaOnboardingMetadata,
} from '@voll/shared';
import { actor, CAN, requireRoles } from '../auth/context.js';
import { config } from '../config.js';
import { getPool, one } from '../db/pool.js';
import { audit } from '../lib/audit.js';
import { decryptSecret, encryptSecret } from '../lib/crypto.js';
import { forbidden, HttpError, notFound, parse } from '../lib/problem.js';
import { connectionDto } from './catalog.js';

const GRAPH_TIMEOUT_MS = 15_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const enc = encodeURIComponent;

async function assertWorkspaceVoiceAgent(db: any, workspaceId: string, tenantId: string) {
  const own = await one<{ workspace_id: string | null }>(
    db,
    `SELECT workspace_id FROM workspace_voice_resources WHERE resource_type='agent' AND resource_id=$1`,
    [tenantId],
  ).catch(() => null);
  if (own && own.workspace_id && own.workspace_id !== workspaceId) {
    throw forbidden('Este Agente de Voz pertence a outra empresa.');
  }
}

function getMetaEnv() {
  const appId = String(process.env.META_APP_ID ?? config.metaAppId ?? '').trim();
  const appSecret = String(process.env.META_APP_SECRET ?? config.metaAppSecret ?? '').trim();
  const configId = String(process.env.META_EMBEDDED_SIGNUP_CONFIG_ID ?? config.metaEmbeddedSignupConfigId ?? '').trim();
  const graphVersion = String(process.env.META_GRAPH_VERSION ?? config.metaGraphVersion ?? 'v21.0').trim() || 'v21.0';
  const missingEnv: string[] = [];
  if (!appId) missingEnv.push('META_APP_ID');
  if (!appSecret) missingEnv.push('META_APP_SECRET');
  if (!configId) missingEnv.push('META_EMBEDDED_SIGNUP_CONFIG_ID');
  return {
    appId,
    appSecret,
    configId,
    graphVersion,
    missingEnv,
    configured: missingEnv.length === 0,
  };
}

type GraphCallResult = {
  ok: boolean;
  status: number;
  data: any;
  errorMessage?: string;
};

async function graphRequest(
  graphVersion: string,
  path: string,
  opts: {
    method?: 'GET' | 'POST';
    accessToken?: string;
    body?: Record<string, unknown>;
  } = {},
): Promise<GraphCallResult> {
  const url = `https://graph.facebook.com/${enc(graphVersion)}/${path.replace(/^\/+/, '')}`;
  const headers: Record<string, string> = {};
  if (opts.accessToken) headers.Authorization = `Bearer ${opts.accessToken}`;
  if (opts.body) headers['Content-Type'] = 'application/json';

  const res = await fetch(url, {
    method: opts.method ?? 'GET',
    headers,
    ...(opts.body ? { body: JSON.stringify(opts.body) } : {}),
    signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS),
  });
  const text = await res.text().catch(() => '');
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text.slice(0, 300) };
  }
  if (!res.ok) {
    const metaMsg = data?.error?.error_user_msg || data?.error?.message || text.slice(0, 240) || `HTTP ${res.status}`;
    return { ok: false, status: res.status, data, errorMessage: String(metaMsg) };
  }
  return { ok: true, status: res.status, data };
}

function buildWebhookCallbackUrl(req: any, connectionId: string): string {
  const configuredPublic = String(process.env.API_PUBLIC_URL ?? config.publicUrl ?? '').trim().replace(/\/+$/, '');
  if (configuredPublic) {
    return `${configuredPublic}/api/webhooks/whatsapp-calling/${connectionId}`;
  }
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  return host ? `${proto}://${host}/api/webhooks/whatsapp-calling/${connectionId}` : `/api/webhooks/whatsapp-calling/${connectionId}`;
}

export async function metaEmbeddedSignupRoutes(app: FastifyInstance) {
  app.get('/meta/embedded-signup/config', async () => {
    const env = getMetaEnv();
    return {
      configured: env.configured,
      missingEnv: env.missingEnv,
      appId: env.appId || null,
      configId: env.configId || null,
      graphVersion: env.graphVersion,
      coexistenceSupported: true,
      callingSupported: true,
    };
  });

  app.post('/meta/embedded-signup/exchange', { preHandler: requireRoles(...CAN.admin) }, async (req) => {
    const env = getMetaEnv();
    if (!env.appId || !env.appSecret) {
      throw new HttpError(
        422,
        'Meta Embedded Signup não configurado no servidor',
        `Defina as variáveis de ambiente ${env.missingEnv.join(', ')} no servidor da API antes de conectar contas Meta.`,
      );
    }

    const input = parse(MetaEmbeddedSignupExchangeSchema, req.body);
    const db = getPool();
    const isSuper = isSuperAdminRole(req.user.role);
    const warnings: string[] = [];

    // 1. Troca authorization code por Business Access Token permanente
    const tokenRes = await graphRequest(env.graphVersion, 'oauth/access_token', {
      method: 'POST',
      body: {
        client_id: env.appId,
        client_secret: env.appSecret,
        code: input.code,
      },
    });
    const accessToken = String(tokenRes.data?.access_token ?? '').trim();
    if (!tokenRes.ok || !accessToken) {
      throw new HttpError(
        502,
        'Falha ao trocar código OAuth na Meta',
        tokenRes.errorMessage ?? 'A Graph API não retornou access_token.',
      );
    }

    let wabaId = input.wabaId?.trim() || '';
    let phoneNumberId = input.phoneNumberId?.trim() || '';
    let displayPhoneNumber: string | null = null;
    let verifiedName: string | null = null;
    let isOnBizApp = input.eventType === 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING';

    // 1b. Fallback via /debug_token caso o postMessage WA_EMBEDDED_SIGNUP não tenha entregado wabaId
    if (!wabaId) {
      const appAccessToken = `${env.appId}|${env.appSecret}`;
      const debugRes = await graphRequest(
        env.graphVersion,
        `debug_token?input_token=${enc(accessToken)}`,
        { accessToken: appAccessToken },
      );
      const scopes = Array.isArray(debugRes.data?.data?.granular_scopes) ? debugRes.data.data.granular_scopes : [];
      for (const sc of scopes) {
        if (
          (sc?.scope === 'whatsapp_business_management' || sc?.scope === 'whatsapp_business_messaging') &&
          Array.isArray(sc?.target_ids) &&
          sc.target_ids.length > 0
        ) {
          wabaId = String(sc.target_ids[0] ?? '').trim();
          if (wabaId) break;
        }
      }
    }

    // 2. Descobrir phoneNumberId e metadados do número (incluindo confirmação de Coexistence)
    if (wabaId && !phoneNumberId) {
      const phonesRes = await graphRequest(
        env.graphVersion,
        `${enc(wabaId)}/phone_numbers?fields=id,display_phone_number,verified_name,is_on_biz_app,platform_type`,
        { accessToken },
      );
      if (phonesRes.ok && Array.isArray(phonesRes.data?.data) && phonesRes.data.data.length > 0) {
        const first = phonesRes.data.data[0];
        phoneNumberId = String(first.id ?? '').trim();
        displayPhoneNumber = first.display_phone_number ? String(first.display_phone_number) : null;
        verifiedName = first.verified_name ? String(first.verified_name) : null;
        if (first.is_on_biz_app === true || first.platform_type === 'CLOUD_API_COEXISTENCE') {
          isOnBizApp = true;
        }
      } else if (!phonesRes.ok) {
        warnings.push(`Não foi possível listar números da WABA ${wabaId}: ${phonesRes.errorMessage}`);
      }
    } else if (phoneNumberId) {
      const phoneInfoRes = await graphRequest(
        env.graphVersion,
        `${enc(phoneNumberId)}?fields=display_phone_number,verified_name,is_on_biz_app,platform_type`,
        { accessToken },
      );
      if (phoneInfoRes.ok && phoneInfoRes.data) {
        displayPhoneNumber = phoneInfoRes.data.display_phone_number ? String(phoneInfoRes.data.display_phone_number) : null;
        verifiedName = phoneInfoRes.data.verified_name ? String(phoneInfoRes.data.verified_name) : null;
        if (phoneInfoRes.data.is_on_biz_app === true || phoneInfoRes.data.platform_type === 'CLOUD_API_COEXISTENCE') {
          isOnBizApp = true;
        }
      }
    }

    const coexistenceActive = Boolean(input.enableCoexistence && (isOnBizApp || input.eventType === 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING'));

    // 3. Validar agente de voz (tenantId) e fazer upsert da conexão no workspace
    if (input.tenantId) {
      await assertWorkspaceVoiceAgent(db, req.user.ws, input.tenantId);
    }

    let existingConn: any = null;
    if (input.connectionId) {
      existingConn = await one(
        db,
        `SELECT * FROM connections WHERE id = $1 AND workspace_id = $2`,
        [input.connectionId, req.user.ws],
      );
      if (!existingConn) throw notFound('Conexão');
      if (existingConn.channel_type !== 'WEBRTC' && existingConn.channel_type !== 'WHATSAPP') {
        throw new HttpError(
          422,
          'Tipo de canal incompatível',
          'O Meta Embedded Signup só pode ser vinculado a canais do tipo WEBRTC ou WHATSAPP.',
        );
      }
    }

    const prevConfig = (existingConn?.config && typeof existingConn.config === 'object') ? { ...existingConn.config } : {};
    const verifyToken = String(prevConfig.whatsappVerifyToken ?? '').trim() || `wtok_${crypto.randomBytes(16).toString('hex')}`;
    const targetChannelType = existingConn?.channel_type ?? input.channelType;
    const targetProvider = existingConn?.provider ?? (targetChannelType === 'WEBRTC' ? 'WEBRTC_NATIVE' : 'META_CLOUD');
    const defaultLabel = verifiedName || displayPhoneNumber || (wabaId ? `WABA ${wabaId}` : 'Meta WhatsApp');
    const targetName =
      input.name?.trim() ||
      existingConn?.name ||
      (targetChannelType === 'WEBRTC'
        ? `WhatsApp Calling · ${defaultLabel}`
        : `WhatsApp Cloud · ${defaultLabel}`);

    const nextConfig: Record<string, any> = {
      ...prevConfig,
      ...(targetChannelType === 'WEBRTC'
        ? {
            webrtcMode: prevConfig.webrtcMode === 'WEB' ? 'BOTH' : prevConfig.webrtcMode ?? 'BOTH',
            publicWidgetKey: prevConfig.publicWidgetKey || `wrtc_${crypto.randomBytes(16).toString('hex')}`,
            allowedOrigins: Array.isArray(prevConfig.allowedOrigins) ? prevConfig.allowedOrigins : [],
          }
        : {}),
      ...(input.tenantId !== undefined ? { tenantId: input.tenantId } : {}),
      ...(displayPhoneNumber && !prevConfig.defaultCallerId ? { defaultCallerId: displayPhoneNumber } : {}),
      whatsappPhoneNumberId: phoneNumberId || prevConfig.whatsappPhoneNumberId || null,
      whatsappBusinessAccountId: wabaId || prevConfig.whatsappBusinessAccountId || null,
      whatsappVerifyToken: verifyToken,
      // Não duplica META_APP_SECRET no banco para permitir rotação via .env; preserva apenas se já configurado manualmente
      ...(prevConfig.whatsappAppSecret ? { whatsappAppSecret: prevConfig.whatsappAppSecret } : {}),
      whatsappAccessToken: encryptSecret(accessToken),
      technical: {
        ...(prevConfig.technical ?? {}),
        whatsapp: {
          ...(prevConfig.technical?.whatsapp ?? {}),
          apiBaseUrl: prevConfig.technical?.whatsapp?.apiBaseUrl ?? 'https://graph.facebook.com',
          apiVersion: env.graphVersion,
        },
      },
    };

    let savedConn: any;
    if (existingConn) {
      savedConn = await one(
        db,
        `UPDATE connections
            SET name = $3,
                active = true,
                config = $4,
                updated_at = now()
          WHERE id = $1 AND workspace_id = $2
          RETURNING *`,
        [existingConn.id, req.user.ws, targetName, nextConfig],
      );
    } else {
      const webhookSecret = `whsec_${crypto.randomBytes(18).toString('hex')}`;
      savedConn = await one(
        db,
        `INSERT INTO connections (workspace_id, name, channel_type, provider, webhook_secret, config, active)
         VALUES ($1, $2, $3::channel_type, $4, $5, $6, true)
         RETURNING *`,
        [req.user.ws, targetName, targetChannelType, targetProvider, webhookSecret, nextConfig],
      );
    }

    const webhookUrl = buildWebhookCallbackUrl(req, savedConn.id);

    // 4. Assinar App na WABA (subscribed_apps)
    let webhookSubscribed = false;
    const subscribedFields = coexistenceActive
      ? ['calls', 'messages', 'account_update', 'smb_app_state_sync', 'history', 'smb_message_echoes']
      : ['calls', 'messages', 'account_update'];

    if (wabaId) {
      const subBody: Record<string, unknown> = {};
      if (webhookUrl.startsWith('https://')) {
        subBody.override_callback_uri = webhookUrl;
        subBody.verify_token = verifyToken;
      }
      const subRes = await graphRequest(env.graphVersion, `${enc(wabaId)}/subscribed_apps`, {
        method: 'POST',
        accessToken,
        ...(Object.keys(subBody).length > 0 ? { body: subBody } : {}),
      });
      if (subRes.ok) {
        webhookSubscribed = true;
      } else {
        warnings.push(`Falha ao assinar webhook (subscribed_apps) na WABA ${wabaId}: ${subRes.errorMessage}`);
      }
    } else {
      warnings.push('WABA ID não retornado no Embedded Signup; assinatura automática de webhooks (subscribed_apps) ignorada.');
    }

    // 5. Coexistence: disparar sync de contatos (smb_app_state_sync) e histórico (history) dentro da janela de 24h
    let smbContactsSyncStatus: MetaOnboardingMetadata['smbContactsSyncStatus'] = 'NOT_REQUESTED';
    let smbHistorySyncStatus: MetaOnboardingMetadata['smbHistorySyncStatus'] = 'NOT_REQUESTED';

    if (coexistenceActive && input.syncCoexistenceData && phoneNumberId) {
      const contactsRes = await graphRequest(env.graphVersion, `${enc(phoneNumberId)}/smb_app_data`, {
        method: 'POST',
        accessToken,
        body: { messaging_product: 'whatsapp', sync_type: 'smb_app_state_sync' },
      });
      if (contactsRes.ok) {
        smbContactsSyncStatus = 'REQUESTED';
      } else {
        smbContactsSyncStatus = 'FAILED';
        warnings.push(`Sync de contatos Coexistence (smb_app_state_sync) falhou: ${contactsRes.errorMessage}`);
      }

      const historyRes = await graphRequest(env.graphVersion, `${enc(phoneNumberId)}/smb_app_data`, {
        method: 'POST',
        accessToken,
        body: { messaging_product: 'whatsapp', sync_type: 'history' },
      });
      if (historyRes.ok) {
        smbHistorySyncStatus = 'REQUESTED';
      } else {
        smbHistorySyncStatus = 'FAILED';
        warnings.push(`Sync de histórico Coexistence (history) falhou: ${historyRes.errorMessage}`);
      }
    }

    // 6. Habilitar WhatsApp Business Calling via POST /{phone_number_id}/settings
    let callingEnabled = false;
    let callingStatus: MetaOnboardingMetadata['callingStatus'] = 'UNKNOWN';
    let callingLastError: string | null = null;

    if (input.enableCalling) {
      if (!phoneNumberId) {
        callingStatus = 'ERROR';
        callingLastError = 'Phone Number ID ausente para habilitar WhatsApp Calling.';
        warnings.push(callingLastError);
      } else {
        const callingRes = await graphRequest(env.graphVersion, `${enc(phoneNumberId)}/settings`, {
          method: 'POST',
          accessToken,
          body: {
            calling: {
              status: 'ENABLED',
              call_icon_visibility: input.callIconVisibility,
              callback_permission_status: input.callbackPermissionStatus,
            },
          },
        });
        if (callingRes.ok) {
          callingEnabled = true;
          callingStatus = 'ENABLED';
        } else {
          callingEnabled = false;
          callingStatus = 'ERROR';
          callingLastError = callingRes.errorMessage ?? 'Erro ao habilitar Calling na Meta.';
          warnings.push(`Não foi possível habilitar WhatsApp Calling agora: ${callingLastError}`);
        }
      }
    } else {
      callingStatus = 'DISABLED';
    }

    // 7. Persistir metadados finais de onboarding no JSONB da conexão
    const metaOnboarding: MetaOnboardingMetadata = {
      source: 'EMBEDDED_SIGNUP',
      eventType: input.eventType ?? (coexistenceActive ? 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING' : 'FINISH'),
      businessId: input.businessId ?? null,
      displayPhoneNumber,
      verifiedName,
      coexistenceEnabled: coexistenceActive,
      coexistenceStatus: coexistenceActive
        ? smbContactsSyncStatus === 'REQUESTED' || smbHistorySyncStatus === 'REQUESTED'
          ? 'ACTIVE'
          : 'PENDING_SYNC'
        : 'NOT_APPLICABLE',
      callingEnabled,
      callingStatus,
      callingLastError,
      webhookSubscribed,
      webhookFields: subscribedFields,
      smbContactsSyncStatus,
      smbHistorySyncStatus,
      connectedAt: new Date().toISOString(),
    };

    const finalConfig = {
      ...nextConfig,
      technical: {
        ...nextConfig.technical,
        whatsapp: {
          ...nextConfig.technical?.whatsapp,
          webhookUrl,
        },
      },
      metaOnboarding,
    };

    savedConn = await one(
      db,
      `UPDATE connections SET config = $2, updated_at = now() WHERE id = $1 RETURNING *`,
      [savedConn.id, finalConfig],
    );

    await audit(db, actor(req), 'meta.embedded_signup.completed', 'connection', savedConn.id, {
      after: {
        wabaId: wabaId || null,
        phoneNumberId: phoneNumberId || null,
        coexistenceEnabled: coexistenceActive,
        callingStatus,
        webhookSubscribed,
        warningsCount: warnings.length,
      },
    });

    return {
      connection: connectionDto(savedConn, isSuper),
      webhookUrl,
      warnings,
      steps: {
        tokenExchanged: true,
        webhookSubscribed,
        coexistenceEnabled: coexistenceActive,
        smbContactsSyncStatus,
        smbHistorySyncStatus,
        callingStatus,
      },
    };
  });

  app.post<{ Params: { id: string } }>(
    '/meta/connections/:id/calling',
    { preHandler: requireRoles(...CAN.admin) },
    async (req) => {
      const input = parse(MetaCallingSettingsUpdateSchema, req.body);
      if (!UUID_RE.test(req.params.id)) throw notFound('Conexão');
      const db = getPool();
      const env = getMetaEnv();
      const isSuper = isSuperAdminRole(req.user.role);

      const conn = await one<any>(
        db,
        `SELECT * FROM connections WHERE id = $1 AND workspace_id = $2`,
        [req.params.id, req.user.ws],
      );
      if (!conn) throw notFound('Conexão');

      const phoneNumberId = String(conn.config?.whatsappPhoneNumberId ?? '').trim();
      const accessToken = decryptSecret(conn.config?.whatsappAccessToken);
      if (!phoneNumberId || !accessToken) {
        throw new HttpError(
          422,
          'Credenciais Meta incompletas',
          'Conecte a conta via Embedded Signup ou informe Phone Number ID e Access Token antes de configurar Calling.',
        );
      }

      const callingRes = await graphRequest(env.graphVersion, `${enc(phoneNumberId)}/settings`, {
        method: 'POST',
        accessToken,
        body: {
          calling: {
            status: input.status,
            call_icon_visibility: input.callIconVisibility,
            callback_permission_status: input.callbackPermissionStatus,
          },
        },
      });

      const prevMeta = (conn.config?.metaOnboarding && typeof conn.config.metaOnboarding === 'object')
        ? conn.config.metaOnboarding
        : { source: 'MANUAL', coexistenceEnabled: false, coexistenceStatus: 'NOT_APPLICABLE', webhookSubscribed: false };

      if (!callingRes.ok) {
        const failedMeta = {
          ...prevMeta,
          callingEnabled: false,
          callingStatus: 'ERROR',
          callingLastError: callingRes.errorMessage ?? 'Erro ao atualizar configurações de Calling na Meta.',
        };
        await db.query(`UPDATE connections SET config = $2, updated_at = now() WHERE id = $1`, [
          conn.id,
          { ...conn.config, metaOnboarding: failedMeta },
        ]);
        throw new HttpError(502, 'Falha ao configurar WhatsApp Calling na Meta', failedMeta.callingLastError);
      }

      const updatedMeta = {
        ...prevMeta,
        callingEnabled: input.status === 'ENABLED',
        callingStatus: input.status,
        callingLastError: null,
      };
      const updated = await one(
        db,
        `UPDATE connections SET config = $2, updated_at = now() WHERE id = $1 RETURNING *`,
        [conn.id, { ...conn.config, metaOnboarding: updatedMeta }],
      );

      await audit(db, actor(req), 'meta.calling.updated', 'connection', conn.id, {
        after: { status: input.status, phoneNumberId },
      });

      return {
        ok: true,
        callingStatus: input.status,
        connection: connectionDto(updated, isSuper),
      };
    },
  );

  app.post<{ Params: { id: string } }>(
    '/meta/connections/:id/coexistence-sync',
    { preHandler: requireRoles(...CAN.admin) },
    async (req) => {
      const input = parse(MetaCoexistenceSyncRequestSchema, req.body ?? {});
      if (!UUID_RE.test(req.params.id)) throw notFound('Conexão');
      const db = getPool();
      const env = getMetaEnv();
      const isSuper = isSuperAdminRole(req.user.role);

      const conn = await one<any>(
        db,
        `SELECT * FROM connections WHERE id = $1 AND workspace_id = $2`,
        [req.params.id, req.user.ws],
      );
      if (!conn) throw notFound('Conexão');

      const phoneNumberId = String(conn.config?.whatsappPhoneNumberId ?? '').trim();
      const accessToken = decryptSecret(conn.config?.whatsappAccessToken);
      if (!phoneNumberId || !accessToken) {
        throw new HttpError(
          422,
          'Credenciais Meta incompletas',
          'Conecte a conta via Embedded Signup antes de sincronizar dados do WhatsApp Business App.',
        );
      }

      const results: Record<string, { ok: boolean; error?: string }> = {};
      const prevMeta = (conn.config?.metaOnboarding && typeof conn.config.metaOnboarding === 'object')
        ? { ...conn.config.metaOnboarding }
        : {
            source: 'EMBEDDED_SIGNUP',
            coexistenceEnabled: true,
            coexistenceStatus: 'PENDING_SYNC',
            callingEnabled: false,
            callingStatus: 'UNKNOWN',
            webhookSubscribed: false,
          };

      for (const syncType of input.syncTypes) {
        const res = await graphRequest(env.graphVersion, `${enc(phoneNumberId)}/smb_app_data`, {
          method: 'POST',
          accessToken,
          body: { messaging_product: 'whatsapp', sync_type: syncType },
        });
        results[syncType] = res.ok ? { ok: true } : { ok: false, error: res.errorMessage };
        if (syncType === 'smb_app_state_sync') {
          prevMeta.smbContactsSyncStatus = res.ok ? 'REQUESTED' : 'FAILED';
        }
        if (syncType === 'history') {
          prevMeta.smbHistorySyncStatus = res.ok ? 'REQUESTED' : 'FAILED';
        }
      }

      prevMeta.coexistenceEnabled = true;
      if (prevMeta.smbContactsSyncStatus === 'REQUESTED' || prevMeta.smbHistorySyncStatus === 'REQUESTED') {
        prevMeta.coexistenceStatus = 'ACTIVE';
      }

      const updated = await one(
        db,
        `UPDATE connections SET config = $2, updated_at = now() WHERE id = $1 RETURNING *`,
        [conn.id, { ...conn.config, metaOnboarding: prevMeta }],
      );

      await audit(db, actor(req), 'meta.coexistence.sync_requested', 'connection', conn.id, {
        after: { phoneNumberId, results },
      });

      return {
        ok: Object.values(results).every((r) => r.ok),
        results,
        connection: connectionDto(updated, isSuper),
      };
    },
  );
}
