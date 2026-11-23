'use strict';

/**
 * Acumulador incremental de sentenças em PT-BR para streaming LLM -> TTS.
 * Quebra texto em pontuações naturais (. ? ! ; :) respeitando tamanho mínimo,
 * abreviações comuns em português (Sr., Sra., Dr., R$, etc.) e decimais.
 */
const PT_ABBREV_RE = /\b(?:Sr|Sra|Dr|Dra|Prof|Profa|Eng|etc|ex|obs|tel|cel|av|n|nr|art|pág|pag|min|máx|max|seg|aprox|ltda|s\.a|c\.p\.f|c\.n\.p\.j)\.$/i;
const CURRENCY_OR_DECIMAL_RE = /(?:R\$\s*\d+|\d+[.,]\d+)$/;

class SentenceChunker {
  constructor(opts = {}) {
    this.minChars = Math.max(8, Number(opts.sentenceMinChars) || 18);
    this.maxChars = Math.max(this.minChars + 40, Number(opts.maxChars) || 180);
    this.buffer = '';
  }

  /**
   * Adiciona um fragmento de texto vindo do stream SSE do LLM.
   * Retorna array de frases completas prontas para síntese imediata no TTS.
   */
  push(delta) {
    if (!delta || typeof delta !== 'string') return [];
    this.buffer += delta;
    const ready = [];

    while (this.buffer.length >= this.minChars) {
      const splitIdx = this._findSplitIndex(this.buffer);
      if (splitIdx === -1) break;
      const chunk = this.buffer.slice(0, splitIdx).trim();
      this.buffer = this.buffer.slice(splitIdx).trimStart();
      if (chunk) ready.push(chunk);
    }

    return ready;
  }

  /**
   * Retorna qualquer texto restante no buffer ao final do stream do LLM.
   */
  flush() {
    const rest = this.buffer.trim();
    this.buffer = '';
    return rest ? [rest] : [];
  }

  reset() {
    this.buffer = '';
  }

  _findSplitIndex(text) {
    // 1. Pontuação forte (. ? ! \n) seguida de espaço ou fim de linha
    for (let i = this.minChars - 1; i < text.length; i++) {
      const ch = text[i];
      const next = text[i + 1] ?? '';
      if (ch === '\n') return i + 1;
      if ((ch === '.' || ch === '?' || ch === '!') && (next === ' ' || next === '\n' || next === '\t')) {
        const prefix = text.slice(0, i + 1).trim();
        if (ch === '.' && (PT_ABBREV_RE.test(prefix) || CURRENCY_OR_DECIMAL_RE.test(prefix))) {
          continue;
        }
        return i + 1;
      }
    }

    // 2. Pontuação secundária (; : ,) quando o buffer já cresceu o suficiente para manter baixa latência
    if (text.length >= Math.max(this.minChars * 2, 48)) {
      for (let i = this.minChars; i < text.length; i++) {
        const ch = text[i];
        const next = text[i + 1] ?? '';
        if ((ch === ';' || ch === ':' || ch === ',') && (next === ' ' || next === '\n')) {
          const prefix = text.slice(0, i).trim();
          if (ch === ',' && /\d$/.test(prefix)) continue; // preserva vírgula decimal PT-BR (R$ 150,00)
          return i + 1;
        }
      }
    }

    // 3. Fallback de segurança se o LLM gerar uma frase muito longa sem pontuação
    if (text.length >= this.maxChars) {
      const spaceIdx = text.lastIndexOf(' ', this.maxChars);
      if (spaceIdx >= this.minChars) return spaceIdx + 1;
      return this.maxChars;
    }

    return -1;
  }
}

module.exports = { SentenceChunker };
