import { performance } from 'node:perf_hooks';
import { evaluateAssertions } from './assertions.js';
import { evaluateWithJudge } from './judge.js';

function compileFilter(filter) {
  if (!filter) {
    return null;
  }
  const literalMatch = filter.match(/^\/((?:\\\/|[^/])+)\/([dgimsuvy]*)$/);
  if (literalMatch) {
    return new RegExp(literalMatch[1], literalMatch[2]);
  }
  const lower = filter.toLowerCase();
  return {
    test(text) {
      return text.toLowerCase().includes(lower);
    },
  };
}

function addUsage(totals, usage) {
  if (!usage || typeof usage !== 'object') {
    return;
  }
  if (typeof usage.prompt_tokens === 'number') {
    totals.promptTokens += usage.prompt_tokens;
  }
  if (typeof usage.completion_tokens === 'number') {
    totals.completionTokens += usage.completion_tokens;
  }
  if (typeof usage.total_tokens === 'number') {
    totals.totalTokens += usage.total_tokens;
  } else if (typeof usage.prompt_tokens === 'number' || typeof usage.completion_tokens === 'number') {
    totals.totalTokens += (usage.prompt_tokens ?? 0) + (usage.completion_tokens ?? 0);
  }
}

async function runSingleTest(test, { client, stubProvider, skipJudge }) {
  const tokenTotals = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };

  let completion;
  try {
    if (stubProvider) {
      completion = await stubProvider.runCompletion(test);
    } else {
      completion = await client.chatCompletion({
        model: test.model,
        messages: test.messages,
        temperature: test.temperature,
        maxTokens: test.maxTokens,
        timeoutMs: test.timeoutMs,
        retries: test.retries,
      });
    }
  } catch (err) {
    return {
      id: test.id,
      description: test.description,
      model: stubProvider ? `${test.model} [stub]` : test.model,
      passed: false,
      error: err.message,
      output: null,
      latencyMs: 0,
      assertions: [],
      judge: null,
      usage: tokenTotals,
    };
  }

  addUsage(tokenTotals, completion.usage);

  const assertions = evaluateAssertions(test.assertions, {
    content: completion.content,
    latencyMs: completion.latencyMs,
  });
  const assertionsPassed = assertions.every((a) => a.passed);

  let judge = null;
  if (!skipJudge && test.judge) {
    if (test.judge.skipOnAssertFail && !assertionsPassed) {
      judge = {
        skipped: true,
        passed: false,
        score: null,
        scale: test.judge.scale,
        threshold: test.judge.threshold,
        reason: 'Skipped because deterministic assertions failed.',
        model: test.judge.model,
        latencyMs: 0,
      };
    } else {
      judge = await evaluateWithJudge({
        test,
        judgeConfig: test.judge,
        candidateOutput: completion.content,
        client,
        stubProvider,
      });
      addUsage(tokenTotals, judge.usage);
    }
  }

  const judgePassed = judge ? Boolean(judge.passed) : true;
  return {
    id: test.id,
    description: test.description,
    model: completion.model,
    passed: assertionsPassed && judgePassed,
    error: null,
    output: completion.content,
    messages: test.messages,
    latencyMs: completion.latencyMs,
    assertions,
    judge,
    usage: tokenTotals,
  };
}

/**
 * Executes all matching regression tests in the suite with bounded concurrency.
 * @param {object} suite - Normalized suite object from parseEvalsConfig/loadEvalsConfig
 * @param {object} [options]
 * @param {object} [options.client]
 * @param {object} [options.stubProvider]
 * @param {number} [options.concurrency=3]
 * @param {string} [options.filter]
 * @param {boolean} [options.skipJudge=false]
 */
export async function runSuite(suite, options = {}) {
  const {
    client = null,
    stubProvider = null,
    concurrency = 3,
    filter,
    skipJudge = false,
  } = options;

  if (!stubProvider && !client) {
    throw new Error('runSuite requires either a live xAI client or a stubProvider.');
  }

  const matcher = compileFilter(filter);
  const selectedTests = matcher
    ? suite.tests.filter((t) => matcher.test(`${t.id} ${t.description}`))
    : suite.tests;

  const startedAt = performance.now();
  const results = new Array(selectedTests.length);
  const workerCount = Math.max(1, Math.min(concurrency, selectedTests.length || 1));
  let cursor = 0;

  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= selectedTests.length) {
        return;
      }
      results[idx] = await runSingleTest(selectedTests[idx], {
        client,
        stubProvider,
        skipJudge,
      });
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  const durationMs = Math.max(1, Math.round(performance.now() - startedAt));
  const passedCount = results.filter((r) => r.passed).length;
  const failedCount = results.length - passedCount;
  const tokens = results.reduce(
    (acc, r) => {
      acc.prompt += r.usage?.promptTokens ?? 0;
      acc.completion += r.usage?.completionTokens ?? 0;
      acc.total += r.usage?.totalTokens ?? 0;
      return acc;
    },
    { prompt: 0, completion: 0, total: 0 }
  );

  return {
    suiteName: suite.name,
    sourcePath: suite.sourcePath,
    mode: stubProvider ? 'stub' : 'live',
    baseUrl: stubProvider ? 'offline://stub' : suite.baseUrl,
    timestamp: new Date().toISOString(),
    durationMs,
    total: results.length,
    passed: passedCount,
    failed: failedCount,
    tokens,
    results,
  };
}
