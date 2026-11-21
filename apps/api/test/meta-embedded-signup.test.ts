import { createHmac } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { closePool, getPool, one } from '../src/db/pool.js';
import { api, login, makeApp, resetDb, type Api } from './helpers.js';

let app: FastifyInstance;
let a: Api;
const originalFetch = globalThis.fetch;
const savedEnv = {
  META_APP_ID: process.env.META_APP_ID,
  META_APP_SECRET: process.env.META_APP_SECRET,
  META_EMBEDDED_SIGNUP_CONFIG_ID: process.env.META_EMBEDDED_SIGNUP_CONFIG_ID,
  META_GRAPH_VERSION: process.env.META_GRAPH_VERSION,
};

function restoreMetaEnv() {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

function signMeta(rawBody: string, secret: string): string {
  return 'sha256=' + createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

beforeAll(async () => {
  app = await makeApp();
});

afterAll(async () => {
  await app.close();
  await closePool();
});

beforeEach(async () => {
  await resetDb();
  a = api(app, await login(app));
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  restoreMetaEnv();
  vi.restoreAllMocks();
});

describe('Meta WhatsApp Embedded Signup (Coexistence + Calling)', () => {
  it('reporta variáveis pendentes em /meta/embedded-signup/config e nunca vaza appSecret', async () => {
    delete process.env.META_APP_ID;
    delete process.env.META_APP_SECRET;
    delete process.env.META_EMBEDDED_SIGNUP_CONFIG_ID;

    const r1 = await a.get('/meta/embedded-signup/config');
    expect(r1.status).toBe(200);
    const body1 = r1.body;
    expect(body1.configured).toBe(false);
    expect(body1.missingEnv).toEqual(
      expect.arrayContaining(['META_APP_ID', 'META_APP_SECRET', 'META_EMBEDDED_SIGNUP_CONFIG_ID']),
    );
    expect(body1.appSecret).toBeUndefined();

    process.env.META_APP_ID = '1234567890';
    process.env.META_APP_SECRET = 'super-secret-meta-key';
    process.env.META_EMBEDDED_SIGNUP_CONFIG_ID = 'cfg-999';
    process.env.META_GRAPH_VERSION = 'v22.0';

    const r2 = await a.get('/meta/embedded-signup/config');
    expect(r2.status).toBe(200);
    const body2 = r2.body;
    expect(body2.configured).toBe(true);
    expect(body2.appId).toBe('1234567890');
    expect(body2.configId).toBe('cfg-999');
    expect(body2.graphVersion).toBe('v22.0');
    expect(body2.coexistenceSupported).toBe(true);
    expect(body2.callingSupported).toBe(true);
    expect(JSON.stringify(body2)).not.toContain('super-secret-meta-key');
  });

  it('executa exchange completo: OAuth token, subscribed_apps, Coexistence sync (smb_app_data) e Calling (/settings)', async () => {
    process.env.META_APP_ID = 'app-meta-1';
    process.env.META_APP_SECRET = 'meta-secret-1';
    process.env.META_EMBEDDED_SIGNUP_CONFIG_ID = 'cfg-meta-1';
    process.env.META_GRAPH_VERSION = 'v21.0';

    const calls: { url: string; method: string; body?: any }[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const parsedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ url, method, body: parsedBody });

      if (url.endsWith('/oauth/access_token')) {
        return jsonResponse({ access_token: 'EAA_TEST_PERMANENT_TOKEN_1234', token_type: 'bearer' });
      }
      if (url.includes('/phone-551199999?fields=')) {
        return jsonResponse({
          id: 'phone-551199999',
          display_phone_number: '+55 11 99999-0000',
          verified_name: 'Voll Connect Oficial',
          is_on_biz_app: true,
          platform_type: 'CLOUD_API_COEXISTENCE',
        });
      }
      if (url.endsWith('/waba-777/subscribed_apps')) {
        return jsonResponse({ success: true });
      }
      if (url.endsWith('/phone-551199999/smb_app_data')) {
        return jsonResponse({ messaging_product: 'whatsapp', request_id: `req-${parsedBody?.sync_type}` });
      }
      if (url.endsWith('/phone-551199999/settings')) {
        return jsonResponse({ success: true });
      }
      return jsonResponse({ error: { message: `Unexpected URL: ${url}` } }, 404);
    }) as typeof fetch;

    const res = await a.post('/meta/embedded-signup/exchange', {
      code: 'oauth-code-xyz',
      wabaId: 'waba-777',
      phoneNumberId: 'phone-551199999',
      businessId: 'biz-123',
      eventType: 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING',
      channelType: 'WEBRTC',
      enableCoexistence: true,
      enableCalling: true,
      syncCoexistenceData: true,
    });

    expect(res.status).toBe(200);
    const body = res.body;
    expect(body.warnings).toEqual([]);
    expect(body.steps).toMatchObject({
      tokenExchanged: true,
      webhookSubscribed: true,
      coexistenceEnabled: true,
      smbContactsSyncStatus: 'REQUESTED',
      smbHistorySyncStatus: 'REQUESTED',
      callingStatus: 'ENABLED',
    });

    expect(body.connection.channelType).toBe('WEBRTC');
    expect(body.connection.whatsappPhoneNumberId).toBe('phone-551199999');
    expect(body.connection.whatsappBusinessAccountId).toBe('waba-777');
    expect(body.connection.hasWhatsappAccessToken).toBe(true);
    expect(body.connection.whatsappAccessTokenMasked).toBe('••••1234');
    // Não duplica META_APP_SECRET no banco (permite rotação via .env)
    expect(body.connection.hasWhatsappAppSecret).toBe(false);

    // Verifica que o accessToken foi persistido criptografado (AES-256-GCM prefixo v1:)
    const rawRow = await one<{ config: any }>(getPool(), `SELECT config FROM connections WHERE id = $1`, [body.connection.id]);
    expect(String(rawRow?.config?.whatsappAccessToken ?? '')).toMatch(/^v1:/);
    expect(rawRow?.config?.whatsappAppSecret).toBeUndefined();
    expect(body.connection.metaOnboarding).toMatchObject({
      source: 'EMBEDDED_SIGNUP',
      coexistenceEnabled: true,
      coexistenceStatus: 'ACTIVE',
      callingEnabled: true,
      callingStatus: 'ENABLED',
      webhookSubscribed: true,
      displayPhoneNumber: '+55 11 99999-0000',
      verifiedName: 'Voll Connect Oficial',
    });

    // Verifica que todas as chamadas à Graph API foram feitas com os payloads esperados
    expect(calls.some((c) => c.url.endsWith('/oauth/access_token') && c.body.code === 'oauth-code-xyz')).toBe(true);
    expect(calls.some((c) => c.url.endsWith('/waba-777/subscribed_apps'))).toBe(true);
    expect(calls.some((c) => c.url.endsWith('/phone-551199999/smb_app_data') && c.body.sync_type === 'smb_app_state_sync')).toBe(true);
    expect(calls.some((c) => c.url.endsWith('/phone-551199999/smb_app_data') && c.body.sync_type === 'history')).toBe(true);
    expect(calls.some((c) => c.url.endsWith('/phone-551199999/settings') && c.body?.calling?.status === 'ENABLED')).toBe(true);

    // Verifica que o webhook da conexão aceita eventos Coexistence assinados
    const coexPayload = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba-777',
          changes: [
            { field: 'smb_message_echoes', value: { messaging_product: 'whatsapp', message_echoes: [{ id: 'm1' }] } },
            { field: 'history', value: { metadata: { progress: 100 } } },
          ],
        },
      ],
    });
    const whRes = await app.inject({
      method: 'POST',
      url: `/api/webhooks/whatsapp-calling/${body.connection.id}`,
      headers: {
        'content-type': 'application/json',
        'x-hub-signature-256': signMeta(coexPayload, 'meta-secret-1'),
      },
      payload: coexPayload,
    });
    expect(whRes.statusCode).toBe(200);
    expect(whRes.json()).toMatchObject({
      accepted: true,
      coexistenceEvents: 2,
      fields: ['smb_message_echoes', 'history'],
    });
  });

  it('salva conexão com aviso se Calling falhar no onboarding e permite reabilitar via /meta/connections/:id/calling', async () => {
    process.env.META_APP_ID = 'app-meta-2';
    process.env.META_APP_SECRET = 'meta-secret-2';
    process.env.META_EMBEDDED_SIGNUP_CONFIG_ID = 'cfg-meta-2';

    let allowCalling = false;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/oauth/access_token')) {
        return jsonResponse({ access_token: 'EAA_TOKEN_2' });
      }
      if (url.includes('/phone-222?fields=')) {
        return jsonResponse({ id: 'phone-222', display_phone_number: '+55 11 98888-1111', is_on_biz_app: true });
      }
      if (url.endsWith('/waba-222/subscribed_apps')) {
        return jsonResponse({ success: true });
      }
      if (url.endsWith('/phone-222/smb_app_data')) {
        return jsonResponse({ messaging_product: 'whatsapp' });
      }
      if (url.endsWith('/phone-222/settings')) {
        if (!allowCalling) {
          return jsonResponse({ error: { message: 'Calling requires messaging tier 2000' } }, 400);
        }
        const parsed = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
        return jsonResponse({ success: true, calling: parsed.calling });
      }
      return jsonResponse({}, 404);
    }) as typeof fetch;

    const ex = await a.post('/meta/embedded-signup/exchange', {
      code: 'code-2',
      wabaId: 'waba-222',
      phoneNumberId: 'phone-222',
      eventType: 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING',
      enableCoexistence: true,
      enableCalling: true,
    });
    expect(ex.status).toBe(200);
    const exBody = ex.body;
    expect(exBody.connection.metaOnboarding.callingStatus).toBe('ERROR');
    expect(exBody.warnings.some((w: string) => w.includes('Calling requires messaging tier 2000'))).toBe(true);

    // Retry enabling Calling
    allowCalling = true;
    const retry = await a.post(`/meta/connections/${exBody.connection.id}/calling`, {
      status: 'ENABLED',
    });
    expect(retry.status).toBe(200);
    expect(retry.body.callingStatus).toBe('ENABLED');
    expect(retry.body.connection.metaOnboarding.callingEnabled).toBe(true);

    // Trigger Coexistence sync manually
    const syncRes = await a.post(`/meta/connections/${exBody.connection.id}/coexistence-sync`, {
      syncTypes: ['smb_app_state_sync', 'history'],
    });
    expect(syncRes.status).toBe(200);
    expect(syncRes.body.ok).toBe(true);

    // Rejeita UUID inválido com 404 (sem erro 500 22P02)
    const badId = await a.post('/meta/connections/not-a-uuid/calling', { status: 'ENABLED' });
    expect(badId.status).toBe(404);
  });
});
