import { readFile } from 'node:fs/promises';
import path from 'node:path';
import YAML, { YAMLParseError } from 'yaml';

export const DEFAULTS = Object.freeze({
  baseUrl: 'https://api.x.ai/v1',
  model: 'grok-4.7',
  timeoutMs: 30000,
  retries: 1,
  concurrency: 3,
  apiKeyEnv: 'XAI_API_KEY',
  judgeScale: 5,
  judgeThreshold: 4,
  judgeTemperature: 0,
  judgeMaxTokens: 300,
});

const ASSERT_KEY_ALIASES = Object.freeze({
  valid_json: 'valid_json',
  validJson: 'valid_json',
  exact_keys: 'exact_keys',
  exactKeys: 'exact_keys',
  required_keys: 'required_keys',
  requiredKeys: 'required_keys',
  has_keys: 'required_keys',
  hasKeys: 'required_keys',
  regex: 'regex',
  max_latency_ms: 'max_latency_ms',
  maxLatencyMs: 'max_latency_ms',
});

const SUPPORTED_ASSERTIONS = ['valid_json', 'exact_keys', 'required_keys', 'regex', 'max_latency_ms'];

export class ConfigError extends Error {
  /**
   * @param {string} message
   * @param {{ cause?: unknown }} [options]
   */
  constructor(message, options) {
    super(message, options);
    this.name = 'ConfigError';
  }
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Interpolates {{varName}} placeholders using vars when the key exists.
 * Unmatched placeholders are preserved verbatim to avoid breaking JSON/code prompts.
 * @param {string} template
 * @param {Record<string, unknown>} vars
 * @returns {string}
 */
export function interpolateVars(template, vars) {
  if (!vars || typeof template !== 'string') {
    return template;
  }
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (match, key) => {
    if (Object.prototype.hasOwnProperty.call(vars, key) && vars[key] !== undefined && vars[key] !== null) {
      return String(vars[key]);
    }
    return match;
  });
}

/**
 * Parses either raw regex string, /pattern/flags literal, or { pattern, flags }.
 * Validates compilation immediately so invalid patterns fail before API calls.
 * @param {unknown} spec
 * @param {string} testId
 * @returns {{ pattern: string, flags: string, compiled: RegExp }}
 */
export function parseRegexSpec(spec, testId) {
  let pattern;
  let flags = '';

  if (typeof spec === 'string') {
    const literalMatch = spec.match(/^\/((?:\\\/|[^/])+)\/([dgimsuvy]*)$/s);
    if (literalMatch) {
      pattern = literalMatch[1];
      flags = literalMatch[2];
    } else {
      pattern = spec;
    }
  } else if (isPlainObject(spec) && typeof spec.pattern === 'string') {
    pattern = spec.pattern;
    if (spec.flags !== undefined) {
      if (typeof spec.flags !== 'string') {
        throw new ConfigError(`Test "${testId}": regex.flags must be a string.`);
      }
      flags = spec.flags;
    }
  } else {
    throw new ConfigError(
      `Test "${testId}": regex assertion must be a string, /pattern/flags, or { pattern, flags }.`
    );
  }

  try {
    const compiled = new RegExp(pattern, flags);
    return { pattern, flags, compiled };
  } catch (err) {
    throw new ConfigError(`Test "${testId}": invalid regex "${pattern}" (${err.message}).`, { cause: err });
  }
}

function parseKeyArray(value, fieldName, testId) {
  if (!Array.isArray(value)) {
    throw new ConfigError(`Test "${testId}": ${fieldName} must be an array of key strings.`);
  }
  const keys = value.map((item, idx) => {
    if (typeof item !== 'string' || item.length === 0) {
      throw new ConfigError(`Test "${testId}": ${fieldName}[${idx}] must be a non-empty string.`);
    }
    return item;
  });
  return keys;
}

function normalizeAssertionObject(rawAssert, testId) {
  const normalized = [];

  for (const [rawKey, value] of Object.entries(rawAssert)) {
    const canonical = ASSERT_KEY_ALIASES[rawKey];
    if (!canonical) {
      throw new ConfigError(
        `Test "${testId}": unsupported assertion "${rawKey}". Supported assertions: ${SUPPORTED_ASSERTIONS.join(', ')}.`
      );
    }

    if (canonical === 'valid_json') {
      if (value === false || value === undefined || value === null) {
        continue;
      }
      if (value === true || value === 'strict') {
        normalized.push({ type: 'valid_json', mode: 'strict' });
      } else if (value === 'fenced') {
        normalized.push({ type: 'valid_json', mode: 'fenced' });
      } else {
        throw new ConfigError(
          `Test "${testId}": valid_json must be true, false, "strict", or "fenced".`
        );
      }
    } else if (canonical === 'exact_keys' || canonical === 'required_keys') {
      const keys = parseKeyArray(value, rawKey, testId);
      normalized.push({ type: canonical, keys });
    } else if (canonical === 'max_latency_ms') {
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
        throw new ConfigError(`Test "${testId}": max_latency_ms must be a positive number.`);
      }
      normalized.push({ type: 'max_latency_ms', maxLatencyMs: value });
    } else if (canonical === 'regex') {
      const specs = Array.isArray(value) ? value : [value];
      for (const spec of specs) {
        normalized.push({ type: 'regex', ...parseRegexSpec(spec, testId) });
      }
    }
  }

  return normalized;
}

function normalizeAssertionArray(rawList, testId) {
  const normalized = [];

  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i];
    if (!isPlainObject(item) || typeof item.type !== 'string') {
      throw new ConfigError(`Test "${testId}": assert[${i}] must be an object with a "type" field.`);
    }
    const canonical = ASSERT_KEY_ALIASES[item.type];
    if (!canonical) {
      throw new ConfigError(
        `Test "${testId}": unsupported assertion type "${item.type}" at assert[${i}]. Supported: ${SUPPORTED_ASSERTIONS.join(', ')}.`
      );
    }

    if (canonical === 'valid_json') {
      const mode = item.mode ?? 'strict';
      if (mode !== 'strict' && mode !== 'fenced') {
        throw new ConfigError(`Test "${testId}": assert[${i}].mode must be "strict" or "fenced".`);
      }
      normalized.push({ type: 'valid_json', mode });
    } else if (canonical === 'exact_keys' || canonical === 'required_keys') {
      const keys = parseKeyArray(item.keys ?? item.value, `${item.type}.keys`, testId);
      normalized.push({ type: canonical, keys });
    } else if (canonical === 'max_latency_ms') {
      const ms = item.value ?? item.ms ?? item.max_latency_ms;
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) {
        throw new ConfigError(`Test "${testId}": assert[${i}] max_latency_ms requires a positive numeric "value".`);
      }
      normalized.push({ type: 'max_latency_ms', maxLatencyMs: ms });
    } else if (canonical === 'regex') {
      const spec = item.pattern !== undefined ? { pattern: item.pattern, flags: item.flags } : item.value;
      normalized.push({ type: 'regex', ...parseRegexSpec(spec, testId) });
    }
  }

  return normalized;
}

function normalizeAssertions(rawAssert, testId) {
  if (rawAssert === undefined || rawAssert === null) {
    return [];
  }
  if (Array.isArray(rawAssert)) {
    return normalizeAssertionArray(rawAssert, testId);
  }
  if (isPlainObject(rawAssert)) {
    return normalizeAssertionObject(rawAssert, testId);
  }
  throw new ConfigError(`Test "${testId}": "assert" must be an object or an array.`);
}

function normalizeStub(rawStub, testId) {
  if (rawStub === undefined || rawStub === null) {
    return null;
  }
  if (typeof rawStub === 'string') {
    return { content: rawStub, latencyMs: 25 };
  }
  if (!isPlainObject(rawStub)) {
    throw new ConfigError(`Test "${testId}": "stub" must be a string or an object.`);
  }
  if (rawStub.error !== undefined && typeof rawStub.error !== 'string') {
    throw new ConfigError(`Test "${testId}": stub.error must be a string.`);
  }
  if (rawStub.content !== undefined && typeof rawStub.content !== 'string') {
    throw new ConfigError(`Test "${testId}": stub.content must be a string.`);
  }
  const latencyMs = rawStub.latency_ms ?? rawStub.latencyMs ?? 25;
  if (typeof latencyMs !== 'number' || !Number.isFinite(latencyMs) || latencyMs < 0) {
    throw new ConfigError(`Test "${testId}": stub.latency_ms must be a non-negative number.`);
  }
  return {
    content: rawStub.content,
    error: rawStub.error,
    latencyMs,
    usage: isPlainObject(rawStub.usage) ? rawStub.usage : undefined,
  };
}

function normalizeJudgeStub(rawStub, testId) {
  if (rawStub === undefined || rawStub === null) {
    return null;
  }
  if (!isPlainObject(rawStub)) {
    throw new ConfigError(`Test "${testId}": judge.stub must be an object.`);
  }
  if (rawStub.score !== undefined && (typeof rawStub.score !== 'number' || !Number.isFinite(rawStub.score))) {
    throw new ConfigError(`Test "${testId}": judge.stub.score must be a number.`);
  }
  return {
    score: rawStub.score,
    reason: typeof rawStub.reason === 'string' ? rawStub.reason : undefined,
    error: typeof rawStub.error === 'string' ? rawStub.error : undefined,
    latencyMs: typeof rawStub.latency_ms === 'number' ? rawStub.latency_ms : 20,
  };
}

function normalizeJudge(rawJudge, defaultJudge, testModel, vars, testId) {
  if (rawJudge === undefined || rawJudge === null || rawJudge === false) {
    return null;
  }

  let judgeObj;
  if (typeof rawJudge === 'string') {
    judgeObj = { criteria: rawJudge };
  } else if (isPlainObject(rawJudge)) {
    judgeObj = rawJudge;
  } else {
    throw new ConfigError(`Test "${testId}": "judge" must be a criteria string or an object.`);
  }

  const rawCriteria = judgeObj.criteria ?? judgeObj.rubric ?? judgeObj.prompt;
  if (typeof rawCriteria !== 'string' || rawCriteria.trim().length === 0) {
    throw new ConfigError(`Test "${testId}": judge.criteria must be a non-empty string.`);
  }

  const scale = judgeObj.scale ?? defaultJudge.scale ?? DEFAULTS.judgeScale;
  if (typeof scale !== 'number' || !Number.isFinite(scale) || scale <= 0) {
    throw new ConfigError(`Test "${testId}": judge.scale must be a positive number.`);
  }

  const defaultThreshold =
    defaultJudge.threshold !== undefined
      ? defaultJudge.threshold
      : scale === 5
        ? DEFAULTS.judgeThreshold
        : Number((scale * 0.8).toFixed(2));
  const threshold = judgeObj.threshold ?? defaultThreshold;
  if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold < 0 || threshold > scale) {
    throw new ConfigError(`Test "${testId}": judge.threshold (${threshold}) must be between 0 and scale (${scale}).`);
  }

  const temperature = judgeObj.temperature ?? defaultJudge.temperature ?? DEFAULTS.judgeTemperature;
  const maxTokens = judgeObj.max_tokens ?? judgeObj.maxTokens ?? defaultJudge.max_tokens ?? defaultJudge.maxTokens ?? DEFAULTS.judgeMaxTokens;

  return {
    criteria: interpolateVars(rawCriteria.trim(), vars),
    scale,
    threshold,
    model: judgeObj.model ?? defaultJudge.model ?? testModel,
    temperature,
    maxTokens,
    includePrompt: judgeObj.include_prompt ?? judgeObj.includePrompt ?? defaultJudge.include_prompt ?? defaultJudge.includePrompt ?? true,
    skipOnAssertFail:
      judgeObj.skip_on_assert_fail ?? judgeObj.skipOnAssertFail ?? defaultJudge.skip_on_assert_fail ?? defaultJudge.skipOnAssertFail ?? false,
    stub: normalizeJudgeStub(judgeObj.stub, testId),
  };
}

function buildMessages(rawTest, defaultSystem, vars, testId) {
  const systemText = rawTest.system !== undefined ? rawTest.system : defaultSystem;
  if (systemText !== undefined && systemText !== null && typeof systemText !== 'string') {
    throw new ConfigError(`Test "${testId}": "system" must be a string.`);
  }

  if (rawTest.messages !== undefined) {
    if (!Array.isArray(rawTest.messages) || rawTest.messages.length === 0) {
      throw new ConfigError(`Test "${testId}": "messages" must be a non-empty array.`);
    }
    const messages = rawTest.messages.map((msg, idx) => {
      if (!isPlainObject(msg) || typeof msg.role !== 'string' || typeof msg.content !== 'string') {
        throw new ConfigError(`Test "${testId}": messages[${idx}] must have string "role" and "content".`);
      }
      return {
        role: msg.role,
        content: interpolateVars(msg.content, vars),
      };
    });
    if (systemText && messages[0]?.role !== 'system') {
      messages.unshift({ role: 'system', content: interpolateVars(systemText, vars) });
    }
    return messages;
  }

  if (typeof rawTest.prompt !== 'string' || rawTest.prompt.length === 0) {
    throw new ConfigError(`Test "${testId}": must define either a non-empty "prompt" or "messages".`);
  }

  const messages = [];
  if (systemText && systemText.length > 0) {
    messages.push({ role: 'system', content: interpolateVars(systemText, vars) });
  }
  messages.push({ role: 'user', content: interpolateVars(rawTest.prompt, vars) });
  return messages;
}

function validateOptionalPositiveInt(val, name) {
  if (val === undefined) {
    return undefined;
  }
  if (typeof val !== 'number' || !Number.isFinite(val) || val <= 0) {
    throw new ConfigError(`"${name}" must be a positive number.`);
  }
  return val;
}

function validateOptionalNonNegInt(val, name) {
  if (val === undefined) {
    return undefined;
  }
  if (typeof val !== 'number' || !Number.isInteger(val) || val < 0) {
    throw new ConfigError(`"${name}" must be a non-negative integer.`);
  }
  return val;
}

/**
 * Parses and validates an evals.yaml string into a normalized suite object.
 * @param {string} yamlContent
 * @param {object} [options]
 * @param {string} [options.sourcePath]
 * @param {string} [options.modelOverride]
 * @param {string} [options.judgeModelOverride]
 * @param {string} [options.baseUrlOverride]
 * @param {number} [options.timeoutOverride]
 * @param {number} [options.retriesOverride]
 * @returns {object}
 */
export function parseEvalsConfig(yamlContent, options = {}) {
  let doc;
  try {
    doc = YAML.parse(yamlContent);
  } catch (err) {
    if (err instanceof YAMLParseError && err.linePos?.[0]) {
      const { line, col } = err.linePos[0];
      throw new ConfigError(
        `Invalid YAML syntax in ${options.sourcePath ?? 'evals.yaml'} at line ${line}, column ${col}: ${err.message}`,
        { cause: err }
      );
    }
    throw new ConfigError(`Failed to parse YAML: ${err.message}`, { cause: err });
  }

  if (!isPlainObject(doc)) {
    throw new ConfigError('Root of evals.yaml must be a YAML mapping/object.');
  }
  if (!Array.isArray(doc.tests) || doc.tests.length === 0) {
    throw new ConfigError('evals.yaml must contain a non-empty "tests" array.');
  }

  const env = options.env ?? process.env;
  const defaults = isPlainObject(doc.defaults) ? doc.defaults : {};
  const defaultJudge = isPlainObject(defaults.judge) ? defaults.judge : {};
  const suiteVars = isPlainObject(doc.vars) ? doc.vars : {};

  const baseUrl =
    options.baseUrlOverride ||
    env.XAI_BASE_URL ||
    defaults.base_url ||
    defaults.baseUrl ||
    DEFAULTS.baseUrl;

  const suiteModel =
    options.modelOverride ||
    env.XAI_MODEL ||
    defaults.model ||
    DEFAULTS.model;

  const suiteTimeoutMs =
    options.timeoutOverride ??
    validateOptionalPositiveInt(defaults.timeout_ms ?? defaults.timeoutMs, 'defaults.timeout_ms') ??
    DEFAULTS.timeoutMs;

  const suiteRetries =
    options.retriesOverride ??
    validateOptionalNonNegInt(defaults.retries, 'defaults.retries') ??
    DEFAULTS.retries;

  const apiKeyEnv = defaults.api_key_env ?? defaults.apiKeyEnv ?? DEFAULTS.apiKeyEnv;
  if (typeof apiKeyEnv !== 'string' || apiKeyEnv.length === 0) {
    throw new ConfigError('defaults.api_key_env must be a non-empty string.');
  }

  const seenIds = new Set();
  const tests = doc.tests.map((rawTest, index) => {
    if (!isPlainObject(rawTest)) {
      throw new ConfigError(`tests[${index}] must be an object.`);
    }

    const id = rawTest.id !== undefined ? String(rawTest.id).trim() : `test-${index + 1}`;
    if (!id) {
      throw new ConfigError(`tests[${index}].id cannot be empty.`);
    }
    if (seenIds.has(id)) {
      throw new ConfigError(`Duplicate test id "${id}" found in evals.yaml.`);
    }
    seenIds.add(id);

    const testVars = isPlainObject(rawTest.vars) ? { ...suiteVars, ...rawTest.vars } : { ...suiteVars };
    const model = options.modelOverride || rawTest.model || suiteModel;
    const temperature = rawTest.temperature ?? defaults.temperature;
    const maxTokens = rawTest.max_tokens ?? rawTest.maxTokens ?? defaults.max_tokens ?? defaults.maxTokens;
    const timeoutMs =
      options.timeoutOverride ??
      validateOptionalPositiveInt(rawTest.timeout_ms ?? rawTest.timeoutMs, `tests.${id}.timeout_ms`) ??
      suiteTimeoutMs;
    const retries =
      options.retriesOverride ??
      validateOptionalNonNegInt(rawTest.retries, `tests.${id}.retries`) ??
      suiteRetries;

    const messages = buildMessages(rawTest, defaults.system, testVars, id);
    const assertions = normalizeAssertions(rawTest.assert, id);
    const judge = normalizeJudge(
      rawTest.judge,
      {
        ...defaultJudge,
        ...(options.judgeModelOverride ? { model: options.judgeModelOverride } : {}),
      },
      model,
      testVars,
      id
    );
    if (judge && options.judgeModelOverride) {
      judge.model = options.judgeModelOverride;
    }

    return {
      id,
      description: typeof rawTest.description === 'string' ? rawTest.description : '',
      model,
      temperature,
      maxTokens,
      timeoutMs,
      retries,
      messages,
      assertions,
      judge,
      stub: normalizeStub(rawTest.stub, id),
    };
  });

  return {
    name: typeof doc.name === 'string' && doc.name.trim() ? doc.name.trim() : path.basename(options.sourcePath ?? 'evals.yaml'),
    sourcePath: options.sourcePath ?? 'evals.yaml',
    baseUrl: String(baseUrl).replace(/\/+$/, ''),
    apiKeyEnv,
    defaultModel: suiteModel,
    tests,
  };
}

/**
 * Loads and parses evals.yaml from disk.
 * @param {string} filePath
 * @param {object} [options]
 * @returns {Promise<object>}
 */
export async function loadEvalsConfig(filePath, options = {}) {
  const resolvedPath = path.resolve(filePath);
  let raw;
  try {
    raw = await readFile(resolvedPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new ConfigError(`Eval config file not found: ${resolvedPath}`, { cause: err });
    }
    throw new ConfigError(`Unable to read ${resolvedPath}: ${err.message}`, { cause: err });
  }
  return parseEvalsConfig(raw, { ...options, sourcePath: resolvedPath });
}

/**
 * Loads an optional --stub-file (JSON or YAML) mapping test IDs to stub payloads.
 * @param {string} filePath
 * @returns {Promise<Record<string, unknown>>}
 */
export async function loadStubFile(filePath) {
  const resolvedPath = path.resolve(filePath);
  let raw;
  try {
    raw = await readFile(resolvedPath, 'utf8');
  } catch (err) {
    throw new ConfigError(`Unable to read stub file ${resolvedPath}: ${err.message}`, { cause: err });
  }
  let parsed;
  try {
    parsed = YAML.parse(raw);
  } catch (err) {
    throw new ConfigError(`Invalid stub file ${resolvedPath}: ${err.message}`, { cause: err });
  }
  if (!isPlainObject(parsed)) {
    throw new ConfigError(`Stub file ${resolvedPath} must be a mapping of testId -> stub response.`);
  }
  return parsed;
}
