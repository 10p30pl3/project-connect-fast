import { z } from 'zod';

export const PmeTemplateIdSchema = z.enum([
  'CONFIRM_APPOINTMENT',
  'QUALIFY_LEAD',
  'FRIENDLY_COLLECTION',
  'REACTIVATE_BASE',
]);
export type PmeTemplateId = z.infer<typeof PmeTemplateIdSchema>;

export const PmeSpeedProfileSchema = z.enum(['CALM', 'BALANCED', 'FAST']);
export type PmeSpeedProfile = z.infer<typeof PmeSpeedProfileSchema>;

export const PmePlanTierSchema = z.enum(['STARTER', 'GROWTH', 'AGENCY', 'CUSTOM']);
export type PmePlanTier = z.infer<typeof PmePlanTierSchema>;

export const PmeAccountTypeSchema = z.enum(['PME', 'AGENCY', 'ENTERPRISE']);
export type PmeAccountType = z.infer<typeof PmeAccountTypeSchema>;

export const PmeSubscriptionStatusSchema = z.enum([
  'TRIAL',
  'ACTIVE',
  'PAST_DUE',
  'PAUSED',
  'CANCELED',
]);
export type PmeSubscriptionStatus = z.infer<typeof PmeSubscriptionStatusSchema>;

export const PmeNichePresetSchema = z.enum([
  'CLINIC',
  'REAL_ESTATE',
  'COLLECTION',
  'REACTIVATION',
]);
export type PmeNichePreset = z.infer<typeof PmeNichePresetSchema>;

export interface PmeTemplateDefinition {
  id: PmeTemplateId;
  name: string;
  nicheLabel: string;
  tooltipDescription: string;
  defaultVoiceId: string;
  defaultSpeedProfile: PmeSpeedProfile;
  systemPromptTemplate: string;
  requiredFields: readonly ('companyName' | 'offerDetails' | 'operatingHoursLabel')[];
  sampleCsvHeaders: readonly string[];
  whatsappFollowupTemplate: string;
}

export const PME_CAMPAIGN_TEMPLATES: readonly PmeTemplateDefinition[] = [
  {
    id: 'CONFIRM_APPOINTMENT',
    name: 'Confirmar Consulta',
    nicheLabel: 'Clínicas e Consultórios',
    tooltipDescription:
      'Confirma presença, oferece reagendamento imediato e envia resumo no WhatsApp para reduzir faltas.',
    defaultVoiceId: 'alloy',
    defaultSpeedProfile: 'BALANCED',
    systemPromptTemplate:
      'Você é o atendente virtual de {{companyName}}. Ligue de forma cordial e objetiva para confirmar o agendamento referente a {{offerDetails}}. Horário de atendimento: {{operatingHoursLabel}}. Confirme se o paciente poderá comparecer, ofereça reagendamento se necessário e avise que os detalhes serão enviados no WhatsApp.',
    requiredFields: ['companyName', 'offerDetails', 'operatingHoursLabel'],
    sampleCsvHeaders: ['nome', 'telefone', 'data_consulta', 'profissional'],
    whatsappFollowupTemplate:
      'Olá {{name}}! Passando para confirmar seu atendimento na {{companyName}} ({{offerDetails}}). Qualquer ajuste, responda por aqui!',
  },
  {
    id: 'QUALIFY_LEAD',
    name: 'Qualificar Lead',
    nicheLabel: 'Imobiliárias, Autos, Seguros e Cursos',
    tooltipDescription:
      'Retorna rapidamente para leads de anúncios, qualifica interesse/prazo e encaminha resumo no WhatsApp.',
    defaultVoiceId: 'shimmer',
    defaultSpeedProfile: 'FAST',
    systemPromptTemplate:
      'Você é o pré-vendedor de voz de {{companyName}}. Entre em contato rapidamente com o lead interessado em {{offerDetails}}. Horário comercial: {{operatingHoursLabel}}. Descubra o principal objetivo, prazo de decisão e melhor horário para falar com um consultor, confirmando o envio do resumo no WhatsApp.',
    requiredFields: ['companyName', 'offerDetails', 'operatingHoursLabel'],
    sampleCsvHeaders: ['nome', 'telefone', 'interesse', 'origem'],
    whatsappFollowupTemplate:
      'Olá {{name}}! Obrigado por conversar com a {{companyName}} sobre {{offerDetails}}. Segue o resumo e o próximo passo por aqui.',
  },
  {
    id: 'FRIENDLY_COLLECTION',
    name: 'Cobrança Amigável',
    nicheLabel: 'Recorrência, ISPs, Academias e SaaS',
    tooltipDescription:
      'Lembrete preventivo de fatura em aberto (D+1 a D+15) com tom educado e envio de link/Pix no WhatsApp.',
    defaultVoiceId: 'echo',
    defaultSpeedProfile: 'CALM',
    systemPromptTemplate:
      'Você é o assistente financeiro de {{companyName}}. Faça um contato educado e acolhedor sobre {{offerDetails}}. Horário de atendimento: {{operatingHoursLabel}}. Verifique se houve algum imprevisto, confirme a previsão de pagamento e informe que a segunda via ou Pix será enviada no WhatsApp.',
    requiredFields: ['companyName', 'offerDetails', 'operatingHoursLabel'],
    sampleCsvHeaders: ['nome', 'telefone', 'vencimento', 'valor'],
    whatsappFollowupTemplate:
      'Olá {{name}}! Conforme conversamos com a {{companyName}}, segue o link facilitado referente a {{offerDetails}}.',
  },
  {
    id: 'REACTIVATE_BASE',
    name: 'Reativar Base',
    nicheLabel: 'Clientes Inativos (PME Geral)',
    tooltipDescription:
      'Retoma contato com clientes antigos apresentando uma condição especial e capturando interesse de retorno.',
    defaultVoiceId: 'verse',
    defaultSpeedProfile: 'BALANCED',
    systemPromptTemplate:
      'Você é o consultor de relacionamento de {{companyName}}. Retome contato de forma simpática com um cliente antigo para apresentar {{offerDetails}}. Horário de atendimento: {{operatingHoursLabel}}. Descubra se faz sentido aproveitar a condição atual e combine o envio dos detalhes no WhatsApp.',
    requiredFields: ['companyName', 'offerDetails', 'operatingHoursLabel'],
    sampleCsvHeaders: ['nome', 'telefone', 'ultimo_servico'],
    whatsappFollowupTemplate:
      'Olá {{name}}! Que bom falar com você novamente pela {{companyName}}. Aqui estão os detalhes de {{offerDetails}}.',
  },
] as const;

export function getPmeTemplateById(id: PmeTemplateId): PmeTemplateDefinition {
  const found = PME_CAMPAIGN_TEMPLATES.find((t) => t.id === id);
  if (!found) {
    throw new Error(`Unknown PME template: ${id}`);
  }
  return found;
}

export function renderPmePrompt(
  templateId: PmeTemplateId,
  vars: { companyName: string; offerDetails: string; operatingHoursLabel: string },
): string {
  const tpl = getPmeTemplateById(templateId);
  return tpl.systemPromptTemplate
    .replaceAll('{{companyName}}', vars.companyName.trim())
    .replaceAll('{{offerDetails}}', vars.offerDetails.trim())
    .replaceAll('{{operatingHoursLabel}}', vars.operatingHoursLabel.trim());
}

export function resolveConcurrencyForSpeedProfile(
  profile: PmeSpeedProfile,
  planMaxConcurrentCalls: number,
): number {
  const cap = Math.max(1, Math.floor(planMaxConcurrentCalls || 1));
  if (profile === 'CALM') return Math.max(1, Math.min(cap, Math.round(cap * 0.4)));
  if (profile === 'BALANCED') return Math.max(1, Math.min(cap, Math.round(cap * 0.6)));
  return cap;
}

export const PmeQuickStartContactSchema = z.object({
  name: z.string().trim().min(1).max(160),
  phone: z.string().trim().min(6).max(40),
  variables: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
});

export const PmeQuickStartRequestSchema = z.object({
  templateId: PmeTemplateIdSchema,
  campaignName: z.string().trim().min(2).max(120).optional(),
  companyName: z.string().trim().min(2).max(120),
  offerDetails: z.string().trim().min(2).max(280),
  operatingHoursLabel: z.string().trim().min(2).max(120).default('Seg a Sex 08h-20h, Sáb 08h-14h'),
  speedProfile: PmeSpeedProfileSchema.default('BALANCED'),
  allowSpeedToLead24h: z.boolean().default(false),
  outboundWebhookUrl: z.string().trim().url().optional().or(z.literal('')),
  contacts: z.array(PmeQuickStartContactSchema).min(1).max(5000),
});
export type PmeQuickStartRequest = z.infer<typeof PmeQuickStartRequestSchema>;

export const PmeQuickStartResponseSchema = z.object({
  campaignId: z.string().uuid(),
  voiceAgentId: z.string(),
  contactListId: z.string().uuid(),
  validContactsCount: z.number().int().nonnegative(),
  sanitizedCount: z.number().int().nonnegative(),
  invalidContacts: z.array(
    z.object({
      index: z.number().int().nonnegative(),
      name: z.string(),
      phone: z.string(),
      reason: z.string(),
    }),
  ),
  trunkMode: z.literal('GLOBAL_DEFAULT'),
  inboundSpeedToLeadUrl: z.string(),
  inboundWebhookSecret: z.string(),
});
export type PmeQuickStartResponse = z.infer<typeof PmeQuickStartResponseSchema>;

export const PublicDemoSessionRequestSchema = z.object({
  nichePreset: PmeNichePresetSchema.default('CLINIC'),
  turnstileToken: z.string().trim().min(1).optional(),
});
export type PublicDemoSessionRequest = z.infer<typeof PublicDemoSessionRequestSchema>;

export const PublicDemoSessionResponseSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('LIVE_WEBRTC'),
    sessionId: z.string().uuid(),
    ephemeralToken: z.string(),
    expiresInSec: z.number().int().positive(),
    maxDurationSec: z.number().int().positive(),
    remainingTodayForIp: z.number().int().nonnegative(),
    ctaUrl: z.string(),
  }),
  z.object({
    mode: z.literal('FALLBACK_AUDIO'),
    reason: z.string(),
    audioUrl: z.string(),
    ctaUrl: z.string(),
  }),
]);
export type PublicDemoSessionResponse = z.infer<typeof PublicDemoSessionResponseSchema>;

export const SpeedToLeadWebhookRequestSchema = z.object({
  externalLeadId: z.string().trim().min(1).max(160).optional(),
  name: z.string().trim().min(1).max(160),
  phone: z.string().trim().min(6).max(40),
  source: z.string().trim().max(80).optional(),
  variables: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
});
export type SpeedToLeadWebhookRequest = z.infer<typeof SpeedToLeadWebhookRequestSchema>;

export const SpeedToLeadWebhookResponseSchema = z.object({
  accepted: z.boolean(),
  attemptId: z.string().uuid(),
  dispatchMode: z.enum(['IMMEDIATE', 'QUEUED_NEXT_WINDOW']),
  scheduledFor: z.string(),
});
export type SpeedToLeadWebhookResponse = z.infer<typeof SpeedToLeadWebhookResponseSchema>;

export const PmeCallCompletedWebhookPayloadSchema = z.object({
  event: z.literal('pme.call.completed'),
  eventId: z.string().uuid(),
  occurredAt: z.string(),
  workspaceId: z.string().uuid(),
  campaignId: z.string().uuid(),
  templateId: PmeTemplateIdSchema.nullable(),
  callId: z.string(),
  contact: z.object({
    name: z.string(),
    phone: z.string(),
    externalLeadId: z.string().nullable(),
  }),
  outcome: z.object({
    status: z.enum(['QUALIFIED', 'CONFIRMED', 'RESCHEDULED', 'NO_ANSWER', 'NOT_INTERESTED']),
    durationSeconds: z.number().int().nonnegative(),
    summary: z.string(),
    transcriptUrl: z.string().nullable(),
  }),
  whatsappFollowup: z.object({
    recommended: z.boolean(),
    to: z.string(),
    suggestedMessage: z.string(),
  }),
});
export type PmeCallCompletedWebhookPayload = z.infer<typeof PmeCallCompletedWebhookPayloadSchema>;

export const PmeStripeCheckoutSubscriptionSchema = z.object({
  planTier: z.enum(['STARTER', 'GROWTH', 'AGENCY']),
  successUrl: z.string().url().optional(),
  cancelUrl: z.string().url().optional(),
});

export const PmeStripeCheckoutRechargeSchema = z.object({
  minutesPack: z.coerce.number().int().min(100).max(50000),
  amountBrl: z.coerce.number().min(39.9).max(50000),
  successUrl: z.string().url().optional(),
  cancelUrl: z.string().url().optional(),
});

export const PmeBillingSummarySchema = z.object({
  workspaceId: z.string().uuid(),
  accountType: PmeAccountTypeSchema,
  parentWorkspaceId: z.string().uuid().nullable(),
  planTier: PmePlanTierSchema,
  planName: z.string(),
  billingMode: z.enum(['PREPAID', 'POSTPAID']),
  subscriptionStatus: PmeSubscriptionStatusSchema,
  monthlyIncludedMinutes: z.number().int().nonnegative(),
  prepaidExtraMinutes: z.number().int().nonnegative(),
  allocatedMinutesCap: z.number().int().nonnegative().nullable(),
  usedMinutes: z.number().nonnegative(),
  remainingMinutes: z.number().nonnegative(),
  usagePercent: z.number().nonnegative(),
  maxConcurrentCalls: z.number().int().positive(),
  byokEnabled: z.boolean(),
  pausedByQuota: z.boolean(),
  alert80Reached: z.boolean(),
  alert100Reached: z.boolean(),
  stripeConfigured: z.boolean(),
});
export type PmeBillingSummary = z.infer<typeof PmeBillingSummarySchema>;

export const AgencyCreateWorkspaceSchema = z.object({
  name: z.string().trim().min(2).max(120),
  allocatedMinutesCap: z.coerce.number().int().min(0).max(5_000_000),
  maxConcurrentCalls: z.coerce.number().int().min(1).max(200).default(2),
  byokEnabled: z.boolean().default(false),
  clientAdminEmail: z.string().trim().email().optional(),
});
export type AgencyCreateWorkspace = z.infer<typeof AgencyCreateWorkspaceSchema>;

export const AgencyUpdateWorkspaceSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  allocatedMinutesCap: z.coerce.number().int().min(0).max(5_000_000).optional(),
  maxConcurrentCalls: z.coerce.number().int().min(1).max(200).optional(),
  byokEnabled: z.boolean().optional(),
  active: z.boolean().optional(),
});
export type AgencyUpdateWorkspace = z.infer<typeof AgencyUpdateWorkspaceSchema>;
