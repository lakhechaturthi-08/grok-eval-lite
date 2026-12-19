import { access, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createXaiClient } from './client.js';
import { ConfigError, DEFAULTS, loadEvalsConfig, loadStubFile } from './config.js';
import { formatJsonReport, formatSummaryTable } from './reporter.js';
import { runSuite } from './runner.js';
import { createStubProvider } from './stub.js';

const STARTER_EVALS_YAML = `version: 1
name: Grok Prompt Regression Suite

defaults:
  model: grok-4.7
  base_url: https://api.x.ai/v1
  temperature: 0
  max_tokens: 400
  timeout_ms: 30000
  judge:
    threshold: 4
    scale: 5

tests:
  - id: json-extraction
    description: Extract structured customer ticket JSON
    system: Return ONLY valid raw JSON with keys name, plan, urgent. Do not wrap in markdown fences.
    prompt: |
      Extract the customer name, plan tier, and urgency boolean from:
      "Hi, I'm Alice Chen on the Enterprise plan and our checkout API is returning 500s."
    stub:
      content: '{"name":"Alice Chen","plan":"Enterprise","urgent":true}'
      latency_ms: 42
    assert:
      valid_json: true
      exact_keys: [name, plan, urgent]
      regex: '"plan"\\s*:\\s*"Enterprise"'
      max_latency_ms: 5000

  - id: concise-policy-reply
    description: Explain refund window accurately without hallucinating
    system: You are a concise customer support agent. Answer in 2 sentences or fewer.
    prompt: "Can I get a refund after 45 days if our policy only allows refunds within 30 days?"
    stub:
      content: "Our standard refund window is 30 days from purchase, so a request after 45 days is outside the eligible period. Please share your order ID if there are extenuating circumstances we can review."
      latency_ms: 55
    assert:
      regex:
        - '30\\s*days'
        - '/refund/i'
      max_latency_ms: 5000
    judge:
      criteria: "Politely informs the user that 45 days is outside the 30-day refund window without making false promises."
      threshold: 4
      stub:
        score: 5
        reason: "Accurately states the 30-day policy and keeps a polite, concise tone."
`;

async function getPackageVersion() {
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
    const raw = await readFile(pkgPath, 'utf8');
    return JSON.parse(raw).version ?? '1.0.0';
  } catch {
    return '1.0.0';
  }
}

export function getHelpText() {
  return `grok-eval-lite - Lightweight prompt regression testing CLI for xAI (Grok)

Usage:
  grok-eval-lite [evals.yaml] [options]

Options:
  -f, --file <path>         Path to evals YAML file (default: evals.yaml)
      --stub                Offline stub mode (no network calls or XAI_API_KEY needed)
      --stub-file <path>    JSON/YAML file mapping test IDs to stub outputs
  -m, --model <model>       Override target model (default: from YAML or ${DEFAULTS.model})
      --judge-model <model> Override LLM-as-a-judge model
      --no-judge            Skip optional LLM-as-a-judge checks
      --base-url <url>      Override xAI API base URL (default: ${DEFAULTS.baseUrl})
      --filter <pattern>    Run only tests matching substring or /regex/flags
  -c, --concurrency <n>     Max concurrent test executions (default: ${DEFAULTS.concurrency})
      --timeout <ms>        Override per-request timeout in ms (default: ${DEFAULTS.timeoutMs})
      --retries <n>         Retry count for 429/5xx errors (default: ${DEFAULTS.retries})
      --json                Print JSON report to stdout instead of summary table
      --report <path>       Write JSON report to a file while printing the summary table
  -v, --verbose             Show full outputs, passing checks, and judge reasoning
      --color               Force ANSI colors
      --no-color            Disable ANSI colors
      --init                Create a starter evals.yaml in the target path
  -h, --help                Show this help message
  -V, --version             Show version

Environment:
  XAI_API_KEY               xAI API bearer token (required unless --stub is set)
  XAI_BASE_URL              Optional override for API base URL
  XAI_MODEL                 Optional override for default model

Exit codes:
  0  All executed tests passed
  1  One or more tests failed
  2  Configuration, CLI usage, or missing API key error
`;
}

function parsePositiveInt(raw, flagName) {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new ConfigError(`${flagName} must be a positive integer (got "${raw}").`);
  }
  return n;
}

function parseNonNegInt(raw, flagName) {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new ConfigError(`${flagName} must be a non-negative integer (got "${raw}").`);
  }
  return n;
}

async function handleInit(targetPath, stdout, stderr) {
  const resolved = path.resolve(targetPath);
  try {
    await access(resolved);
    stderr.write(`Error: ${resolved} already exists. Refusing to overwrite.\n`);
    return 2;
  } catch {
    await writeFile(resolved, STARTER_EVALS_YAML, 'utf8');
    stdout.write(`Created starter eval suite at ${resolved}\n`);
    stdout.write(`Run offline with: grok-eval-lite --stub -f ${targetPath}\n`);
    return 0;
  }
}

/**
 * Executes the grok-eval-lite CLI and returns an exit code (0, 1, or 2).
 * @param {string[]} argv
 * @param {object} [io]
 * @param {NodeJS.WriteStream | { write: Function, isTTY?: boolean }} [io.stdout]
 * @param {NodeJS.WriteStream | { write: Function }} [io.stderr]
 * @param {Record<string, string | undefined>} [io.env]
 * @param {typeof fetch} [io.fetchImpl]
 * @returns {Promise<number>}
 */
export async function runCli(argv, io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const env = io.env ?? process.env;
  const fetchImpl = io.fetchImpl ?? globalThis.fetch;

  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        file: { type: 'string', short: 'f' },
        stub: { type: 'boolean', default: false },
        'stub-file': { type: 'string' },
        model: { type: 'string', short: 'm' },
        'judge-model': { type: 'string' },
        'no-judge': { type: 'boolean', default: false },
        'base-url': { type: 'string' },
        filter: { type: 'string', short: 'k' },
        concurrency: { type: 'string', short: 'c' },
        timeout: { type: 'string' },
        retries: { type: 'string' },
        json: { type: 'boolean', default: false },
        report: { type: 'string' },
        verbose: { type: 'boolean', short: 'v', default: false },
        color: { type: 'boolean', default: false },
        'no-color': { type: 'boolean', default: false },
        init: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', short: 'V', default: false },
      },
    });
  } catch (err) {
    stderr.write(`Error: ${err.message}\nRun "grok-eval-lite --help" for usage.\n`);
    return 2;
  }

  const { values, positionals } = parsed;

  if (values.help) {
    stdout.write(getHelpText());
    return 0;
  }

  if (values.version) {
    const version = await getPackageVersion();
    stdout.write(`${version}\n`);
    return 0;
  }

  const targetFile = values.file ?? positionals[0] ?? 'evals.yaml';

  if (values.init) {
    return handleInit(targetFile, stdout, stderr);
  }

  try {
    const concurrency = parsePositiveInt(values.concurrency, '--concurrency') ?? DEFAULTS.concurrency;
    const timeoutOverride = parsePositiveInt(values.timeout, '--timeout');
    const retriesOverride = parseNonNegInt(values.retries, '--retries');

    const suite = await loadEvalsConfig(targetFile, {
      modelOverride: values.model,
      judgeModelOverride: values['judge-model'],
      baseUrlOverride: values['base-url'],
      timeoutOverride,
      retriesOverride,
      env,
    });

    let stubProvider = null;
    let client = null;

    if (values.stub) {
      const stubMap = values['stub-file'] ? await loadStubFile(values['stub-file']) : {};
      stubProvider = createStubProvider(stubMap);
    } else {
      const apiKey = env[suite.apiKeyEnv];
      if (!apiKey || apiKey.trim().length === 0) {
        stderr.write(
          `Error: ${suite.apiKeyEnv} environment variable is not set.\n` +
            `Set ${suite.apiKeyEnv} to run against ${suite.baseUrl}, or pass --stub for offline mode.\n`
        );
        return 2;
      }
      client = createXaiClient({
        baseUrl: suite.baseUrl,
        apiKey: apiKey.trim(),
        fetchImpl,
      });
    }

    const report = await runSuite(suite, {
      client,
      stubProvider,
      concurrency,
      filter: values.filter,
      skipJudge: values['no-judge'],
    });

    if (values.report) {
      const reportPath = path.resolve(values.report);
      await writeFile(reportPath, `${formatJsonReport(report)}\n`, 'utf8');
    }

    if (values.json) {
      stdout.write(`${formatJsonReport(report)}\n`);
    } else {
      const useColor =
        values['no-color'] || env.NO_COLOR
          ? false
          : values.color
            ? true
            : Boolean(stdout.isTTY);

      stdout.write(
        `${formatSummaryTable(report, { color: useColor, verbose: values.verbose })}\n`
      );
    }

    if (report.total === 0) {
      return 2;
    }
    return report.failed > 0 ? 1 : 0;
  } catch (err) {
    if (err instanceof ConfigError) {
      stderr.write(`Config error: ${err.message}\n`);
      return 2;
    }
    stderr.write(`Error: ${err.message}\n`);
    return 2;
  }
}
