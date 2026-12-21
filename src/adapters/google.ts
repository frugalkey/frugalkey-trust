import type { ChatRequestOptions, ChatResult, HttpRequest, Usage } from '../core/types';

const BASE = 'https://generativelanguage.googleapis.com/v1beta';
/** The key goes in a header, never in the URL, so it can't leak into logs or history. */
const headers = (key: string): Record<string, string> => ({ 'x-goog-api-key': key, 'content-type': 'application/json' });

export const google = {
  verifyRequest(key: string): HttpRequest {
    return { url: `${BASE}/models`, method: 'GET', headers: headers(key) };
  },

  parseModels(json: any): string[] {
    return Array.isArray(json?.models)
      ? json.models
          .filter((m: any) => (m.supportedGenerationMethods ?? []).includes('generateContent'))
          .map((m: any) => String(m.name).replace(/^models\//, ''))
      : [];
  },

  /** Stable systemInstruction first so Gemini's implicit caching can reuse the prefix. */
  chatRequest(key: string, o: ChatRequestOptions): HttpRequest {
    const body = {
      systemInstruction: { parts: [{ text: o.system }] },
      contents: o.messages.map(m => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.attachment ? `${m.text}\n\n<attached>\n${m.attachment}\n</attached>` : m.text }],
      })),
      generationConfig: { thinkingConfig: o.effort ? {thinkingLevel:o.effort.toUpperCase()} : undefined, maxOutputTokens: o.maxOutputTokens },
      // 0.6.0: Gemini never upgrades a flex request to standard on its own; a busy flex tier returns 429 or 503.
      ...(o.tier === 'flex' ? { service_tier: 'flex' } : {}),
    };
    return {
      url: `${BASE}/models/${encodeURIComponent(o.model)}:generateContent`,
      method: 'POST',
      headers: headers(key),
      body: JSON.stringify(body),
    };
  },

  /** promptTokenCount includes cached tokens; thinking tokens are billed as output. */
  parseUsage(u: any): Usage {
    const prompt = u?.promptTokenCount ?? 0;
    const cached = u?.cachedContentTokenCount ?? 0;
    return {
      uncachedInput: Math.max(0, prompt - cached),
      cacheWrite: 0,
      cacheRead: cached,
      output: (u?.candidatesTokenCount ?? 0) + (u?.thoughtsTokenCount ?? 0),
    };
  },

  parseChat(json: any): ChatResult {
    if (json?.error) throw new Error('Google could not complete this request.');
    const parts = json?.candidates?.[0]?.content?.parts ?? [];
    const text = parts.filter((p: any) => !p.thought).map((p: any) => p.text ?? '').join('');
    return { text, usage: google.parseUsage(json?.usageMetadata), model: json?.modelVersion ?? '' };
  },
};
