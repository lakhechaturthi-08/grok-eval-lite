import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigError, parseEvalsConfig, parseRegexSpec } from '../src/config.js';

describe('parseEvalsConfig', () => {
  it('parses defaults, vars interpolation, array assertions, and judge shorthand', () => {
    const yaml = `
name: Sample Suite
vars:
  company: Acme
  plan: Pro
defaults:
  model: grok-4.7
  system: "Assistant for {{company}}"
  temperature: 0.2
  judge:
    threshold: 4
tests:
  - id: greeting
    vars:
      plan: Enterprise
    prompt: "Greet {{company}} on {{plan}} and keep {{unmatched}}"
    assert:
      - type: regex
        pattern: "Enterprise"
        flags: i
      - type: max_latency_ms
        value: 2500
    judge: "Polite and mentions {{company}}"
`;
    const suite = parseEvalsConfig(yaml, { env: {} });
    assert.equal(suite.name, 'Sample Suite');
    assert.equal(suite.baseUrl, 'https://api.x.ai/v1');
    assert.equal(suite.tests.length, 1);

    const t = suite.tests[0];
    assert.equal(t.id, 'greeting');
    assert.equal(t.model, 'grok-4.7');
    assert.deepEqual(t.messages, [
      { role: 'system', content: 'Assistant for Acme' },
      { role: 'user', content: 'Greet Acme on Enterprise and keep {{unmatched}}' },
    ]);
    assert.equal(t.assertions.length, 2);
    assert.equal(t.assertions[0].type, 'regex');
    assert.equal(t.assertions[1].maxLatencyMs, 2500);
    assert.equal(t.judge.criteria, 'Polite and mentions Acme');
    assert.equal(t.judge.threshold, 4);
    assert.equal(t.judge.scale, 5);
  });

  it('preserves URL paths in regex strings without treating trailing letters as flags', () => {
    const spec = parseRegexSpec('/api/v1/g', 'url-test');
    assert.equal(spec.pattern, '/api/v1/g');
    assert.equal(spec.flags, '');

    const literal = parseRegexSpec('/hello\\s+world/i', 'literal-test');
    assert.equal(literal.pattern, 'hello\\s+world');
    assert.equal(literal.flags, 'i');
  });

  it('rejects duplicate IDs, unknown assertion keys, and invalid regexes', () => {
    assert.throws(
      () =>
        parseEvalsConfig(`
tests:
  - id: dup
    prompt: hi
  - id: dup
    prompt: hello
`),
      (err) => err instanceof ConfigError && /Duplicate test id "dup"/.test(err.message)
    );

    assert.throws(
      () =>
        parseEvalsConfig(`
tests:
  - id: bad-assert
    prompt: hi
    assert:
      unknown_check: true
`),
      (err) => err instanceof ConfigError && /unsupported assertion "unknown_check"/i.test(err.message)
    );

    assert.throws(
      () =>
        parseEvalsConfig(`
tests:
  - id: bad-regex
    prompt: hi
    assert:
      regex: "[unclosed"
`),
      (err) => err instanceof ConfigError && /invalid regex/i.test(err.message)
    );
  });

  it('rejects invalid YAML syntax with line and column context', () => {
    assert.throws(
      () => parseEvalsConfig('tests:\n  - id: broken\n    prompt: [unterminated\n'),
      (err) => err instanceof ConfigError && /line \d+, column \d+/.test(err.message)
    );
  });

  it('rejects out-of-range judge threshold', () => {
    assert.throws(
      () =>
        parseEvalsConfig(`
tests:
  - id: bad-judge
    prompt: hi
    judge:
      criteria: check
      scale: 5
      threshold: 7
`),
      (err) => err instanceof ConfigError && /threshold/.test(err.message)
    );
  });
});
