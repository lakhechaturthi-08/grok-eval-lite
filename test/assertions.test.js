import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateAssertions } from '../src/assertions.js';
import { parseRegexSpec } from '../src/config.js';

describe('evaluateAssertions', () => {
  it('validates strict valid_json and detects markdown code fences', () => {
    const pass = evaluateAssertions([{ type: 'valid_json', mode: 'strict' }], {
      content: '{"ok": true, "count": 2}',
      latencyMs: 10,
    });
    assert.equal(pass[0].passed, true);

    const fencedFail = evaluateAssertions([{ type: 'valid_json', mode: 'strict' }], {
      content: '```json\n{"ok": true}\n```',
      latencyMs: 10,
    });
    assert.equal(fencedFail[0].passed, false);
    assert.match(fencedFail[0].message, /markdown code fences/i);

    const fencedPass = evaluateAssertions([{ type: 'valid_json', mode: 'fenced' }], {
      content: '```json\n{"ok": true}\n```',
      latencyMs: 10,
    });
    assert.equal(fencedPass[0].passed, true);
  });

  it('enforces exact_keys (no missing and no extra keys)', () => {
    const assertion = { type: 'exact_keys', keys: ['name', 'plan', 'urgent'] };

    const exactPass = evaluateAssertions([assertion], {
      content: '{"urgent": false, "name": "Bob", "plan": "Pro"}',
      latencyMs: 10,
    });
    assert.equal(exactPass[0].passed, true);

    const missingFail = evaluateAssertions([assertion], {
      content: '{"name": "Bob", "plan": "Pro"}',
      latencyMs: 10,
    });
    assert.equal(missingFail[0].passed, false);
    assert.match(missingFail[0].message, /missing: \[urgent\]/);

    const extraFail = evaluateAssertions([assertion], {
      content: '{"name": "Bob", "plan": "Pro", "urgent": true, "notes": "extra"}',
      latencyMs: 10,
    });
    assert.equal(extraFail[0].passed, false);
    assert.match(extraFail[0].message, /unexpected extra: \[notes\]/);

    const arrayFail = evaluateAssertions([assertion], {
      content: '["name", "plan", "urgent"]',
      latencyMs: 10,
    });
    assert.equal(arrayFail[0].passed, false);
    assert.match(arrayFail[0].message, /got array/);
  });

  it('inherits valid_json fenced mode for exact_keys and supports required_keys', () => {
    const results = evaluateAssertions(
      [
        { type: 'valid_json', mode: 'fenced' },
        { type: 'exact_keys', keys: ['a', 'b'] },
      ],
      {
        content: '```json\n{"a": 1, "b": 2}\n```',
        latencyMs: 20,
      }
    );
    assert.equal(results[0].passed, true);
    assert.equal(results[1].passed, true);

    const reqPass = evaluateAssertions([{ type: 'required_keys', keys: ['a', 'b'] }], {
      content: '{"a": 1, "b": 2, "c": 3}',
      latencyMs: 20,
    });
    assert.equal(reqPass[0].passed, true);
  });

  it('evaluates regex assertions cleanly including global flag reset', () => {
    const spec = parseRegexSpec('/enterprise/gi', 'regex-test');
    const assertion = { type: 'regex', ...spec };

    const first = evaluateAssertions([assertion], { content: 'Enterprise Tier', latencyMs: 5 });
    const second = evaluateAssertions([assertion], { content: 'Enterprise Tier', latencyMs: 5 });
    assert.equal(first[0].passed, true);
    assert.equal(second[0].passed, true);

    const fail = evaluateAssertions([assertion], { content: 'Starter Tier', latencyMs: 5 });
    assert.equal(fail[0].passed, false);
  });

  it('evaluates max_latency_ms threshold inclusively', () => {
    const assertion = { type: 'max_latency_ms', maxLatencyMs: 500 };

    assert.equal(evaluateAssertions([assertion], { content: 'ok', latencyMs: 500 })[0].passed, true);
    assert.equal(evaluateAssertions([assertion], { content: 'ok', latencyMs: 501 })[0].passed, false);
  });
});
