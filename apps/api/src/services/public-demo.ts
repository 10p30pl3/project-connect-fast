import { createHmac, randomUUID } from 'node:crypto';
import type { PmeNichePreset, PublicDemoSessionResponse } from '@voll/shared';
import { getPool, one } from '../db/pool.js';
import { safeTokenCompare, sha256Hex } from '../lib/crypto.js';

const DEFAULT_IP_DAILY_LIMIT = 3;
const DEFAULT_DAILY_GLOBAL_CAP = 50;
const DEFAULT_MAX_DURATION_SEC = 120;
const EPHEMERAL_TOKEN_TTL_SEC = 150;

const FALLBACK_AUDIO_BY_NICHE: Record<PmeNichePreset, string> = {
  CLINIC: '/assets/demo-clinic-sample.mp3',
  REAL_ESTATE: '/assets/demo-real-estate-sample.mp3',
  COLLECTION: '/assets/demo-collection-sample.mp3',
  REACTIVATION: '/assets/demo-reactivation-sample.mp3',
};

function demoSecret(): string {
  return (
    process.env.PUBLIC_DEMO_TOKEN_SECRET?.trim() ||
    process.env.JWT_SECRET?.trim() ||
    'dev-public-demo-secret-change-me'
  );
}

export function hashVisitorIp(ip: string): string {
  return sha256Hex(`voll-public-demo:${demoSecret()}:${ip.trim()}`);
}

export interface EphemeralDemoTokenPayload {
  jti: string;
  sid: string;
  niche: PmeNichePreset;
  maxDurationSec: number;
  exp: number;
}

export function signEphemeralDemoToken(payload: EphemeralDemoTokenPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = createHmac('sha256', demoSecret()).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifyEphemeralDemoToken(token: string | undefined | null): EphemeralDemoTokenPayload | null {
  if (!token || !token.includes('.')) return null;
  const [encoded, sig] = token.split('.');
  if (!encoded || !sig) return null;
  const expected = createHmac('sha256', demoSecret()).update(encoded).digest('base64url');
  if (!safeTokenCompare(sig, expected)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as EphemeralDemoTokenPayload;
    if (!parsed?.jti || !parsed?.sid || typeof parsed.exp !== 'number') return null;
    if (Date.now() / 1000 > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function verifyTurnstileIfConfigured(turnstileToken: string | undefined, ip: string): Promise<boolean> {
  const secret = process.env.TURNSTILE_SECRET_KEY?.trim();
  if (!secret) return true;
  if (!turnstileToken) return false;

  try {
    const body = new URLSearchParams({
      secret,
      response: turnstileToken,
      remoteip: ip,
    });
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    if (!res.ok) return false;
    const json = (await res.json()) as { success?: boolean };
    return Boolean(json?.success);
  } catch {
    return false;
  }
}

export type IssueDemoSessionResult =
  | { kind: 'OK'; payload: PublicDemoSessionResponse }
  | { kind: 'IP_LIMIT_REACHED'; ctaUrl: string }
  | { kind: 'CAPTCHA_FAILED' };

export async function issuePublicDemoSession(opts: {
  ip: string;
  nichePreset: PmeNichePreset;
  turnstileToken?: string;
}): Promise<IssueDemoSessionResult> {
  const ipDailyLimit = Math.max(1, Number(process.env.PUBLIC_DEMO_IP_DAILY_LIMIT ?? DEFAULT_IP_DAILY_LIMIT));
  const dailyGlobalCap = Math.max(0, Number(process.env.PUBLIC_DEMO_DAILY_GLOBAL_CAP ?? DEFAULT_DAILY_GLOBAL_CAP));
  const maxDurationSec = Math.max(
    30,
    Math.min(180, Number(process.env.PUBLIC_DEMO_MAX_DURATION_SEC ?? DEFAULT_MAX_DURATION_SEC)),
  );
  const ctaUrl = '/login?signup=pme-trial';

  const captchaOk = await verifyTurnstileIfConfigured(opts.turnstileToken, opts.ip);
  if (!captchaOk) {
    return { kind: 'CAPTCHA_FAILED' };
  }

  const db = getPool();
  const ipHash = hashVisitorIp(opts.ip);

  // 1. Verifica teto global diário (fallback para áudio gravado)
  const globalCountRow = await one<{ cnt: number }>(
    db,
    `SELECT count(*)::int AS cnt
       FROM public_demo_sessions
      WHERE created_at >= date_trunc('day', now() AT TIME ZONE 'America/Sao_Paulo') AT TIME ZONE 'America/Sao_Paulo'
        AND status IN ('ISSUED', 'ACTIVE', 'ENDED')`,
  );
  const globalToday = Number(globalCountRow?.cnt ?? 0);
  if (dailyGlobalCap === 0 || globalToday >= dailyGlobalCap) {
    return {
      kind: 'OK',
      payload: {
        mode: 'FALLBACK_AUDIO',
        reason: 'DAILY_DEMO_CAP_REACHED',
        audioUrl: FALLBACK_AUDIO_BY_NICHE[opts.nichePreset] ?? FALLBACK_AUDIO_BY_NICHE.CLINIC,
        ctaUrl,
      },
    };
  }

  // 2. Verifica limite diário por IP (padrão: 3 sessões/dia)
  const ipCountRow = await one<{ cnt: number }>(
    db,
    `SELECT count(*)::int AS cnt
       FROM public_demo_sessions
      WHERE ip_hash = $1
        AND created_at >= date_trunc('day', now() AT TIME ZONE 'America/Sao_Paulo') AT TIME ZONE 'America/Sao_Paulo'
        AND status IN ('ISSUED', 'ACTIVE', 'ENDED')`,
    [ipHash],
  );
  const ipToday = Number(ipCountRow?.cnt ?? 0);
  if (ipToday >= ipDailyLimit) {
    return { kind: 'IP_LIMIT_REACHED', ctaUrl };
  }

  // 3. Emite sessão e token efêmero de uso único
  const tokenJti = randomUUID();
  const inserted = await one<{ id: string }>(
    db,
    `INSERT INTO public_demo_sessions (ip_hash, token_jti, niche_preset, status, max_duration_sec)
     VALUES ($1, $2, $3, 'ISSUED', $4)
     RETURNING id`,
    [ipHash, tokenJti, opts.nichePreset, maxDurationSec],
  );

  const sessionId = inserted!.id;
  const exp = Math.floor(Date.now() / 1000) + EPHEMERAL_TOKEN_TTL_SEC;
  const ephemeralToken = signEphemeralDemoToken({
    jti: tokenJti,
    sid: sessionId,
    niche: opts.nichePreset,
    maxDurationSec,
    exp,
  });

  return {
    kind: 'OK',
    payload: {
      mode: 'LIVE_WEBRTC',
      sessionId,
      ephemeralToken,
      expiresInSec: EPHEMERAL_TOKEN_TTL_SEC,
      maxDurationSec,
      remainingTodayForIp: Math.max(0, ipDailyLimit - (ipToday + 1)),
      ctaUrl,
    },
  };
}

export async function markPublicDemoSessionEnded(sessionId: string, actualDurationSec: number): Promise<void> {
  const db = getPool();
  await db.query(
    `UPDATE public_demo_sessions
        SET status = 'ENDED',
            actual_duration_sec = GREATEST(0, $2::int),
            ended_at = COALESCE(ended_at, now())
      WHERE id = $1`,
    [sessionId, Math.round(actualDurationSec || 0)],
  );
}
