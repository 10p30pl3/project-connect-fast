export interface SanitizedBrPhoneResult {
  valid: boolean;
  e164: string | null;
  wasSanitized: boolean;
  reason?: string;
}

/**
 * Sanitiza telefones brasileiros (com ou sem +55, parênteses, espaços, hífens ou zero à esquerda no DDD)
 * para o formato E.164 (+55DDDNÚMERO).
 * Aceita fixos (10 dígitos após +55) e celulares (11 dígitos após +55).
 */
export function sanitizeBrPhoneToE164(raw: string): SanitizedBrPhoneResult {
  const original = String(raw ?? '').trim();
  if (!original) {
    return { valid: false, e164: null, wasSanitized: false, reason: 'Telefone vazio' };
  }

  let digits = original.replace(/\D/g, '');
  if (!digits) {
    return { valid: false, e164: null, wasSanitized: false, reason: 'Telefone sem dígitos válidos' };
  }

  // Remove prefixo internacional 00 se presente (ex.: 0055...)
  if (digits.startsWith('00')) {
    digits = digits.slice(2);
  }

  // Remove zero de discagem interurbana antes do DDD (ex.: 011999998888 -> 11999998888)
  if (digits.startsWith('0') && (digits.length === 11 || digits.length === 12)) {
    digits = digits.slice(1);
  }

  // Já possui DDI 55
  if (digits.startsWith('55') && (digits.length === 12 || digits.length === 13)) {
    const ddd = Number(digits.slice(2, 4));
    if (ddd < 11 || ddd > 99) {
      return { valid: false, e164: null, wasSanitized: false, reason: `DDD inválido (${digits.slice(2, 4)})` };
    }
    const e164 = `+${digits}`;
    return { valid: true, e164, wasSanitized: original !== e164 };
  }

  // Número nacional sem DDI 55 (10 dígitos fixo ou 11 dígitos celular)
  if (digits.length === 10 || digits.length === 11) {
    const ddd = Number(digits.slice(0, 2));
    if (ddd < 11 || ddd > 99) {
      return { valid: false, e164: null, wasSanitized: false, reason: `DDD inválido (${digits.slice(0, 2)})` };
    }
    const e164 = `+55${digits}`;
    return { valid: true, e164, wasSanitized: true };
  }

  // Número internacional não-BR já com + explícito e 8-15 dígitos
  if (original.startsWith('+') && digits.length >= 8 && digits.length <= 15) {
    const e164 = `+${digits}`;
    return { valid: true, e164, wasSanitized: original !== e164 };
  }

  return {
    valid: false,
    e164: null,
    wasSanitized: false,
    reason: 'Informe DDD + número (10 ou 11 dígitos) ou formato internacional +55',
  };
}
