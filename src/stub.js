import { XaiApiError } from './client.js';

function deterministicHash(str) {
  let hash = 2166136261;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function estimateTokens(text) {
  return Math.max(1, Math.ceil(String(text).length / 4));
}

function synthesizeContentFromAssertions(test) {
  const exactAssertion = test.assertions.find((a) => a.type === 'exact_keys');
  const requiredAssertion = test.assertions.find((a) => a.type === 'required_keys');
  const hasJsonAssertion = test.assertions.some((a) => a.type === 'valid_json');

  if (exactAssertion || requiredAssertion) {
    const keys = exactAssertion ? exactAssertion.keys : requiredAssertion.keys;
    const obj = {};
    for (const key of keys) {
      obj[key] = `stub-${key}`;
    }
    return JSON.stringify(obj);
  }

  if (hasJsonAssertion) {
    return JSON.stringify({ status: 'ok', stub: true, testId: test.id });
  }

  const lastUserMsg = [...test.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
  const preview = lastUserMsg.replace(/\s+/g, ' ').trim().slice(0, 60);
  return `[stub:${test.id}] Offline response for "${preview}"`;
}

function resolveFileStubEntry(stubMap, testId) {
  if (!stubMap || !Object.prototype.hasOwnProperty.call(stubMap, testId)) {
    return null;
  }
  const entry = stubMap[testId];
  if (typeof entry === 'string') {
    return { content: entry };
  }
  if (entry && typeof entry === 'object') {
    return entry;
  }
  return null;
}

/**
 * Creates an offline stub client mirroring createXaiClient + judge evaluation.
 * Uses explicit stub entries from --stub-file or evals.yaml first, then falls back
 * to deterministic synthetic responses tailored to structural assertions.
 * @param {Record<string, unknown>} [stubMap]
 */
export function createStubProvider(stubMap = {}) {
  /**
   * Produces a deterministic offline completion for a test case.
   * @param {object} test
   */
  async function runCompletion(test) {
    const fileEntry = resolveFileStubEntry(stubMap, test.id);
    const inlineStub = test.stub;

    const error = fileEntry?.error ?? inlineStub?.error;
    if (error) {
      throw new XaiApiError(String(error), { status: 500, code: 'STUB_ERROR' });
    }

    const explicitContent =
      fileEntry?.content !== undefined ? fileEntry.content : inlineStub?.content;

    const content =
      explicitContent !== undefined ? String(explicitContent) : synthesizeContentFromAssertions(test);

    const latencyMs =
      fileEntry?.latency_ms ??
      fileEntry?.latencyMs ??
      inlineStub?.latencyMs ??
      15 + (deterministicHash(test.id) % 35);

    const promptChars = test.messages.reduce((sum, m) => sum + m.content.length, 0);
    const promptTokens = estimateTokens(' '.repeat(promptChars));
    const completionTokens = estimateTokens(content);
    const usage = fileEntry?.usage ?? inlineStub?.usage ?? {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    };

    return {
      content,
      latencyMs,
      model: `${test.model} [stub]`,
      usage,
      attempts: 1,
      stubbed: true,
    };
  }

  /**
   * Produces a deterministic offline LLM-as-a-judge evaluation.
   * @param {object} test
   * @param {object} judgeConfig
   */
  async function runJudge(test, judgeConfig) {
    const fileEntry = resolveFileStubEntry(stubMap, test.id);
    const fileJudge = fileEntry?.judge && typeof fileEntry.judge === 'object' ? fileEntry.judge : null;
    const inlineJudge = judgeConfig.stub;

    const error = fileJudge?.error ?? inlineJudge?.error;
    if (error) {
      throw new XaiApiError(String(error), { status: 500, code: 'STUB_JUDGE_ERROR' });
    }

    const score = fileJudge?.score ?? inlineJudge?.score ?? judgeConfig.scale;
    const reason =
      fileJudge?.reason ??
      inlineJudge?.reason ??
      'Stub judge evaluation (offline mode).';
    const latencyMs =
      fileJudge?.latency_ms ??
      fileJudge?.latencyMs ??
      inlineJudge?.latencyMs ??
      15 + (deterministicHash(`${test.id}:judge`) % 20);

    return {
      score,
      scale: judgeConfig.scale,
      threshold: judgeConfig.threshold,
      passed: score >= judgeConfig.threshold,
      reason,
      model: `${judgeConfig.model} [stub]`,
      latencyMs,
      usage: {
        prompt_tokens: 40,
        completion_tokens: 20,
        total_tokens: 60,
      },
      stubbed: true,
    };
  }

  return { runCompletion, runJudge };
}
