import type { ExperienceMode } from './experience-mode';

export interface BasicTermPair {
  basic: string;
  advanced: string;
}

export const BASIC_TERMINOLOGY = {
  mailing: { basic: 'Lista de Contatos', advanced: 'Mailing' },
  mailings: { basic: 'Listas de Contatos', advanced: 'Mailings' },
  trunk: { basic: 'Linha Telefônica', advanced: 'Tronco SIP' },
  trunks: { basic: 'Linhas Telefônicas', advanced: 'Troncos SIP' },
  telephony: { basic: 'Linha Telefônica', advanced: 'Telefonia' },
  dialMultiplier: { basic: 'Velocidade de Disparo', advanced: 'Multiplicador de Discagem' },
  concurrency: { basic: 'Ligações Simultâneas', advanced: 'Concorrência' },
  reconciliation: { basic: 'Pendentes de Confirmação', advanced: 'Reconciliação' },
  trunkFallback: { basic: 'Reagendamento Automático', advanced: 'Trunk Fallback' },
  lineReady: { basic: 'Pronto para ligar', advanced: 'Tronco SIP registrado' },
  lineOffline: { basic: 'Linha indisponível', advanced: 'Tronco SIP offline' },
  speedCalm: { basic: 'Calma', advanced: 'Conservador (40%)' },
  speedBalanced: { basic: 'Equilibrada', advanced: 'Balanceado (60%)' },
  speedFast: { basic: 'Rápida', advanced: 'Máximo (100%)' },
} as const satisfies Record<string, BasicTermPair>;

export type BasicTermKey = keyof typeof BASIC_TERMINOLOGY;

export function tBasic(key: BasicTermKey, mode: ExperienceMode): string {
  return mode === 'basic' ? BASIC_TERMINOLOGY[key].basic : BASIC_TERMINOLOGY[key].advanced;
}

/**
 * Substitui jargões de telecom/engenharia em rótulos dinâmicos quando o usuário está no Modo Básico.
 */
export function sanitizeBasicLabel(text: string, mode: ExperienceMode): string {
  if (mode !== 'basic' || !text) return text;
  return text
    .replace(/\bTroncos?\s+SIP\b/gi, 'Linha Telefônica')
    .replace(/\bTrunk\s+Fallback\b/gi, 'Reagendamento Automático')
    .replace(/\bTrunks?\b/gi, 'Linha Telefônica')
    .replace(/\bMailings\b/gi, 'Listas de Contatos')
    .replace(/\bMailing\b/gi, 'Lista de Contatos')
    .replace(/\bMultiplicador(?:\s+de\s+discagem)?\b/gi, 'Velocidade de Disparo')
    .replace(/\bReconcilia[cç][aã]o\b/gi, 'Pendentes de Confirmação')
    .replace(/\bWebRTC\s+SDP\b/gi, 'Áudio no Navegador');
}
