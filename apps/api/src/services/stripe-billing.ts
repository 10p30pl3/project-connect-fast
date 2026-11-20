/**
 * Serviço Stripe BRL (Planos PME Pré-Pagos + Recargas) portado da infraestrutura validada
 * em `../monitor/backend/services/stripeService.js` para Fastify 5 + PostgreSQL 16.
 */
import Stripe from 'stripe';
import type { PmePlanTier } from '@voll/shared';

const ZERO_DECIMAL_CURRENCIES = new Set([
  'pyg', 'bif', 'clp', 'gnf', 'jpy', 'kmf', 'krw', 'mga', 'rwf', 'ugx', 'vnd', 'xaf', 'xof', 'xpf',
]);

let cachedStripe: Stripe | null | undefined;

export function getStripeClient(): Stripe | null {
  if (cachedStripe !== undefined) return cachedStripe;
  const key = process.env.STRIPE_SECRET_KEY?.trim();
  cachedStripe = key ? new Stripe(key) : null;
  return cachedStripe;
}

export function isStripeConfigured(): boolean {
  return Boolean(process.env.STRIPE_SECRET_KEY?.trim());
}

export function toStripeCents(amount: number, currency = 'BRL'): number {
  const norm = String(currency || 'brl').toLowerCase();
  return ZERO_DECIMAL_CURRENCIES.has(norm) ? Math.round(amount) : Math.round(amount * 100);
}

export function getMinRechargeAmount(currency = 'BRL'): number {
  const normCurr = String(currency || 'BRL').toUpperCase();
  if (normCurr === 'USD' || normCurr === 'EUR' || normCurr === 'GBP') return 10;
  return 39.9;
}

export const PME_PLAN_CATALOG: Record<
  Exclude<PmePlanTier, 'CUSTOM'>,
  {
    planName: string;
    monthlyPriceBrl: number;
    monthlyIncludedMinutes: number;
    maxConcurrentCalls: number;
    envPriceKey: string;
  }
> = {
  STARTER: {
    planName: 'Voll PME Starter',
    monthlyPriceBrl: 490.0,
    monthlyIncludedMinutes: 400,
    maxConcurrentCalls: 2,
    envPriceKey: 'STRIPE_PRICE_STARTER_BRL_ID',
  },
  GROWTH: {
    planName: 'Voll PME Growth',
    monthlyPriceBrl: 1190.0,
    monthlyIncludedMinutes: 1500,
    maxConcurrentCalls: 5,
    envPriceKey: 'STRIPE_PRICE_GROWTH_BRL_ID',
  },
  AGENCY: {
    planName: 'Voll Agência / Parceiro',
    monthlyPriceBrl: 2490.0,
    monthlyIncludedMinutes: 4000,
    maxConcurrentCalls: 10,
    envPriceKey: 'STRIPE_PRICE_AGENCY_BRL_ID',
  },
};

export function resolveStripePriceId(planTier: Exclude<PmePlanTier, 'CUSTOM'>): string | null {
  const entry = PME_PLAN_CATALOG[planTier];
  const fromEnv = process.env[entry.envPriceKey]?.trim();
  return fromEnv || null;
}

export const stripeBillingService = {
  async createOrUpdateCustomer(params: {
    workspaceId: string;
    name: string;
    email?: string | null;
    existingCustomerId?: string | null;
    idempotencyKey?: string;
  }): Promise<string> {
    const stripe = getStripeClient();
    if (!stripe) throw new Error('STRIPE_NOT_CONFIGURED');

    if (params.existingCustomerId) {
      await stripe.customers.update(params.existingCustomerId, {
        name: params.name,
        email: params.email ?? undefined,
        metadata: { workspaceId: params.workspaceId },
      });
      return params.existingCustomerId;
    }

    const customer = await stripe.customers.create(
      {
        name: params.name,
        email: params.email ?? undefined,
        metadata: { workspaceId: params.workspaceId },
      },
      params.idempotencyKey ? { idempotencyKey: `cust:${params.idempotencyKey}` } : undefined,
    );
    return customer.id;
  },

  async createSubscriptionSession(params: {
    customerId: string;
    workspaceId: string;
    planTier: Exclude<PmePlanTier, 'CUSTOM'>;
    successUrl: string;
    cancelUrl: string;
    idempotencyKey?: string;
  }): Promise<{ sessionId: string; checkoutUrl: string }> {
    const stripe = getStripeClient();
    if (!stripe) throw new Error('STRIPE_NOT_CONFIGURED');

    const plan = PME_PLAN_CATALOG[params.planTier];
    const priceId = resolveStripePriceId(params.planTier);

    const lineItem: Stripe.Checkout.SessionCreateParams.LineItem = priceId
      ? { price: priceId, quantity: 1 }
      : {
          price_data: {
            currency: 'brl',
            unit_amount: toStripeCents(plan.monthlyPriceBrl, 'BRL'),
            recurring: { interval: 'month' },
            product_data: {
              name: plan.planName,
              description: `${plan.monthlyIncludedMinutes} min/mês inclusos · até ${plan.maxConcurrentCalls} ligações simultâneas`,
            },
          },
          quantity: 1,
        };

    const session = await stripe.checkout.sessions.create(
      {
        mode: 'subscription',
        customer: params.customerId,
        line_items: [lineItem],
        success_url: params.successUrl,
        cancel_url: params.cancelUrl,
        metadata: {
          kind: 'PME_SUBSCRIPTION',
          workspaceId: params.workspaceId,
          planTier: params.planTier,
        },
        subscription_data: {
          metadata: {
            workspaceId: params.workspaceId,
            planTier: params.planTier,
          },
        },
      },
      params.idempotencyKey ? { idempotencyKey: `sub:${params.idempotencyKey}` } : undefined,
    );

    return {
      sessionId: session.id,
      checkoutUrl: session.url ?? '',
    };
  },

  async createRechargeSession(params: {
    customerId: string;
    workspaceId: string;
    rechargeId: string;
    minutesPack: number;
    amountBrl: number;
    successUrl: string;
    cancelUrl: string;
    idempotencyKey?: string;
  }): Promise<{ sessionId: string; checkoutUrl: string }> {
    const stripe = getStripeClient();
    if (!stripe) throw new Error('STRIPE_NOT_CONFIGURED');

    const minAmount = getMinRechargeAmount('BRL');
    if (params.amountBrl < minAmount) {
      throw new Error(`Valor mínimo de recarga BRL é R$ ${minAmount.toFixed(2)}`);
    }

    const session = await stripe.checkout.sessions.create(
      {
        mode: 'payment',
        customer: params.customerId,
        line_items: [
          {
            price_data: {
              currency: 'brl',
              unit_amount: toStripeCents(params.amountBrl, 'BRL'),
              product_data: {
                name: `Recarga Pré-Paga Voll · ${params.minutesPack} minutos`,
                description: 'Pacote adicional pré-pago de minutos de voz IA em Reais',
              },
            },
            quantity: 1,
          },
        ],
        success_url: params.successUrl,
        cancel_url: params.cancelUrl,
        metadata: {
          kind: 'PME_PREPAID_RECHARGE',
          workspaceId: params.workspaceId,
          rechargeId: params.rechargeId,
          minutesPack: String(params.minutesPack),
        },
      },
      params.idempotencyKey ? { idempotencyKey: `rech:${params.idempotencyKey}` } : undefined,
    );

    return {
      sessionId: session.id,
      checkoutUrl: session.url ?? '',
    };
  },

  async listCustomerInvoices(customerId: string): Promise<
    Array<{
      id: string;
      status: string | null;
      amountPaidBrl: number;
      hostedInvoiceUrl: string | null;
      createdAt: string;
    }>
  > {
    const stripe = getStripeClient();
    if (!stripe || !customerId) return [];
    const list = await stripe.invoices.list({ customer: customerId, limit: 12 });
    return list.data.map((inv) => ({
      id: inv.id,
      status: inv.status,
      amountPaidBrl: (inv.amount_paid ?? 0) / 100,
      hostedInvoiceUrl: inv.hosted_invoice_url ?? null,
      createdAt: new Date(inv.created * 1000).toISOString(),
    }));
  },

  verifyWebhookSignature(rawBody: string, signatureHeader: string): Stripe.Event {
    const stripe = getStripeClient();
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET?.trim();
    if (!stripe || !webhookSecret) {
      throw new Error('STRIPE_WEBHOOK_NOT_CONFIGURED');
    }
    return stripe.webhooks.constructEvent(rawBody, signatureHeader, webhookSecret);
  },
};
