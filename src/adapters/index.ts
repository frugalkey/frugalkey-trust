import type { ProviderId } from '../core/types';
import { anthropic } from './anthropic';
import { google } from './google';
import { xai, openrouter } from './optional';
import { openai } from './openai';

export type Adapter = Pick<typeof anthropic, 'verifyRequest' | 'parseModels' | 'chatRequest' | 'parseUsage' | 'parseChat'>;

/** 0.6.0: providers with a half-price flex tier. Claude uses the Batch API instead (send later). */
export const FLEX_PROVIDERS: ProviderId[] = ['openai', 'google', 'openrouter'];


export const ADAPTERS: Record<ProviderId, Adapter> = {
  anthropic,
  google,
  openai,
  xai, openrouter,
};
