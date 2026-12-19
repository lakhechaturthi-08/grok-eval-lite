import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildJudgeMessages, evaluateWithJudge, parseJudgeResponse } from '../src/judge.js';

describe('judge evaluator', () => {
  it('parses raw, fenced, and prose-embedded JSON judge responses', () => {
    assert.deepEqual(parseJudgeResponse('{"score": 5, "reason": "Perfect"}', 5), {
      score: 5,
      reason: 'Perfect',
    });

    assert.deepEqual(
      parseJudgeResponse('```json\n{"score": "4", "reason": "Clear"}\n```', 5),
      { score: 4, reason: 'Clear' }
    );

    assert.deepEqual(
      parseJudgeResponse('Evaluation:\n{"score": 3.5, "reason": "Partially correct {with braces}."}\nDone.', 5),
      { score: 3.5, reason: 'Partially correct {with braces}.' }
    );
  });

  it('rejects out-of-range scores and unparseable responses', () => {
    assert.throws(() => parseJudgeResponse('{"score": 6, "reason": "Too high"}', 5), /outside valid range/);
    assert.throws(() => parseJudgeResponse('Not JSON at all', 5), /non-JSON output/);
  });

  it('respects includePrompt option in buildJudgeMessages', () => {
    const test = {
      id: 't1',
      messages: [{ role: 'user', content: 'Say hi' }],
    };
    const withPrompt = buildJudgeMessages(
      test,
      { criteria: 'Be polite', scale: 5, includePrompt: true },
      'Hello!'
    );
    assert.match(withPrompt[1].content, /ORIGINAL PROMPT/);

    const withoutPrompt = buildJudgeMessages(
      test,
      { criteria: 'Be polite', scale: 5, includePrompt: false },
      'Hello!'
    );
    assert.doesNotMatch(withoutPrompt[1].content, /ORIGINAL PROMPT/);
  });

  it('evaluates threshold pass/fail and degrades gracefully on judge errors', async () => {
    const test = { id: 't1', messages: [{ role: 'user', content: 'Hi' }], timeoutMs: 5000, retries: 0 };
    const judgeConfig = {
      criteria: 'Accuracy',
      scale: 5,
      threshold: 4,
      model: 'grok-4.7',
      temperature: 0,
      maxTokens: 200,
      includePrompt: true,
    };

    const failResult = await evaluateWithJudge({
      test,
      judgeConfig,
      candidateOutput: 'Bad answer',
      client: {
        async chatCompletion() {
          return {
            content: '{"score": 2, "reason": "Missed key requirement."}',
            latencyMs: 30,
            model: 'grok-4.7',
            usage: { prompt_tokens: 10, completion_tokens: 12, total_tokens: 22 },
          };
        },
      },
    });
    assert.equal(failResult.passed, false);
    assert.equal(failResult.score, 2);

    const errorResult = await evaluateWithJudge({
      test,
      judgeConfig,
      candidateOutput: 'Anything',
      client: {
        async chatCompletion() {
          throw new Error('Upstream 503');
        },
      },
    });
    assert.equal(errorResult.passed, false);
    assert.equal(errorResult.score, null);
    assert.match(errorResult.error, /Upstream 503/);
  });
});
