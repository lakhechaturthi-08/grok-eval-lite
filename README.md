# grok-eval-lite

A lightweight Node.js CLI tool for running prompt regression tests defined in a single `evals.yaml` file against xAI's API (`https://api.x.ai/v1`).

## Features

- **Single `evals.yaml` suite** with template `vars`, suite `defaults`, and multi-turn `messages` or single `prompt`
- **Deterministic assertions**:
  - `regex`: string, `/pattern/flags`, `{ pattern, flags }`, or array of patterns
  - `valid_json`: strict `JSON.parse` validation (`true` / `"strict"`) or fenced mode (`"fenced"`)
  - `max_latency_ms`: upper bound on target model response latency (ms)
  - `exact_keys`: exact key-set match on parsed JSON objects (fails on missing or extra keys), plus optional `required_keys` for subset checks
- **Optional LLM-as-a-judge scoring**: rubric evaluation against configurable `scale` and `threshold` (skippable via `--no-judge`)
- **CI-friendly pass/fail summary table**: aligned ASCII table, clear failure diagnostics, `--json` / `--report` artifact output, and deterministic exit codes (`0` pass, `1` test failure, `2` config/CLI/auth error)
- **Offline `--stub` mode**: run and validate suites with zero network calls and no `XAI_API_KEY` required, using inline `stub:` blocks, `--stub-file`, or deterministic synthetic responses

## Requirements

- Node.js `>= 18.0.0` (uses native `fetch` and `node:test`)

## Installation

```bash
npm install
# Optional: link globally so `grok-eval-lite` is on your PATH
npm link
```

## Quick Start

1. Run the included sample suite offline in `--stub` mode:

```bash
npx grok-eval-lite --stub
# or
node ./bin/grok-eval-lite.js --stub
```

2. Or initialize a new starter `evals.yaml`:

```bash
grok-eval-lite --init
```

3. Run live regression tests against xAI's API:

```bash
export XAI_API_KEY="xai-..."
grok-eval-lite evals.yaml
```

On Windows PowerShell:

```powershell
$env:XAI_API_KEY = "xai-..."
node ./bin/grok-eval-lite.js evals.yaml
```

## `evals.yaml` Schema

```yaml
version: 1
name: Support Bot Regression Suite

defaults:
  model: grok-4.7
  base_url: https://api.x.ai/v1
  system: "You are a concise assistant."
  temperature: 0
  max_tokens: 400
  timeout_ms: 30000
  retries: 1
  judge:
    model: grok-4.7
    scale: 5
    threshold: 4

vars:
  company: Acme Cloud

tests:
  - id: json-extraction
    description: Extract structured customer ticket fields
    system: Return ONLY valid raw JSON with keys name, plan, urgent.
    prompt: |
      Extract name, plan, and urgent for {{company}} from:
      "Hi, I'm Alice Chen on Enterprise and checkout is down."
    stub:
      content: '{"name":"Alice Chen","plan":"Enterprise","urgent":true}'
      latency_ms: 38
    assert:
      valid_json: true
      exact_keys: [name, plan, urgent]
      regex: '"plan"\s*:\s*"Enterprise"'
      max_latency_ms: 5000

  - id: refund-policy
    description: Answer refund window accurately
    prompt: "Can I get a refund after 45 days if the policy is 30 days?"
    stub:
      content: "Our refund window is 30 days, so 45 days is outside the eligible period."
      latency_ms: 50
    assert:
      regex:
        - '30\s*days'
        - '/refund/i'
      max_latency_ms: 5000
    judge:
      criteria: "Politely informs the user that 45 days is outside the 30-day window."
      threshold: 4
      stub:
        score: 5
        reason: "Accurate and polite."
```

### Supported Assertions

| Assertion | Form | Behavior |
|---|---|---|
| `valid_json` | `true` \| `"strict"` \| `"fenced"` | Parses output via `JSON.parse`; `"fenced"` strips one optional markdown code fence |
| `exact_keys` | `string[]` | Parses JSON object and enforces exact key set (fails on missing or unexpected keys) |
| `required_keys` | `string[]` | Parses JSON object and ensures all listed keys are present (extra keys allowed) |
| `regex` | `string \| { pattern, flags } \| Array` | Tests output against regex(es); supports `/pattern/flags` literals |
| `max_latency_ms` | `number` | Passes when target API latency (ms) is `<= max_latency_ms` |

Assertions can also be passed as an array of `{ type, ... }` objects when preferred.

## CLI Options

```text
Usage: grok-eval-lite [evals.yaml] [options]

  -f, --file <path>         Path to evals YAML file (default: evals.yaml)
      --stub                Offline stub mode (no network calls or XAI_API_KEY needed)
      --stub-file <path>    JSON/YAML file mapping test IDs to stub outputs
  -m, --model <model>       Override target model
      --judge-model <model> Override LLM-as-a-judge model
      --no-judge            Skip optional LLM-as-a-judge checks
      --base-url <url>      Override xAI API base URL (default: https://api.x.ai/v1)
  -k, --filter <pattern>    Run only tests matching substring or /regex/flags
  -c, --concurrency <n>     Max concurrent tests (default: 3)
      --timeout <ms>        Override per-request timeout in ms (default: 30000)
      --retries <n>         Retry count for 429/5xx errors (default: 1)
      --json                Print JSON report to stdout
      --report <path>       Write JSON report file alongside summary table
  -v, --verbose             Show full outputs, passing checks, and judge reasoning
      --color / --no-color  Force or disable ANSI colors
      --init                Create starter evals.yaml
  -h, --help                Show help
  -V, --version             Show version
```

## CI Pipeline Example (GitHub Actions)

```yaml
- name: Run prompt regression suite (offline stub check)
  run: npx grok-eval-lite --stub --report eval-stub-report.json

- name: Run prompt regression suite against xAI
  env:
    XAI_API_KEY: ${{ secrets.XAI_API_KEY }}
  run: npx grok-eval-lite evals.yaml --report eval-report.json
```

Exit codes:
- `0`: All tests passed
- `1`: One or more tests failed assertions or judge scoring
- `2`: Invalid CLI usage, `evals.yaml` validation error, or missing `XAI_API_KEY`

## Development & Testing

```bash
npm test
```
