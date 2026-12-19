function stripMarkdownFence(text) {
  const trimmed = text.trim();
  const match = trimmed.match(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i);
  if (match) {
    return match[1].trim();
  }
  return trimmed;
}

function tryParseJson(content, mode = 'strict') {
  const candidate = mode === 'fenced' ? stripMarkdownFence(content) : content.trim();
  try {
    return { ok: true, value: JSON.parse(candidate) };
  } catch (err) {
    const trimmed = content.trim();
    const looksFenced = mode === 'strict' && /^```/.test(trimmed);
    const reason = looksFenced
      ? 'Invalid JSON (output appears wrapped in markdown code fences; raw JSON expected)'
      : `Invalid JSON: ${err.message}`;
    return { ok: false, error: reason };
  }
}

function describeJsonType(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function evaluateValidJson(assertion, context) {
  const parsed = tryParseJson(context.content, assertion.mode);
  if (parsed.ok) {
    return {
      type: 'valid_json',
      passed: true,
      message: `Valid JSON (${describeJsonType(parsed.value)})`,
    };
  }
  return {
    type: 'valid_json',
    passed: false,
    message: parsed.error,
  };
}

function evaluateKeyPresence(assertion, context, jsonMode) {
  const parsed = tryParseJson(context.content, jsonMode);
  if (!parsed.ok) {
    return {
      type: assertion.type,
      passed: false,
      message: `${assertion.type} failed — ${parsed.error}`,
    };
  }

  const obj = parsed.value;
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
    return {
      type: assertion.type,
      passed: false,
      message: `Expected JSON object for ${assertion.type}, got ${describeJsonType(obj)}`,
    };
  }

  const expectedSet = new Set(assertion.keys);
  const actualKeys = Object.keys(obj);
  const missing = assertion.keys.filter((k) => !Object.prototype.hasOwnProperty.call(obj, k));
  const extra = assertion.type === 'exact_keys' ? actualKeys.filter((k) => !expectedSet.has(k)) : [];

  if (missing.length === 0 && extra.length === 0) {
    return {
      type: assertion.type,
      passed: true,
      message:
        assertion.type === 'exact_keys'
          ? `Exact keys present (${assertion.keys.length})`
          : `Required keys present (${assertion.keys.length})`,
    };
  }

  const parts = [];
  if (missing.length > 0) {
    parts.push(`missing: [${missing.join(', ')}]`);
  }
  if (extra.length > 0) {
    parts.push(`unexpected extra: [${extra.join(', ')}]`);
  }

  return {
    type: assertion.type,
    passed: false,
    message: `${assertion.type} mismatch (${parts.join('; ')})`,
    details: { missing, extra, actualKeys },
  };
}

function evaluateRegex(assertion, context) {
  const regex = assertion.compiled;
  regex.lastIndex = 0;
  const matched = regex.test(context.content);
  const display = `/${assertion.pattern}/${assertion.flags}`;
  return {
    type: 'regex',
    passed: matched,
    message: matched ? `Matched ${display}` : `Regex ${display} did not match output`,
  };
}

function evaluateMaxLatency(assertion, context) {
  const passed = context.latencyMs <= assertion.maxLatencyMs;
  return {
    type: 'max_latency_ms',
    passed,
    message: passed
      ? `Latency ${context.latencyMs}ms <= ${assertion.maxLatencyMs}ms`
      : `Latency ${context.latencyMs}ms exceeded max ${assertion.maxLatencyMs}ms`,
  };
}

/**
 * Evaluates all deterministic assertions for a single test execution.
 * @param {Array<object>} assertions
 * @param {{ content: string, latencyMs: number }} context
 * @returns {Array<{ type: string, passed: boolean, message: string, details?: object }>}
 */
export function evaluateAssertions(assertions, context) {
  if (!assertions || assertions.length === 0) {
    return [];
  }

  const validJsonSpec = assertions.find((a) => a.type === 'valid_json');
  const jsonMode = validJsonSpec?.mode ?? 'strict';

  return assertions.map((assertion) => {
    switch (assertion.type) {
      case 'valid_json':
        return evaluateValidJson(assertion, context);
      case 'exact_keys':
      case 'required_keys':
        return evaluateKeyPresence(assertion, context, jsonMode);
      case 'regex':
        return evaluateRegex(assertion, context);
      case 'max_latency_ms':
        return evaluateMaxLatency(assertion, context);
      default:
        return {
          type: String(assertion.type),
          passed: false,
          message: `Unknown assertion type: ${assertion.type}`,
        };
    }
  });
}
