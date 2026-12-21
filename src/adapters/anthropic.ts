import type { ChatRequestOptions, ChatResult, HttpRequest, Usage } from '../core/types';

const BASE = 'https://api.anthropic.com';
const headers = (key: string): Record<string, string> => ({
  'x-api-key': key,
  'anthropic-version': '2023-06-01',
  'anthropic-dangerous-direct-browser-access': 'true',
  'content-type': 'application/json',
});

export const anthropic = {
  /** Free check used once on paste: lists models without generating anything. */
  verifyRequest(key: string): HttpRequest {
    return { url: `${BASE}/v1/models`, method: 'GET', headers: headers(key) };
  },

  parseModels(json: any): string[] {
    return Array.isArray(json?.data) ? json.data.map((m: any) => String(m.id)) : [];
  },

  /**
   * Two cache breakpoints: the stable system prompt, and the end of the
   * conversation so far, so each turn re-reads earlier history from cache.
   */
  chatRequest(key: string, o: ChatRequestOptions): HttpRequest {
    return { url: `${BASE}/v1/messages`, method: 'POST', headers: headers(key), body: JSON.stringify(anthropic.params(o)) };
  },

  /** The Messages request body, shared by chat, token counting and batches so all three hit the same cache prefix. */
  params(o: ChatRequestOptions) {
    // 0.6.0: the 1-hour lifetime, when chosen, applies to both breakpoints (1-hour entries must come first).
    const cache = o.cacheTtl === '1h' ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' };
    const messages = o.messages.map((m, i) => {
      const text = m.attachment ? `${m.text}\n\n<attached>\n${m.attachment}\n</attached>` : m.text;
      const last = i === o.messages.length - 1;
      return {
        role: m.role,
        content: [{ type: 'text', text, ...(last ? { cache_control: cache } : {}) }],
      };
    });
    return {
      model: o.model,
      max_tokens: o.maxOutputTokens, output_config: o.effort ? {effort:o.effort} : undefined,
      system: [{ type: 'text', text: o.system, cache_control: cache }],
      messages,
    };
  },

  /** 0.6.0: free input-token count for a request, before it is sent. No max_tokens: the endpoint takes model, system and messages. */
  countRequest(key: string, o: ChatRequestOptions): HttpRequest {
    const { model, system, messages } = anthropic.params(o);
    return { url: `${BASE}/v1/messages/count_tokens`, method: 'POST', headers: headers(key), body: JSON.stringify({ model, system, messages }) };
  },

  parseCount(json: any): number | null {
    const n = json?.input_tokens;
    return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null;
  },

  /** 0.6.0: Message Batches, half price, for "send later". One request per batch. */
  batchCreateRequest(key: string, o: ChatRequestOptions, customId: string): HttpRequest {
    return { url: `${BASE}/v1/messages/batches`, method: 'POST', headers: headers(key),
      body: JSON.stringify({ requests: [{ custom_id: customId, params: anthropic.params(o) }] }) };
  },
  batchGetRequest(key: string, id: string): HttpRequest {
    return { url: `${BASE}/v1/messages/batches/${encodeURIComponent(id)}`, method: 'GET', headers: headers(key) };
  },
  batchResultsRequest(key: string, id: string): HttpRequest {
    return { url: `${BASE}/v1/messages/batches/${encodeURIComponent(id)}/results`, method: 'GET', headers: headers(key) };
  },
  batchCancelRequest(key: string, id: string): HttpRequest {
    return { url: `${BASE}/v1/messages/batches/${encodeURIComponent(id)}/cancel`, method: 'POST', headers: headers(key) };
  },

  parseUsage(u: any): Usage {
    return {
      uncachedInput: u?.input_tokens ?? 0,
      cacheWrite: u?.cache_creation_input_tokens ?? 0,
      cacheRead: u?.cache_read_input_tokens ?? 0,
      output: u?.output_tokens ?? 0,
      ...(u?.cache_creation?.ephemeral_1h_input_tokens ? { cacheWrite1h: u.cache_creation.ephemeral_1h_input_tokens } : {}),
    };
  },

  parseChat(json: any): ChatResult {
    if (json?.type === 'error' && json?.error?.type === 'authentication_error')
      throw new Error('Check your Anthropic API key.');
    if (json?.type === 'error') throw new Error('Anthropic could not complete this request.');
    const text = (json?.content ?? []).filter((b: any) => b.type === 'text').map((b: any) => b.text).join('');
    return { text, usage: anthropic.parseUsage(json?.usage), model: json?.model ?? '' };
  },
};
