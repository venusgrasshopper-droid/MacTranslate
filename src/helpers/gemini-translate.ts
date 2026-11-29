import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { net } from 'electron';

// Outgoing Chinese → English with Gemini 3.1 Pro (low thinking) through
// OpenRouter. The key is read from openrouter-key.json next to this file
// ({"key":"sk-or-v1-…"}); that file is not in git.
const ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
const MODEL = 'google/gemini-3.1-pro-preview';
const TIMEOUT_MS = 15_000;
const CACHE_LIMIT = 200;
const PROMPT =
  'Translate the following Chinese chat message into natural English. Output only the translation.';

export interface GeminiTranslation {
  ok: boolean;
  text?: string;
  message?: string;
}

let apiKey: string | null | undefined;
const readKey = (): string | null => {
  if (apiKey !== undefined) return apiKey;
  try {
    const file = JSON.parse(
      readFileSync(join(__dirname, 'openrouter-key.json'), 'utf8'),
    );
    apiKey = String(file?.key ?? '').trim() || null;
  } catch {
    apiKey = null;
  }
  return apiKey;
};

export const geminiAvailable = (): boolean => Boolean(readKey());

const cache = new Map<string, string>();
const remember = (text: string, translation: string) => {
  cache.delete(text);
  cache.set(text, translation);
  if (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
};

export const translateWithGemini = async (
  text: string,
): Promise<GeminiTranslation> => {
  const cached = cache.get(text);
  if (cached) return { ok: true, text: cached };
  const key = readKey();
  if (!key) return { ok: false, message: '没有 Gemini 密钥' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await net.fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 8000,
        reasoning: { effort: 'low' },
        messages: [
          { role: 'system', content: PROMPT },
          { role: 'user', content: text },
        ],
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      return { ok: false, message: `Gemini 返回 HTTP ${response.status}` };
    }
    const data = await response.json();
    const translation = String(
      data?.choices?.[0]?.message?.content ?? '',
    ).trim();
    if (data?.error || !translation) {
      return { ok: false, message: 'Gemini 没有返回译文' };
    }
    remember(text, translation);
    return { ok: true, text: translation };
  } catch {
    return {
      ok: false,
      message: controller.signal.aborted ? 'Gemini 超时' : 'Gemini 连接失败',
    };
  } finally {
    clearTimeout(timer);
  }
};

let lastWarmAt = 0;

// Open the TLS connection to OpenRouter while the message is being typed, so
// the first Enter does not also pay for a new connection (~1 s).
export const warmGeminiConnection = (): void => {
  if (!readKey() || Date.now() - lastWarmAt < 30_000) return;
  lastWarmAt = Date.now();
  void net
    .fetch('https://openrouter.ai/api/v1/key', {
      method: 'GET',
      headers: { Authorization: `Bearer ${readKey()}` },
    })
    .catch(() => {});
};
