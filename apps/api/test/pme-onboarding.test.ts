import { describe, expect, it } from 'vitest';
import {
  PME_CAMPAIGN_TEMPLATES,
  renderPmePrompt,
  resolveConcurrencyForSpeedProfile,
} from '@voll/shared';
import { sanitizeBrPhoneToE164 } from '../src/lib/phone-br.js';
import { DEFAULT_PME_BR_CALENDAR, resolvePmeDispatchSchedule } from '../src/engine/calendar.js';
import { signEphemeralDemoToken, verifyEphemeralDemoToken } from '../src/services/public-demo.js';
import { PME_PLAN_CATALOG, getMinRechargeAmount, toStripeCents } from '../src/services/stripe-billing.js';

describe('PME Onboarding Readiness (010)', () => {
  describe('US1: Templates PME e sanitização de telefone brasileiro (+55)', () => {
    it('expõe os 4 templates prontos de negócio e renderiza prompts com variáveis', () => {
      const ids = PME_CAMPAIGN_TEMPLATES.map((t) => t.id);
      expect(ids).toEqual([
        'CONFIRM_APPOINTMENT',
        'QUALIFY_LEAD',
        'FRIENDLY_COLLECTION',
        'REACTIVATE_BASE',
      ]);

      const prompt = renderPmePrompt('CONFIRM_APPOINTMENT', {
        companyName: 'Clínica Sorriso',
        offerDetails: 'Avaliação odontológica',
        operatingHoursLabel: 'Seg a Sex 08h-19h',
      });
      expect(prompt).toContain('Clínica Sorriso');
      expect(prompt).toContain('Avaliação odontológica');
      expect(prompt).toContain('Seg a Sex 08h-19h');
    });

    it('mapeia perfis de velocidade de disparo dentro do limite do plano', () => {
      expect(resolveConcurrencyForSpeedProfile('CALM', 5)).toBe(2);
      expect(resolveConcurrencyForSpeedProfile('BALANCED', 5)).toBe(3);
      expect(resolveConcurrencyForSpeedProfile('FAST', 5)).toBe(5);
      expect(resolveConcurrencyForSpeedProfile('CALM', 1)).toBe(1);
    });

    it('sanitiza telefones brasileiros com/sem +55, DDD com zero e rejeita inválidos', () => {
      expect(sanitizeBrPhoneToE164('(11) 99999-8888')).toEqual({
        valid: true,
        e164: '+5511999998888',
        wasSanitized: true,
      });
      expect(sanitizeBrPhoneToE164('011988887777')).toEqual({
        valid: true,
        e164: '+5511988887777',
        wasSanitized: true,
      });
      expect(sanitizeBrPhoneToE164('+552133334444')).toEqual({
        valid: true,
        e164: '+552133334444',
        wasSanitized: false,
      });
      expect(sanitizeBrPhoneToE164('12345').valid).toBe(false);
      expect(sanitizeBrPhoneToE164('00999998888').valid).toBe(false);
    });
  });

  describe('US3: Token efêmero da vitrine pública /webrtc-demo', () => {
    it('assina e valida token efêmero de 2 minutos e rejeita assinatura adulterada ou expirada', () => {
      const nowSec = Math.floor(Date.now() / 1000);
      const token = signEphemeralDemoToken({
        jti: 'jti-1',
        sid: 'sid-1',
        niche: 'CLINIC',
        maxDurationSec: 120,
        exp: nowSec + 150,
      });
      const decoded = verifyEphemeralDemoToken(token);
      expect(decoded?.sid).toBe('sid-1');
      expect(decoded?.maxDurationSec).toBe(120);

      expect(verifyEphemeralDemoToken(`${token}tampered`)).toBeNull();

      const expired = signEphemeralDemoToken({
        jti: 'jti-2',
        sid: 'sid-2',
        niche: 'REAL_ESTATE',
        maxDurationSec: 120,
        exp: nowSec - 10,
      });
      expect(verifyEphemeralDemoToken(expired)).toBeNull();
    });
  });

  describe('US4: Guardrail de Horário Comercial Brasil (Procon/Anatel) e Speed-to-Lead', () => {
    it('permite disparo imediato em horário comercial e enfileira fora do horário (exceto opt-in 24h)', () => {
      // Quarta-feira 10:30 BRT (13:30 UTC)
      const wednesdayMorning = new Date('2026-11-18T13:30:00Z');
      const r1 = resolvePmeDispatchSchedule(DEFAULT_PME_BR_CALENDAR, wednesdayMorning, false);
      expect(r1.dispatchMode).toBe('IMMEDIATE');

      // Domingo 15:00 BRT (18:00 UTC)
      const sundayAfternoon = new Date('2026-11-22T18:00:00Z');
      const r2 = resolvePmeDispatchSchedule(DEFAULT_PME_BR_CALENDAR, sundayAfternoon, false);
      expect(r2.dispatchMode).toBe('QUEUED_NEXT_WINDOW');
      expect(r2.scheduledFor.getTime()).toBeGreaterThan(sundayAfternoon.getTime());

      // Domingo 15:00 BRT com opt-in Speed-to-Lead 24h
      const r3 = resolvePmeDispatchSchedule(DEFAULT_PME_BR_CALENDAR, sundayAfternoon, true);
      expect(r3.dispatchMode).toBe('IMMEDIATE');
    });
  });

  describe('US5: Planos Pré-Pagos em R$ e Stripe BRL (portado monitor)', () => {
    it('converte centavos BRL e moedas zero-decimal corretamente e valida catálogo PME', () => {
      expect(toStripeCents(490.0, 'BRL')).toBe(49000);
      expect(toStripeCents(149.9, 'BRL')).toBe(14990);
      expect(toStripeCents(6000, 'PYG')).toBe(6000);
      expect(getMinRechargeAmount('BRL')).toBe(39.9);
      expect(PME_PLAN_CATALOG.STARTER.monthlyIncludedMinutes).toBe(400);
      expect(PME_PLAN_CATALOG.GROWTH.monthlyIncludedMinutes).toBe(1500);
      expect(PME_PLAN_CATALOG.AGENCY.maxConcurrentCalls).toBe(10);
    });
  });
});
