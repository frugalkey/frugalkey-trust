export type ProviderId = 'anthropic' | 'openai' | 'google' | 'xai' | 'openrouter';

export interface Provider {
  id: ProviderId;
  name: string;
  prefixes: string[];
  ambiguousPrefixes?: string[];
  /** Keys for the provider's admin API: they cannot call models, so they are refused with a clear message. */
  adminPrefixes?: string[];
  /** Every credential this provider issues starts with this; anything here that is not an API key (e.g. a subscription sign-in token) is refused. */
  familyPrefix?: string;
  ambiguous: boolean;
  apiBase: string;
  hostPermission: string;
  preferredModels: string[];
  accent: string;
  radius: string;
  atLaunch: boolean;
  optional?: boolean;
  verified: boolean;
}

export type Role = 'user' | 'assistant';
export interface ChatMessage {
  role: Role;
  text: string;
  /** Large tool or page content attached to this turn; trimmed from later requests. */
  attachment?: string;
}

/** Usage normalised across providers. All counts are tokens. */
export interface Usage {
  /** Provider-reported charge for this single request, in USD. */
  billed?: number;
  /** Input tokens billed at the normal (uncached) rate. */
  uncachedInput: number;
  /** Input tokens written to a prompt cache (billed at the cache-write rate where one exists). */
  cacheWrite: number;
  /** Input tokens read from a prompt cache. */
  cacheRead: number;
  output: number;
  /** 0.6.0: the part of cacheWrite written with Anthropic's 1-hour cache (billed at 2x the input rate). */
  cacheWrite1h?: number;
  /** 0.6.0: share taken off the whole request by a cheaper service tier (flex or batch), e.g. 0.5. */
  tierDiscount?: number;
}

export interface Price {
  input: number | null;
  cacheWrite: number | null;
  cacheRead: number | null;
  output: number | null;
  verified: boolean;
  /** Official pricing page the figures were copied from. */
  source?: string;
  /** Date (YYYY-MM-DD) the figures were last checked against that page. */
  checked?: string;
}

export interface ChatRequestOptions {
  model: string;
  system: string;
  messages: ChatMessage[];
  maxOutputTokens: number;
  /** Optional per-turn effort hint; adapters ignore it where the provider has no such control. */
  effort?: 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  /** 0.6.0: ask for the provider's half-price flex tier (OpenAI, Gemini, OpenRouter). */
  tier?: 'flex';
  /** 0.6.0: Anthropic only, write the prompt cache with the 1-hour lifetime. */
  cacheTtl?: '1h';
}

export interface HttpRequest {
  url: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
}

export interface ChatResult {
  text: string;
  usage: Usage;
  model: string;
  /** The service tier the provider says it used, where it reports one. */
  servedTier?: string;
}
