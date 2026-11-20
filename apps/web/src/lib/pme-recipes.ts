export interface PmeIntegrationRecipe {
  id: string;
  name: string;
  category: 'CRM' | 'WHATSAPP' | 'PLANILHA' | 'AUTOMACAO';
  direction: 'INBOUND_SPEED_TO_LEAD' | 'OUTBOUND_POST_CALL' | 'BOTH';
  tooltip: string;
  steps: readonly string[];
  samplePayload: Record<string, unknown>;
}

export const PME_INTEGRATION_RECIPES: readonly PmeIntegrationRecipe[] = [
  {
    id: 'whatsapp-followup',
    name: 'WhatsApp (Evolution / Z-API / Cloud)',
    category: 'WHATSAPP',
    direction: 'OUTBOUND_POST_CALL',
    tooltip: 'Envia automaticamente o resumo da chamada e link de agendamento/Pix no WhatsApp logo após a ligação.',
    steps: [
      'Crie um gatilho Webhook no n8n ou Make apontando para a URL de Saída da campanha.',
      'Valide o header X-Voll-Signature (HMAC-SHA256) e filtre whatsappFollowup.recommended === true.',
      'Envie whatsappFollowup.suggestedMessage para o número em whatsappFollowup.to via Evolution API, Z-API ou WhatsApp Cloud.',
    ],
    samplePayload: {
      event: 'pme.call.completed',
      outcome: { status: 'CONFIRMED', summary: 'Cliente confirmou consulta para amanhã às 14h.' },
      whatsappFollowup: {
        recommended: true,
        to: '+5511999998888',
        suggestedMessage: 'Olá Maria! Sua consulta foi confirmada para amanhã às 14h.',
      },
    },
  },
  {
    id: 'rd-station',
    name: 'RD Station CRM / Marketing',
    category: 'CRM',
    direction: 'BOTH',
    tooltip: 'Dispara ligação em menos de 1 minuto quando um lead converte no RD Station e grava o resultado no negócio.',
    steps: [
      'No RD Station (Fluxo de Automação → Enviar para Webhook), aponte para a URL Speed-to-Lead com header X-Voll-Webhook-Secret.',
      'Mapeie name, personal_phone -> phone e uuid -> externalLeadId.',
      'No pós-chamada (n8n/Make), atualize o estágio do negócio no RD Station CRM usando outcome.status e outcome.summary.',
    ],
    samplePayload: {
      externalLeadId: 'rd-lead-12345',
      name: 'Carlos Mendes',
      phone: '+5511988887777',
      source: 'RD_STATION',
      variables: { interesse: 'Apartamento 2 quartos' },
    },
  },
  {
    id: 'kommo',
    name: 'Kommo CRM',
    category: 'CRM',
    direction: 'BOTH',
    tooltip: 'Aciona o pré-vendedor de voz para novos leads do funil Kommo e registra nota + transcrição no card.',
    steps: [
      'Configure um Salesbot ou Webhook de entrada no estágio "Lead Novo" do Kommo.',
      'Envie POST para a URL Speed-to-Lead com o header X-Voll-Webhook-Secret.',
      'Use o webhook pós-chamada para adicionar nota com outcome.summary e mover o card quando outcome.status === "QUALIFIED".',
    ],
    samplePayload: {
      externalLeadId: 'kommo-9876',
      name: 'Ana Paula',
      phone: '+5521977776666',
      source: 'KOMMO',
    },
  },
  {
    id: 'pipedrive',
    name: 'Pipedrive',
    category: 'CRM',
    direction: 'BOTH',
    tooltip: 'Qualifica novos negócios do Pipedrive por voz em segundos e atualiza atividade concluída.',
    steps: [
      'No Make/n8n, conecte o gatilho "Watch Deals" do Pipedrive ao POST Speed-to-Lead.',
      'No retorno pós-chamada, crie uma Activity concluída com outcome.summary e outcome.transcriptUrl.',
    ],
    samplePayload: {
      externalLeadId: 'pd-deal-442',
      name: 'Roberto Alves',
      phone: '+5531966665555',
      source: 'PIPEDRIVE',
    },
  },
  {
    id: 'bitrix24',
    name: 'Bitrix24',
    category: 'CRM',
    direction: 'BOTH',
    tooltip: 'Integra regras de automação de Lead/Negócio do Bitrix24 via webhook de saída para disparo imediato.',
    steps: [
      'Adicione uma Regra de Automação "Webhook" no Bitrix24 enviando nome e telefone para a URL Speed-to-Lead.',
      'Receba o payload pme.call.completed no n8n/Make para atualizar o comentário da timeline no Bitrix24.',
    ],
    samplePayload: {
      externalLeadId: 'b24-lead-77',
      name: 'Juliana Costa',
      phone: '+5541955554444',
      source: 'BITRIX24',
    },
  },
  {
    id: 'hubspot',
    name: 'HubSpot',
    category: 'CRM',
    direction: 'BOTH',
    tooltip: 'Aciona ligação instantânea para formulários HubSpot e grava resumo na timeline do contato.',
    steps: [
      'Em Workflows do HubSpot (ou Make/n8n), dispare POST para a URL Speed-to-Lead ao criar contato.',
      'No pós-chamada, registre Engagement/Note com outcome.summary e atualize lifecycle stage.',
    ],
    samplePayload: {
      externalLeadId: 'hs-contact-551',
      name: 'Marcos Oliveira',
      phone: '+5511944443333',
      source: 'HUBSPOT',
    },
  },
  {
    id: 'google-sheets',
    name: 'Google Sheets (n8n / Make)',
    category: 'PLANILHA',
    direction: 'BOTH',
    tooltip: 'Lê novas linhas de uma planilha para ligar automaticamente e grava o resultado de cada ligação em colunas.',
    steps: [
      'No Make/n8n, use "Watch New Rows" (Google Sheets) → HTTP POST para a URL Speed-to-Lead.',
      'Configure um segundo fluxo "Webhook → Append/Update Row" com status, duração e resumo da ligação.',
    ],
    samplePayload: {
      externalLeadId: 'sheet-row-14',
      name: 'Fernanda Lima',
      phone: '(11) 93333-2222',
      source: 'GOOGLE_SHEETS',
    },
  },
] as const;
