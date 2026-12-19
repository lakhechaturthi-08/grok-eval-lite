import { performance } from 'node:perf_hooks';

const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);

export class XaiApiError extends Error {
  /**
   * @param {string} message
   * @param {{ status?: number, code?: string, retryable?: boolean, cause?: unknown }} [meta]
   */
  constructor(message, meta = {}) {
    super(message, { cause: meta.cause });
    this.name = 'XaiApiError';
    this.status = meta.status;
    this.code = meta.code;
    this.retryable = Boolean(meta.retryable);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractMessageContent(data) {
  const message = data?.choices?.[0]?.message;
  if (!message) {
    return null;
  }
  if (typeof message.content === 'string') {
    return message.content;
  }
  if (Array.isArray(message.content)) {
    const joined = message.content
      .filter((part) => part && typeof part.text === 'string')
      .map((part) => part.text)
      .join('');
    return joined.length > 0 ? joined : null;
  }
  return null;
}

function extractErrorMessage(bodyText, status, statusText) {
  try {
    const parsed = JSON.parse(bodyText);
    const errMsg = parsed?.error?.message ?? parsed?.message ?? parsed?.error;
    if (typeof errMsg === 'string' && errMsg.trim().length > 0) {
      return `xAI API ${status}: ${errMsg.trim()}`;
    }
  } catch {
    // Non-JSON error body; fall through to raw snippet.
  }
  const snippet = bodyText.trim().slice(0, 200);
  return snippet ? `xAI API ${status} (${statusText}): ${snippet}` : `xAI API ${status} (${statusText})`;
}

/**
 * Creates a lightweight HTTP client targeting xAI's OpenAI-compatible API (/chat/completions).
 * @param {object} config
 * @param {string} [config.baseUrl='https://api.x.ai/v1']
 * @param {string} config.apiKey
 * @param {typeof fetch} [config.fetchImpl]
 */
export function createXaiClient({ baseUrl = 'https://api.x.ai/v1', apiKey, fetchImpl = globalThis.fetch }) {
  if (!apiKey || typeof apiKey !== 'string') {
    throw new XaiApiError('Missing XAI_API_KEY for xAI API requests.', { code: 'MISSING_API_KEY' });
  }
  if (typeof fetchImpl !== 'function') {
    throw new XaiApiError('Global fetch is unavailable; Node.js >= 18 is required.');
  }

  const endpoint = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;

  /**
   * Calls POST /chat/completions and returns completion text, latency, and token usage.
   * @param {object} params
   * @param {string} params.model
   * @param {Array<{ role: string, content: string }>} params.messages
   * @param {number} [params.temperature]
   * @param {number} [params.maxTokens]
   * @param {number} [params.timeoutMs=30000]
   * @param {number} [params.retries=1]
   */
  async function chatCompletion({
    model,
    messages,
    temperature,
    maxTokens,
    timeoutMs = 30000,
    retries = 1,
  }) {
    const payload = {
      model,
      messages,
      ...(temperature !== undefined ? { temperature } : {}),
      ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
    };

    const maxAttempts = Math.max(1, (retries ?? 0) + 1);
    let lastError;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const start = performance.now();

      try {
        const res = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });

        const rawText = await res.text();
        const latencyMs = Math.max(1, Math.round(performance.now() - start));

        if (!res.ok) {
          const retryable = RETRYABLE_STATUS.has(res.status);
          const err = new XaiApiError(extractErrorMessage(rawText, res.status, res.statusText), {
            status: res.status,
            retryable,
          });
          if (retryable && attempt < maxAttempts) {
            lastError = err;
            const retryAfterSec = Number(res.headers?.get?.('retry-after'));
            const delayMs =
              Number.isFinite(retryAfterSec) && retryAfterSec > 0
                ? Math.min(retryAfterSec * 1000, 5000)
                : Math.min(300 * 2 ** (attempt - 1), 2000);
            await sleep(delayMs);
            continue;
          }
          throw err;
        }

        let data;
        try {
          data = JSON.parse(rawText);
        } catch (parseErr) {
          throw new XaiApiError(`Invalid JSON received from xAI API: ${parseErr.message}`, { cause: parseErr });
        }

        const content = extractMessageContent(data);
        if (content === null) {
          throw new XaiApiError('xAI API returned no message content in choices[0].');
        }

        return {
          content,
          latencyMs,
          model: data.model ?? model,
          usage: data.usage ?? null,
          attempts: attempt,
        };
      } catch (err) {
        if (err instanceof XaiApiError) {
          throw err;
        }
        const isTimeout = err?.name === 'AbortError';
        const wrapped = new XaiApiError(
          isTimeout
            ? `xAI API request timed out after ${timeoutMs}ms`
            : `xAI API network error: ${err?.message ?? String(err)}`,
          { code: isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR', retryable: !isTimeout, cause: err }
        );
        if (wrapped.retryable && attempt < maxAttempts) {
          lastError = wrapped;
          await sleep(Math.min(300 * 2 ** (attempt - 1), 2000));
          continue;
        }
        throw wrapped;
      } finally {
        clearTimeout(timer);
      }
    }

    throw lastError;
  }

  return { chatCompletion, endpoint };
}
