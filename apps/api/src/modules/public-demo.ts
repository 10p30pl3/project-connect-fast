import type { FastifyInstance } from 'fastify';
import { PublicDemoSessionRequestSchema } from '@voll/shared';
import { parse } from '../lib/problem.js';
import {
  issuePublicDemoSession,
  markPublicDemoSessionEnded,
  verifyEphemeralDemoToken,
} from '../services/public-demo.js';

function clientIp(req: { headers: Record<string, unknown>; ip?: string }): string {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return req.ip || '127.0.0.1';
}

export async function publicDemoRoutes(app: FastifyInstance) {
  app.post('/public/webrtc/demo-session', async (req, reply) => {
    const body = parse(PublicDemoSessionRequestSchema, req.body ?? {});
    const result = await issuePublicDemoSession({
      ip: clientIp(req),
      nichePreset: body.nichePreset,
      turnstileToken: body.turnstileToken,
    });

    if (result.kind === 'CAPTCHA_FAILED') {
      return reply.code(403).send({
        error: 'DEMO_CAPTCHA_FAILED',
        message: 'Não foi possível validar a verificação anti-bot. Recarregue a página e tente novamente.',
      });
    }

    if (result.kind === 'IP_LIMIT_REACHED') {
      return reply.code(429).send({
        error: 'DEMO_IP_LIMIT_REACHED',
        message:
          'Você atingiu o limite diário de demonstrações. Crie sua conta grátis para testar com 30 minutos reais.',
        ctaUrl: result.ctaUrl,
      });
    }

    return reply.code(200).send(result.payload);
  });

  app.post<{ Params: { sessionId: string }; Body: { durationSeconds?: number; ephemeralToken?: string } }>(
    '/public/webrtc/demo-session/:sessionId/end',
    async (req, reply) => {
      const token =
        req.body?.ephemeralToken ||
        (typeof req.headers['x-voll-demo-token'] === 'string' ? req.headers['x-voll-demo-token'] : undefined);
      const verified = verifyEphemeralDemoToken(token);
      if (!verified || verified.sid !== req.params.sessionId) {
        return reply.code(401).send({ error: 'INVALID_DEMO_TOKEN' });
      }
      await markPublicDemoSessionEnded(req.params.sessionId, Number(req.body?.durationSeconds ?? 0));
      return reply.code(200).send({ ok: true });
    },
  );
}
