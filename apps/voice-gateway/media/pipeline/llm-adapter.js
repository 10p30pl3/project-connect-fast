'use strict';

/**
 * Adapter unificado OpenAI-Compatible Chat Completions Streaming (SSE + Tool Calling).
 * Suporta: openai, ollama, vllm, gemini, groq e openai_compatible.
 */

const PROVIDER_DEFAULT_BASE_URL = {
  openai: 'https://api.openai.com/v1',
  ollama: process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434/v1',
  vllm: process.env.VLLM_BASE_URL || 'http://127.0.0.1:8000/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
  groq: 'https://api.groq.com/openai/v1',
  openai_compatible: 'http://127.0.0.1:11434/v1',
};

function resolveDefaultApiKey(provider, tenant = {}) {
  if (provider === 'openai') return tenant.openaiApiKey || process.env.OPENAI_API_KEY || '';
  if (provider === 'gemini') return process.env.GEMINI_API_KEY || '';
  if (provider === 'groq') return process.env.GROQ_API_KEY || '';
  return '';
}

class OpenAiCompatibleLlmAdapter {
  constructor(cfg = {}, tenant = {}) {
    this.provider = String(cfg.provider || 'openai').toLowerCase();
    this.baseUrl = String(
      cfg.baseUrl || PROVIDER_DEFAULT_BASE_URL[this.provider] || PROVIDER_DEFAULT_BASE_URL.openai,
    ).replace(/\/+$/, '');
    this.model = String(cfg.model || 'gpt-4o-mini').trim();
    this.temperature = Number.isFinite(Number(cfg.temperature)) ? Number(cfg.temperature) : 0.4;
    this.maxTokens = Number.isFinite(Number(cfg.maxTokens)) ? Number(cfg.maxTokens) : 220;
    this.apiKey = cfg.apiKey || resolveDefaultApiKey(this.provider, tenant);
  }

  /**
   * Executa Chat Completions em streaming SSE.
   * @param {Array<{role:string, content:string}>} messages
   * @param {{ tools?: any[], signal?: AbortSignal, onTextDelta?: (delta: string) => void }} opts
   * @returns {Promise<{ text: string, toolCalls: Array<{ id: string, name: string, arguments: string }>, usage: { promptTokens: number, completionTokens: number } }>}
   */
  async streamChat(messages, opts = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;

    const body = {
      model: this.model,
      messages,
      temperature: this.temperature,
      max_tokens: this.maxTokens,
      stream: true,
      stream_options: { include_usage: true },
    };
    if (Array.isArray(opts.tools) && opts.tools.length > 0) {
      body.tools = opts.tools;
      body.tool_choice = 'auto';
    }

    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: opts.signal,
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`LLM (${this.provider}) HTTP ${res.status}: ${txt.slice(0, 220)}`);
    }

    const reader = res.body?.getReader?.();
    if (!reader) {
      const json = await res.json();
      const choice = json?.choices?.[0]?.message || {};
      const content = String(choice.content || '');
      if (content && opts.onTextDelta) opts.onTextDelta(content);
      return {
        text: content,
        toolCalls: (choice.tool_calls || []).map((tc) => ({
          id: tc.id || '',
          name: tc.function?.name || '',
          arguments: tc.function?.arguments || '{}',
        })),
        usage: {
          promptTokens: Number(json?.usage?.prompt_tokens || 0),
          completionTokens: Number(json?.usage?.completion_tokens || 0),
        },
      };
    }

    const decoder = new TextDecoder('utf-8');
    let sseBuffer = '';
    let fullText = '';
    const toolCallMap = new Map();
    let promptTokens = 0;
    let completionTokens = 0;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuffer += decoder.decode(value, { stream: true });
      const lines = sseBuffer.split(/\r?\n/);
      sseBuffer = lines.pop() || '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || !line.startsWith('data:')) continue;
        const dataStr = line.slice(5).trim();
        if (dataStr === '[DONE]') continue;

        let parsed;
        try {
          parsed = JSON.parse(dataStr);
        } catch {
          continue;
        }

        if (parsed.usage) {
          promptTokens = Number(parsed.usage.prompt_tokens || promptTokens);
          completionTokens = Number(parsed.usage.completion_tokens || completionTokens);
        }

        const delta = parsed?.choices?.[0]?.delta;
        if (!delta) continue;

        if (typeof delta.content === 'string' && delta.content.length > 0) {
          fullText += delta.content;
          if (opts.onTextDelta) opts.onTextDelta(delta.content);
        }

        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const idx = tc.index ?? 0;
            const prev = toolCallMap.get(idx) || { id: '', name: '', arguments: '' };
            if (tc.id) prev.id = tc.id;
            if (tc.function?.name) prev.name += tc.function.name;
            if (tc.function?.arguments) prev.arguments += tc.function.arguments;
            toolCallMap.set(idx, prev);
          }
        }
      }
    }

    return {
      text: fullText,
      toolCalls: Array.from(toolCallMap.values()).filter((t) => t.name),
      usage: { promptTokens, completionTokens },
    };
  }

  async checkHealth() {
    const started = Date.now();
    const headers = this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {};
    const res = await fetch(`${this.baseUrl}/models`, { headers, signal: AbortSignal.timeout(5000) });
    return {
      ok: res.ok,
      provider: this.provider,
      latencyMs: Date.now() - started,
      details: res.ok ? `${this.model} acessível (${this.provider})` : `HTTP ${res.status}`,
    };
  }
}

function createLlmAdapter(cfg = {}, tenant = {}) {
  return new OpenAiCompatibleLlmAdapter(cfg, tenant);
}

module.exports = {
  createLlmAdapter,
  OpenAiCompatibleLlmAdapter,
  PROVIDER_DEFAULT_BASE_URL,
};
