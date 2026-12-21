import type { ChatRequestOptions, ChatResult, HttpRequest, Usage } from '../core/types';

/**
 * OpenAI Chat Completions. The same shape serves OpenAI-compatible providers
 * (xAI, OpenRouter) in v1.1 by passing their base URL.
 */
export function openaiCompatible(base: string) {
  const headers = (key: string): Record<string, string> => ({
    authorization: `Bearer ${key}`,
    'content-type': 'application/json',
  });

  const self = {
    verifyRequest(key: string): HttpRequest {
      return { url: `${base}/v1/models`, method: 'GET', headers: headers(key) };
    },

    parseModels(json: any): string[] {
      return Array.isArray(json?.data) ? json.data.map((m: any) => String(m.id)) : [];
    },

    /** OpenAI caches long repeated prefixes automatically, so the system prompt always goes first and never changes. */
    chatRequest(key: string, o: ChatRequestOptions): HttpRequest {
      const messages = [
        { role: 'system', content: o.system },
        ...o.messages.map(m => ({
          role: m.role,
          content: m.attachment ? `${m.text}\n\n<attached>\n${m.attachment}\n</attached>` : m.text,
        })),
      ];
      if (base === 'https://api.openai.com' && o.model.startsWith('gpt-6')) {
        const body = { model: o.model, store: false, reasoning: o.effort ? {effort:o.effort} : undefined, instructions: o.system,
          input: messages.slice(1), max_output_tokens: o.maxOutputTokens, ...(o.tier === 'flex' ? { service_tier: 'flex' } : {}) };
        return { url: base + '/v1/responses', method: 'POST', headers: headers(key), body: JSON.stringify(body) };
      }
      const body = { model: o.model, messages, max_completion_tokens: o.maxOutputTokens, ...(o.tier === 'flex' ? { service_tier: 'flex' } : {}) };
      return { url: `${base}/v1/chat/completions`, method: 'POST', headers: headers(key), body: JSON.stringify(body) };
    },

    parseUsage(u: any): Usage {
      const count = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : 0;
      const prompt = count(u?.input_tokens ?? u?.prompt_tokens);
      const details = u?.input_tokens_details ?? u?.prompt_tokens_details;
      // Read and write are both subsets of total input, never additional tokens.
      const cacheRead = Math.min(prompt, count(details?.cached_tokens));
      const cacheWrite = Math.min(prompt - cacheRead, count(details?.cache_write_tokens));
      return { uncachedInput: prompt - cacheRead - cacheWrite, cacheWrite, cacheRead,
        output: count(u?.output_tokens ?? u?.completion_tokens) };
    },

    parseChat(json: any): ChatResult {
      if (json?.error || json?.status === 'failed') throw new Error('The provider could not complete this request.');
      const text = Array.isArray(json?.output)
        ? json.output.filter((item: any) => item?.type === 'message')
          .flatMap((item: any) => item.content ?? [])
          .filter((item: any) => item?.type === 'output_text')
          .map((item: any) => item.text).join('')
        : json?.choices?.[0]?.message?.content ?? '';
      return { text, usage: self.parseUsage(json?.usage), model: json?.model ?? '',
        ...(typeof json?.service_tier === 'string' ? { servedTier: json.service_tier } : {}) };
    },
  };
  return self;
}

export const openai = openaiCompatible('https://api.openai.com');
