import { openaiCompatible } from './openai';
import type { ChatRequestOptions, ChatResult, HttpRequest, Usage } from '../core/types';

const grokBase = openaiCompatible('https://api.x.ai');
const routerBase = openaiCompatible('https://openrouter.ai/api');

function charge(raw:unknown, divisor=1): number | undefined {
  if (typeof raw !== 'number' && (typeof raw !== 'string' || !/^\d+(\.\d+)?$/.test(raw))) return;
  const value = Number(raw);
  if (Number.isFinite(value) && value >= 0) return value / divisor;
}

export const xai = {
  ...grokBase,
  parseModels(raw:any) {
    return grokBase.parseModels(raw).filter(id => id === 'grok-4.7');
  },
  chatRequest(key:string, opts:ChatRequestOptions):HttpRequest {
    const {headers} = grokBase.verifyRequest(key);
    return {url:'https://api.x.ai/v1/responses', method:'POST', headers,
      body: JSON.stringify({
        model:opts.model, store:false, reasoning: opts.effort ? {effort:opts.effort} : undefined, max_output_tokens:opts.maxOutputTokens,
        input: [{role:'system', content:opts.system}, ...opts.messages.map(m => ({
          role:m.role, content:m.attachment ? m.text + '\n\n<attached>\n' + m.attachment + '\n</attached>' : m.text,
        }))],
      })};
  },
  parseUsage(raw:any):Usage {
    const read = raw?.input_tokens_details?.cached_tokens ?? 0;
    return { uncachedInput:Math.max(0,(raw?.input_tokens ?? 0)-read), cacheWrite:0, cacheRead:read,
      output:raw?.output_tokens ?? 0, billed:charge(raw?.cost_in_usd_ticks,1e10) };
  },
  parseChat(raw:any):ChatResult {
    if (raw?.error || raw?.status === 'failed') throw new Error('xAI could not complete this request.');
    const text = (raw?.output ?? []).filter((part:any)=>part.type==='message')
      .flatMap((part:any)=>part.content ?? []).filter((part:any)=>part.type==='output_text')
      .map((part:any)=>part.text).join('');
    return {text, usage:xai.parseUsage(raw?.usage), model:raw?.model ?? ''};
  },
};

export const openrouter = {
  ...routerBase,
  // The public model catalog cannot authenticate a key. Management keys
  // share the inference prefix, so check the authenticated key endpoint.
  verifyRequest(key:string):HttpRequest {
    return {...routerBase.verifyRequest(key), url:'https://openrouter.ai/api/v1/key'};
  },
  parseModels(raw:any):string[] {
    if (raw?.data?.is_management_key !== false)
      throw new Error('Use an OpenRouter inference key, without management privileges.');
    return ['openai/gpt-4.1-mini'];
  },
  chatRequest(key:string, opts:ChatRequestOptions):HttpRequest {
    const r = routerBase.chatRequest(key,opts);
    const {max_completion_tokens,...body} = JSON.parse(r.body!);
    return {...r, body: JSON.stringify({...body,max_tokens:max_completion_tokens})};
  },
  parseUsage(raw:any):Usage {
    return {...routerBase.parseUsage(raw), billed:charge(raw?.cost)};
  },
  parseChat(raw:any):ChatResult {
    if (raw?.error || raw?.choices?.[0]?.error) throw new Error('OpenRouter could not complete this request.');
    return {...routerBase.parseChat(raw), usage:openrouter.parseUsage(raw?.usage)};
  },
};
