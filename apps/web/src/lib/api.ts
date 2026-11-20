import type { ApiProblem } from '@voll/shared';
import type { FieldValues, Path, UseFormSetError, UseFormSetFocus } from 'react-hook-form';

export const API_BASE = '/api';

let clientMockActive = import.meta.env.VITE_DEMO_MOCK === 'true';
if (typeof localStorage !== 'undefined' && !clientMockActive) {
  for (const k of ['vc_openai_api_key', 'vc_openai_model', 'vc_openai_org_id', 'vc_channel_endpoints']) {
    localStorage.removeItem(k);
  }
}
export function isClientMockActive() {
  return clientMockActive;
}

export class ApiError extends Error {
  status: number;
  problem: ApiProblem;
  constructor(problem: ApiProblem) {
    super(problem.detail || problem.title);
    this.status = problem.status;
    this.problem = problem;
  }
  get fieldErrors(): Record<string, string> {
    return this.problem.fieldErrors ?? {};
  }
}

type Opts = { method?: string; body?: unknown; headers?: Record<string, string>; signal?: AbortSignal };

let onUnauthorized: (() => void) | null = null;
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn;
}

const DEMO_ROLE_KEY = 'vc_demo_role';
const ACTIVE_WORKSPACE_KEY = 'vc_workspace_id';

/** Modo mockup: perfil simulado enviado em X-Demo-Role (a API ignora quando o login está ativo). */
export function getDemoRole(): string | null {
  try {
    return localStorage.getItem(DEMO_ROLE_KEY);
  } catch {
    return null;
  }
}
export function setDemoRole(role: string) {
  try {
    localStorage.setItem(DEMO_ROLE_KEY, role);
  } catch {
    /* sem storage: fica no padrão (Administrador) */
  }
}

export function getActiveWorkspaceId(): string | null {
  try {
    return localStorage.getItem(ACTIVE_WORKSPACE_KEY);
  } catch {
    return null;
  }
}

export function setActiveWorkspaceId(workspaceId: string | null) {
  try {
    if (workspaceId) localStorage.setItem(ACTIVE_WORKSPACE_KEY, workspaceId);
    else localStorage.removeItem(ACTIVE_WORKSPACE_KEY);
  } catch {
    /* noop */
  }
}

export async function api<T = unknown>(path: string, opts: Opts = {}): Promise<T> {
  const method = (opts.method ?? (opts.body !== undefined ? 'POST' : 'GET')).toUpperCase();
  const headers: Record<string, string> = { Accept: 'application/json', ...opts.headers };
  const demoRole = getDemoRole();
  if (demoRole) headers['X-Demo-Role'] = demoRole;
  const activeWs = getActiveWorkspaceId();
  if (activeWs && !headers['X-Workspace-Id']) headers['X-Workspace-Id'] = activeWs;
  if ((method === 'POST' || method === 'PUT' || method === 'PATCH') && !headers['Idempotency-Key']) {
    headers['Idempotency-Key'] = newIdempotencyKey();
  }
  if (clientMockActive) {
    const { handleMockApi } = await import('./mock-backend');
    return handleMockApi<T>(path, { method: opts.method, body: opts.body, headers });
  }
  let body: BodyInit | undefined;
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  let res: Response;
  try {
    res = await fetch(API_BASE + path, {
      method: opts.method ?? (opts.body !== undefined ? 'POST' : 'GET'),
      headers,
      body,
      credentials: 'include',
      signal: opts.signal,
    });
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw e;
    if (clientMockActive) {
      const { handleMockApi } = await import('./mock-backend');
      return handleMockApi<T>(path, { method: opts.method, body: opts.body, headers });
    }
    throw new ApiError({
      type: 'about:blank',
      title: 'Falha de conexão',
      status: 0,
      detail: 'Falha de conexão com o servidor da API.',
    });
  }
  if (res.status === 204) return undefined as T;
  const ct = res.headers.get('content-type') ?? '';
  const isProblemJson = ct.includes('problem+json');
  if (clientMockActive && (ct.includes('text/html') || res.status >= 500 || (res.status === 401 && path === '/auth/me'))) {
    const { handleMockApi } = await import('./mock-backend');
    return handleMockApi<T>(path, { method: opts.method, body: opts.body, headers });
  }
  const data = ct.includes('json') ? await res.json().catch(() => null) : await res.text();
  if (!res.ok) {
    const problem: ApiProblem =
      data && typeof data === 'object' && 'title' in data
        ? (data as ApiProblem)
        : { type: 'about:blank', title: defaultTitle(res.status), status: res.status, detail: typeof data === 'string' ? data.slice(0, 300) : undefined };
    if (res.status === 401 && !path.startsWith('/auth/')) onUnauthorized?.();
    throw new ApiError(problem);
  }
  return data as T;
}

function defaultTitle(status: number) {
  if (status === 401) return 'Sessão expirada';
  if (status === 403) return 'Seu perfil não tem permissão para esta ação';
  if (status === 404) return 'Não encontrado';
  if (status === 409) return 'Conflito: os dados mudaram desde a última leitura';
  if (status === 422) return 'Verifique os campos destacados';
  return 'Erro inesperado';
}

export const get = <T,>(path: string, signal?: AbortSignal) => api<T>(path, { signal });
export const post = <T,>(path: string, body?: unknown, headers?: Record<string, string>) =>
  api<T>(path, { method: 'POST', body: body ?? {}, headers });
export const put = <T,>(path: string, body: unknown) => api<T>(path, { method: 'PUT', body });
export const patch = <T,>(path: string, body: unknown) => api<T>(path, { method: 'PATCH', body });
export const del = <T,>(path: string) => api<T>(path, { method: 'DELETE' });

export function qs(params: Record<string, string | number | boolean | null | undefined>) {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') s.set(k, String(v));
  const str = s.toString();
  return str ? `?${str}` : '';
}

/**
 * Aplica erros por campo do servidor no formulário (§26.2): mensagem junto ao campo e foco no primeiro inválido.
 * Retorna true se algum erro foi mapeado para um campo conhecido.
 */
export function applyFieldErrors<T extends FieldValues>(
  err: unknown,
  setError: UseFormSetError<T>,
  opts: { setFocus?: UseFormSetFocus<T>; prefix?: string; known?: string[] } = {},
): boolean {
  if (!(err instanceof ApiError)) return false;
  const entries = Object.entries(err.fieldErrors);
  let first: string | null = null;
  for (const [k, msg] of entries) {
    const key = opts.prefix && k.startsWith(opts.prefix) ? k.slice(opts.prefix.length) : k;
    if (opts.known && !opts.known.some((p) => key === p || key.startsWith(p + '.'))) continue;
    setError(key as Path<T>, { type: 'server', message: msg });
    first ??= key;
  }
  if (first && opts.setFocus) {
    try {
      opts.setFocus(first as Path<T>);
    } catch {
      /* campo sem ref */
    }
  }
  return first !== null;
}

export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    const fe = Object.values(err.fieldErrors);
    return err.problem.detail || (fe.length ? `${err.problem.title}: ${fe[0]}` : err.problem.title);
  }
  if (err instanceof Error) return err.message;
  return 'Erro inesperado';
}

export function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

// --- PME Onboarding, Vitrine WebRTC, Billing Pré-Pago Stripe e Agência ---
export const pmeApi = {
  getTemplates: () => api<{
    templates: Array<{
      id: 'CONFIRM_APPOINTMENT' | 'QUALIFY_LEAD' | 'FRIENDLY_COLLECTION' | 'REACTIVATE_BASE';
      name: string;
      nicheLabel: string;
      tooltipDescription: string;
      defaultVoiceId: string;
      defaultSpeedProfile: 'CALM' | 'BALANCED' | 'FAST';
      requiredFields: string[];
      sampleCsvHeaders: string[];
    }>;
    defaultTrunkReady: boolean;
    maxConcurrentCalls: number;
    defaultBusinessHours: { timezone: string; windows: { days: number[]; start: string; end: string }[] };
  }>('/v1/pme/templates'),

  quickStartCampaign: (body: {
    templateId: 'CONFIRM_APPOINTMENT' | 'QUALIFY_LEAD' | 'FRIENDLY_COLLECTION' | 'REACTIVATE_BASE';
    campaignName?: string;
    companyName: string;
    offerDetails: string;
    operatingHoursLabel: string;
    speedProfile: 'CALM' | 'BALANCED' | 'FAST';
    allowSpeedToLead24h?: boolean;
    outboundWebhookUrl?: string;
    contacts: Array<{ name: string; phone: string; variables?: Record<string, string | number | boolean | null> }>;
  }) =>
    api<{
      campaignId: string;
      voiceAgentId: string;
      contactListId: string;
      validContactsCount: number;
      sanitizedCount: number;
      invalidContacts: Array<{ index: number; name: string; phone: string; reason: string }>;
      trunkMode: 'GLOBAL_DEFAULT';
      inboundSpeedToLeadUrl: string;
      inboundWebhookSecret: string;
    }>('/v1/pme/campaigns/quick-start', {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'Idempotency-Key': newIdempotencyKey() },
    }),

  getBillingSummary: () =>
    api<{
      workspaceId: string;
      accountType: 'PME' | 'AGENCY' | 'ENTERPRISE';
      parentWorkspaceId: string | null;
      planTier: 'STARTER' | 'GROWTH' | 'AGENCY' | 'CUSTOM';
      planName: string;
      billingMode: 'PREPAID' | 'POSTPAID';
      subscriptionStatus: string;
      monthlyIncludedMinutes: number;
      prepaidExtraMinutes: number;
      allocatedMinutesCap: number | null;
      usedMinutes: number;
      remainingMinutes: number;
      usagePercent: number;
      maxConcurrentCalls: number;
      byokEnabled: boolean;
      pausedByQuota: boolean;
      alert80Reached: boolean;
      alert100Reached: boolean;
      stripeConfigured: boolean;
      invoices: Array<{
        id: string;
        status: string | null;
        amountPaidBrl: number;
        hostedInvoiceUrl: string | null;
        createdAt: string;
      }>;
      recharges: Array<{
        id: string;
        amountBrl: number;
        minutesGranted: number;
        status: string;
        createdAt: string;
        creditedAt: string | null;
      }>;
    }>('/v1/billing/pme/summary'),

  checkoutSubscription: (planTier: 'STARTER' | 'GROWTH' | 'AGENCY') =>
    api<{ sessionId: string; checkoutUrl: string }>('/v1/billing/stripe/checkout-subscription', {
      method: 'POST',
      body: JSON.stringify({ planTier }),
      headers: { 'Idempotency-Key': newIdempotencyKey() },
    }),

  checkoutRecharge: (minutesPack: number, amountBrl: number) =>
    api<{ rechargeId: string; sessionId: string; checkoutUrl: string }>('/v1/billing/stripe/checkout-recharge', {
      method: 'POST',
      body: JSON.stringify({ minutesPack, amountBrl }),
      headers: { 'Idempotency-Key': newIdempotencyKey() },
    }),

  listAgencyWorkspaces: () =>
    api<{
      agencyPool: {
        monthlyIncludedMinutes: number;
        prepaidExtraMinutes: number;
        usedMinutes: number;
        remainingMinutes: number;
      };
      items: Array<{
        workspaceId: string;
        name: string;
        active: boolean;
        allocatedMinutesCap: number;
        usedMinutes: number;
        remainingMinutes: number;
        maxConcurrentCalls: number;
        byokEnabled: boolean;
        pausedByQuota: boolean;
      }>;
    }>('/v1/agency/workspaces'),

  createAgencyWorkspace: (body: {
    name: string;
    allocatedMinutesCap: number;
    maxConcurrentCalls: number;
    byokEnabled: boolean;
    clientAdminEmail?: string;
  }) =>
    api<{ workspaceId: string; parentWorkspaceId: string; name: string }>('/v1/agency/workspaces', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
};
