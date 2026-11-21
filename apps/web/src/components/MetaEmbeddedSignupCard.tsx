import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Copy, Link2, PhoneCall, RefreshCw, ShieldCheck, Smartphone } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { errorMessage, get, post } from '../lib/api';
import type { Connection, MetaEmbeddedSignupConfig } from '../lib/types';
import { Alert, Badge, Button, Checkbox, Field, Input, Modal, Select, useToast } from './ui';

type FacebookLoginResponse = {
  status?: string;
  authResponse?: {
    code?: string;
    accessToken?: string;
  } | null;
};

type FacebookSDK = {
  init: (opts: { appId: string; autoLogAppEvents?: boolean; xfbml?: boolean; version: string }) => void;
  login: (
    callback: (response: FacebookLoginResponse) => void,
    options: {
      config_id: string;
      response_type: 'code';
      override_default_response_type: boolean;
      extras: {
        setup: Record<string, unknown>;
        featureType?: 'whatsapp_business_app_onboarding';
        sessionInfoVersion?: string;
      };
    },
  ) => void;
};

declare global {
  interface Window {
    FB?: FacebookSDK;
    fbAsyncInit?: () => void;
  }
}

type SessionInfo = {
  wabaId?: string;
  phoneNumberId?: string;
  businessId?: string;
  eventType?: 'FINISH' | 'FINISH_ONLY_WABA' | 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING';
};

export type MetaExchangeResponse = {
  connection: Connection;
  webhookUrl: string;
  warnings: string[];
  steps: {
    tokenExchanged: boolean;
    webhookSubscribed: boolean;
    coexistenceEnabled: boolean;
    smbContactsSyncStatus: string;
    smbHistorySyncStatus: string;
    callingStatus: string;
  };
};

let fbSdkPromise: Promise<FacebookSDK> | null = null;
let fbInitializedKey: string | null = null;

function loadFacebookSdk(appId: string, graphVersion: string): Promise<FacebookSDK> {
  if (typeof window === 'undefined') {
    return Promise.reject(new Error('Facebook SDK indisponível fora do navegador.'));
  }
  const initKey = `${appId}:${graphVersion}`;
  if (window.FB && fbInitializedKey === initKey) {
    return Promise.resolve(window.FB);
  }
  if (window.FB) {
    window.FB.init({ appId, autoLogAppEvents: true, xfbml: true, version: graphVersion });
    fbInitializedKey = initKey;
    return Promise.resolve(window.FB);
  }
  if (fbSdkPromise) return fbSdkPromise;

  fbSdkPromise = new Promise<FacebookSDK>((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      fbSdkPromise = null;
      reject(new Error('Tempo esgotado ao carregar o SDK do Facebook (verifique bloqueadores de pop-up/script).'));
    }, 15_000);

    window.fbAsyncInit = () => {
      window.clearTimeout(timeout);
      if (!window.FB) {
        fbSdkPromise = null;
        reject(new Error('SDK do Facebook carregado sem objeto window.FB.'));
        return;
      }
      window.FB.init({
        appId,
        autoLogAppEvents: true,
        xfbml: true,
        version: graphVersion,
      });
      fbInitializedKey = initKey;
      resolve(window.FB);
    };

    const existing = document.getElementById('facebook-jssdk');
    if (existing) existing.remove();

    const script = document.createElement('script');
    script.id = 'facebook-jssdk';
    script.src = 'https://connect.facebook.net/en_US/sdk.js';
    script.async = true;
    script.defer = true;
    script.crossOrigin = 'anonymous';
    script.onerror = () => {
      window.clearTimeout(timeout);
      fbSdkPromise = null;
      reject(new Error('Não foi possível carregar https://connect.facebook.net/en_US/sdk.js.'));
    };
    document.body.appendChild(script);
  });

  return fbSdkPromise;
}

type CardProps = {
  connection?: Connection | null;
  channelType: 'WEBRTC' | 'WHATSAPP';
  channelName?: string;
  tenantId?: string | null;
  onConnected?: (res: MetaExchangeResponse) => void;
};

export function MetaEmbeddedSignupCard({
  connection,
  channelType,
  channelName,
  tenantId,
  onConnected,
}: CardProps) {
  const qc = useQueryClient();
  const toast = useToast();

  const cfgQ = useQuery({
    queryKey: ['meta', 'embedded-signup', 'config'],
    queryFn: () => get<MetaEmbeddedSignupConfig>('/meta/embedded-signup/config'),
    staleTime: 60_000,
  });

  const [enableCoexistence, setEnableCoexistence] = useState(true);
  const [enableCalling, setEnableCalling] = useState(true);
  const [syncCoexistenceData, setSyncCoexistenceData] = useState(true);
  const [launching, setLaunching] = useState(false);
  const [lastResult, setLastResult] = useState<MetaExchangeResponse | null>(null);
  const [liveConnection, setLiveConnection] = useState<Connection | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);

  const effectiveConnection = liveConnection ?? connection ?? null;

  const sessionInfoRef = useRef<SessionInfo>({});
  const sessionResolverRef = useRef<((info: SessionInfo) => void) | null>(null);

  useEffect(() => {
    function handleMetaMessage(event: MessageEvent) {
      if (event.origin !== 'https://www.facebook.com' && event.origin !== 'https://web.facebook.com') {
        return;
      }
      let payload: any = event.data;
      if (typeof payload === 'string') {
        try {
          payload = JSON.parse(payload);
        } catch {
          return;
        }
      }
      if (!payload || payload.type !== 'WA_EMBEDDED_SIGNUP') return;

      const evName = String(payload.event ?? '');
      const data = payload.data ?? {};
      if (
        evName === 'FINISH' ||
        evName === 'FINISH_ONLY_WABA' ||
        evName === 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING'
      ) {
        const nextInfo: SessionInfo = {
          wabaId: data.waba_id ? String(data.waba_id) : undefined,
          phoneNumberId: data.phone_number_id ? String(data.phone_number_id) : undefined,
          businessId: data.business_id ? String(data.business_id) : undefined,
          eventType: evName,
        };
        sessionInfoRef.current = nextInfo;
        if (sessionResolverRef.current) {
          sessionResolverRef.current(nextInfo);
          sessionResolverRef.current = null;
        }
      } else if (evName === 'CANCEL') {
        setLocalError('Fluxo Meta Embedded Signup cancelado pelo usuário.');
      }
    }

    window.addEventListener('message', handleMetaMessage);
    return () => window.removeEventListener('message', handleMetaMessage);
  }, []);

  const exchangeM = useMutation({
    mutationFn: (payload: Record<string, unknown>) =>
      post<MetaExchangeResponse>('/meta/embedded-signup/exchange', payload),
    onSuccess: (res) => {
      setLastResult(res);
      setLiveConnection(res.connection);
      setLocalError(null);
      qc.invalidateQueries({ queryKey: ['connections'] });
      toast(
        res.warnings.length > 0 ? 'info' : 'success',
        res.warnings.length > 0
          ? 'Conta Meta conectada com avisos. Revise o checklist abaixo.'
          : 'Conta Meta conectada com Calling e Coexistence configurados!',
      );
      onConnected?.(res);
    },
    onError: (e) => {
      const msg = errorMessage(e);
      setLocalError(msg);
      toast('error', msg);
    },
  });

  const callingM = useMutation({
    mutationFn: (status: 'ENABLED' | 'DISABLED') =>
      post<{ ok: boolean; callingStatus: string; connection: Connection }>(
        `/meta/connections/${effectiveConnection?.id}/calling`,
        { status, callIconVisibility: 'DEFAULT', callbackPermissionStatus: 'ENABLED' },
      ),
    onSuccess: (res) => {
      setLiveConnection(res.connection);
      setLastResult((prev) => (prev ? { ...prev, connection: res.connection } : prev));
      qc.invalidateQueries({ queryKey: ['connections'] });
      toast('success', res.callingStatus === 'ENABLED' ? 'WhatsApp Calling habilitado!' : 'WhatsApp Calling desabilitado.');
    },
    onError: (e) => toast('error', errorMessage(e)),
  });

  const syncM = useMutation({
    mutationFn: () =>
      post<{ ok: boolean; connection: Connection }>(
        `/meta/connections/${effectiveConnection?.id}/coexistence-sync`,
        { syncTypes: ['smb_app_state_sync', 'history'] },
      ),
    onSuccess: (res) => {
      setLiveConnection(res.connection);
      setLastResult((prev) => (prev ? { ...prev, connection: res.connection } : prev));
      qc.invalidateQueries({ queryKey: ['connections'] });
      toast(
        res.ok ? 'success' : 'info',
        res.ok
          ? 'Sincronização Coexistence (contatos e histórico) solicitada à Meta.'
          : 'Sincronização concluída com avisos.',
      );
    },
    onError: (e) => toast('error', errorMessage(e)),
  });

  async function handleLaunchEmbeddedSignup() {
    const cfg = cfgQ.data;
    if (!cfg?.configured || !cfg.appId || !cfg.configId) {
      setLocalError(
        `Configure as variáveis de ambiente ${cfg?.missingEnv?.join(', ') || 'META_APP_ID, META_APP_SECRET, META_EMBEDDED_SIGNUP_CONFIG_ID'} no servidor.`,
      );
      return;
    }

    setLocalError(null);
    setLaunching(true);
    sessionInfoRef.current = {};

    try {
      const fb = await loadFacebookSdk(cfg.appId, cfg.graphVersion);

      const authCode = await new Promise<string>((resolve, reject) => {
        fb.login(
          (response) => {
            const code = response?.authResponse?.code;
            if (code) {
              resolve(code);
            } else {
              reject(new Error('Autorização Meta não concluída ou cancelada na janela pop-up.'));
            }
          },
          {
            config_id: cfg.configId!,
            response_type: 'code',
            override_default_response_type: true,
            extras: {
              setup: {},
              ...(enableCoexistence ? { featureType: 'whatsapp_business_app_onboarding' } : {}),
              sessionInfoVersion: '3',
            },
          },
        );
      });

      // Aguarda brevemente o postMessage WA_EMBEDDED_SIGNUP caso chegue logo após o callback de FB.login
      let session = sessionInfoRef.current;
      if (!session.wabaId && !session.phoneNumberId) {
        session = await new Promise<SessionInfo>((resolve) => {
          const timer = window.setTimeout(() => {
            sessionResolverRef.current = null;
            resolve(sessionInfoRef.current);
          }, 1500);
          sessionResolverRef.current = (info) => {
            window.clearTimeout(timer);
            resolve(info);
          };
        });
      }

      exchangeM.mutate({
        code: authCode,
        ...(session.wabaId ? { wabaId: session.wabaId } : {}),
        ...(session.phoneNumberId ? { phoneNumberId: session.phoneNumberId } : {}),
        ...(session.businessId ? { businessId: session.businessId } : {}),
        ...(session.eventType ? { eventType: session.eventType } : {}),
        ...(effectiveConnection?.id ? { connectionId: effectiveConnection.id } : {}),
        channelType,
        ...(channelName?.trim() ? { name: channelName.trim() } : {}),
        ...(tenantId !== undefined ? { tenantId: tenantId || null } : {}),
        enableCoexistence,
        enableCalling,
        syncCoexistenceData,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Falha ao iniciar Embedded Signup da Meta.';
      setLocalError(msg);
      toast('error', msg);
    } finally {
      setLaunching(false);
    }
  }

  const meta = effectiveConnection?.metaOnboarding ?? null;
  const cfg = cfgQ.data;

  function copyText(value: string, label: string) {
    navigator.clipboard?.writeText(value).then(
      () => toast('success', `${label} copiado.`),
      () => toast('error', 'Não foi possível copiar.'),
    );
  }

  return (
    <div className="space-y-3 rounded-xl border border-emerald-200 bg-emerald-50/40 p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <div className="flex size-7 items-center justify-center rounded-lg bg-emerald-600 text-white">
            <Link2 className="size-4" />
          </div>
          <div>
            <div className="text-xs font-bold text-slate-800">Meta Embedded Signup · Calling &amp; Coexistence</div>
            <div className="text-[11px] text-slate-600">
              Conecta WABA, troca token OAuth, assina webhooks e habilita Calling + WhatsApp Business App em 1 clique.
            </div>
          </div>
        </div>
        {cfg && (
          <Badge tone={cfg.configured ? 'green' : 'amber'}>
            {cfg.configured ? `Graph ${cfg.graphVersion}` : 'Configuração .env pendente'}
          </Badge>
        )}
      </div>

      {cfg && !cfg.configured && (
        <Alert tone="warn">
          Defina no servidor da API: <code className="font-mono text-[11px]">{cfg.missingEnv.join(', ')}</code> para
          ativar o pop-up oficial do Meta Embedded Signup.
        </Alert>
      )}

      {localError && <Alert tone="error">{localError}</Alert>}

      <div className="grid gap-2 sm:grid-cols-2">
        <label className="flex items-start gap-2 rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs">
          <Checkbox
            checked={enableCoexistence}
            onChange={(e) => setEnableCoexistence(e.target.checked)}
            label=""
          />
          <div>
            <div className="flex items-center gap-1 font-semibold text-slate-800">
              <Smartphone className="size-3.5 text-emerald-600" />
              <span>Habilitar Coexistence</span>
            </div>
            <p className="text-[11px] text-slate-500">
              Conecta número existente do WhatsApp Business App sem perder o celular (`whatsapp_business_app_onboarding`).
            </p>
          </div>
        </label>

        <label className="flex items-start gap-2 rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs">
          <Checkbox
            checked={enableCalling}
            onChange={(e) => setEnableCalling(e.target.checked)}
            label=""
          />
          <div>
            <div className="flex items-center gap-1 font-semibold text-slate-800">
              <PhoneCall className="size-3.5 text-brand-600" />
              <span>Habilitar WhatsApp Calling</span>
            </div>
            <p className="text-[11px] text-slate-500">
              Ativa chamadas de voz via API (`POST /settings` → `calling.status=ENABLED`).
            </p>
          </div>
        </label>
      </div>

      {enableCoexistence && (
        <div className="px-0.5">
          <Checkbox
            checked={syncCoexistenceData}
            onChange={(e) => setSyncCoexistenceData(e.target.checked)}
            label="Sincronizar contatos (smb_app_state_sync) e histórico (history) automaticamente após conectar"
          />
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="primary"
          size="sm"
          icon={<ShieldCheck className="size-4" />}
          loading={launching || exchangeM.isPending}
          disabled={!cfg?.configured}
          onClick={handleLaunchEmbeddedSignup}
        >
          {meta ? 'Reconectar com Meta (Embedded Signup)' : 'Conectar com Meta (Embedded Signup)'}
        </Button>

        {effectiveConnection?.id && effectiveConnection.hasWhatsappAccessToken && (
          <>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              icon={<PhoneCall className="size-3.5" />}
              loading={callingM.isPending}
              onClick={() => callingM.mutate(meta?.callingEnabled ? 'DISABLED' : 'ENABLED')}
            >
              {meta?.callingEnabled ? 'Desabilitar Calling' : 'Habilitar Calling'}
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              icon={<RefreshCw className="size-3.5" />}
              loading={syncM.isPending}
              onClick={() => syncM.mutate()}
            >
              Sincronizar Coexistence
            </Button>
          </>
        )}
      </div>

      {meta && (
        <div className="space-y-2 rounded-lg border border-slate-200 bg-white p-2.5 text-xs">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge tone={meta.coexistenceEnabled ? 'green' : 'gray'}>
              Coexistence: {meta.coexistenceEnabled ? (meta.coexistenceStatus === 'ACTIVE' ? 'Ativo' : 'Pendente sync') : 'Off'}
            </Badge>
            <Badge
              tone={
                meta.callingStatus === 'ENABLED'
                  ? 'green'
                  : meta.callingStatus === 'ERROR'
                    ? 'red'
                    : 'amber'
              }
            >
              Calling: {meta.callingStatus}
            </Badge>
            <Badge tone={meta.webhookSubscribed ? 'green' : 'amber'}>
              Webhook: {meta.webhookSubscribed ? 'Assinado' : 'Manual'}
            </Badge>
            {meta.displayPhoneNumber && (
              <span className="font-mono text-[11px] text-slate-600">{meta.displayPhoneNumber}</span>
            )}
            {meta.verifiedName && <span className="text-slate-600">· {meta.verifiedName}</span>}
          </div>

          {meta.callingLastError && (
            <div className="text-[11px] text-red-600">
              <strong>Calling:</strong> {meta.callingLastError}
            </div>
          )}
        </div>
      )}

      {lastResult && (
        <div className="space-y-2 rounded-lg border border-emerald-200 bg-white p-2.5 text-xs">
          <div className="flex items-center gap-1.5 font-semibold text-emerald-700">
            <CheckCircle2 className="size-4" />
            <span>Onboarding Meta concluído</span>
          </div>
          {lastResult.webhookUrl && (
            <div className="flex items-center justify-between gap-2 rounded bg-slate-50 px-2 py-1.5 font-mono text-[11px] text-slate-700">
              <span className="truncate">{lastResult.webhookUrl}</span>
              <button
                type="button"
                className="inline-flex items-center gap-1 font-sans text-xs font-semibold text-brand-700 hover:underline shrink-0"
                onClick={() => copyText(lastResult.webhookUrl, 'Webhook URL')}
              >
                <Copy className="size-3" /> Copiar
              </button>
            </div>
          )}
          {lastResult.warnings.length > 0 && (
            <Alert tone="warn">
              <ul className="list-disc pl-4 space-y-0.5 text-[11px]">
                {lastResult.warnings.map((w, i) => (
                  <li key={i}>{w}</li>
                ))}
              </ul>
            </Alert>
          )}
        </div>
      )}
    </div>
  );
}

export function MetaEmbeddedSignupModal({
  open,
  tenants,
  onClose,
}: {
  open: boolean;
  tenants: { id: string; name: string; voice?: string }[];
  onClose: () => void;
}) {
  const [channelType, setChannelType] = useState<'WEBRTC' | 'WHATSAPP'>('WEBRTC');
  const [name, setName] = useState('');
  const [tenantId, setTenantId] = useState(tenants[0]?.id ?? '');

  return (
    <Modal
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title="Conectar WhatsApp via Meta Embedded Signup"
      description="Habilite WhatsApp Business Calling e Coexistence (WhatsApp Business App + Cloud API) diretamente pela sua conta Meta."
      wide
      footer={
        <Button variant="secondary" onClick={onClose}>
          Fechar
        </Button>
      }
    >
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field
            label="Tipo de canal a criar"
            tooltip="Use WebRTC / WhatsApp Calling para atender chamadas de voz com Agente de Voz IA."
          >
            {(p) => (
              <Select
                id={p.id}
                value={channelType}
                onChange={(e) => setChannelType(e.target.value as 'WEBRTC' | 'WHATSAPP')}
              >
                <option value="WEBRTC">WebRTC · WhatsApp Calling + Web Widget (Recomendado)</option>
                <option value="WHATSAPP">WhatsApp · Meta Cloud API (Mensagens + Coexistence)</option>
              </Select>
            )}
          </Field>

          <Field label="Nome do canal (opcional)" tooltip="Se vazio, será preenchido automaticamente com o nome verificado da Meta.">
            {(p) => (
              <Input
                id={p.id}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Ex.: WhatsApp Calling Comercial"
              />
            )}
          </Field>
        </div>

        {channelType === 'WEBRTC' && (
          <Field label="Agente de Voz padrão para chamadas recebidas">
            {(p) => (
              <Select id={p.id} value={tenantId} onChange={(e) => setTenantId(e.target.value)}>
                <option value="">Sem agente padrão (usa rotas de entrada)</option>
                {tenants.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name} {t.voice ? `(${t.voice})` : ''}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        )}

        <MetaEmbeddedSignupCard
          channelType={channelType}
          channelName={name}
          tenantId={channelType === 'WEBRTC' ? tenantId || null : undefined}
        />
      </div>
    </Modal>
  );
}
