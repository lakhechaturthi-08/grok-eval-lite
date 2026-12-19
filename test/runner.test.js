import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createXaiClient } from '../src/client.js';
import { parseEvalsConfig } from '../src/config.js';
import { runSuite } from '../src/runner.js';
import { createStubProvider } from '../src/stub.js';

function startMockXaiServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
        await handler(req, res, body);
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}/v1`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

describe('runSuite integration', () => {
  it('executes live HTTP requests against /v1/chat/completions, retries 429, and runs LLM judge', async () => {
    const requests = [];
    let attemptCount = 0;

    const server = await startMockXaiServer(async (req, res, body) => {
      requests.push({ url: req.url, auth: req.headers.authorization, body });

      if (body.messages[0]?.content?.includes('impartial, strict automated evaluator')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            model: body.model,
            choices: [{ message: { content: '{"score": 5, "reason": "Accurate JSON and tone."}' } }],
            usage: { prompt_tokens: 30, completion_tokens: 15, total_tokens: 45 },
          })
        );
        return;
      }

      if (body.messages.some((m) => m.content.includes('first-slow'))) {
        attemptCount++;
        if (attemptCount === 1) {
          res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0' });
          res.end(JSON.stringify({ error: { message: 'Rate limited' } }));
          return;
        }
        await new Promise((r) => setTimeout(r, 40));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            model: body.model,
            choices: [{ message: { content: '{"ok": true, "id": 1}' } }],
            usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
          })
        );
        return;
      }

      if (body.messages.some((m) => m.content.includes('unauthorized-test'))) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid API key' } }));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          model: body.model,
          choices: [{ message: { content: 'Fast response' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        })
      );
    });

    try {
      const suite = parseEvalsConfig(`
name: Live HTTP Mock Suite
defaults:
  model: grok-4.7
  retries: 1
tests:
  - id: slow-retry-json
    prompt: "first-slow"
    assert:
      valid_json: true
      exact_keys: [ok, id]
      max_latency_ms: 2000
    judge:
      criteria: "Valid JSON payload"
      threshold: 4
  - id: fast-text
    prompt: "second-fast"
    assert:
      regex: "Fast"
  - id: api-error-case
    prompt: "unauthorized-test"
    assert:
      regex: "anything"
`);

      const client = createXaiClient({ baseUrl: server.baseUrl, apiKey: 'test-xai-secret' });
      const report = await runSuite(suite, { client, concurrency: 2 });

      assert.equal(report.mode, 'live');
      assert.equal(report.total, 3);
      assert.equal(report.passed, 2);
      assert.equal(report.failed, 1);

      // Result order must preserve YAML test order despite concurrency.
      assert.deepEqual(
        report.results.map((r) => r.id),
        ['slow-retry-json', 'fast-text', 'api-error-case']
      );

      assert.equal(report.results[0].passed, true);
      assert.equal(report.results[0].judge.score, 5);
      assert.equal(report.results[1].passed, true);
      assert.equal(report.results[2].passed, false);
      assert.match(report.results[2].error, /xAI API 401: Invalid API key/);

      assert.ok(requests.every((r) => r.url === '/v1/chat/completions'));
      assert.ok(requests.every((r) => r.auth === 'Bearer test-xai-secret'));
    } finally {
      await server.close();
    }
  });

  it('supports stub provider with file overrides, auto-generation, and failure simulation', async () => {
    const suite = parseEvalsConfig(`
tests:
  - id: auto-json
    prompt: "Return user"
    assert:
      valid_json: true
      exact_keys: [email, role]
  - id: file-override
    prompt: "Hello"
    assert:
      regex: "from stub file"
  - id: fail-latency
    prompt: "Slow"
    stub:
      content: "ok"
      latency_ms: 9000
    assert:
      max_latency_ms: 1000
  - id: fail-judge
    prompt: "Grade me"
    stub:
      content: "Mediocre"
    judge:
      criteria: "High quality"
      threshold: 4
      stub:
        score: 2
        reason: "Too vague"
`);

    const stubProvider = createStubProvider({
      'file-override': { content: 'Hello from stub file', latency_ms: 12 },
    });

    const report = await runSuite(suite, { stubProvider, concurrency: 2 });
    assert.equal(report.mode, 'stub');
    assert.equal(report.total, 4);
    assert.equal(report.passed, 2);
    assert.equal(report.failed, 2);
    assert.equal(report.results[0].passed, true);
    assert.equal(report.results[1].passed, true);
    assert.equal(report.results[2].passed, false);
    assert.equal(report.results[3].passed, false);
    assert.equal(report.results[3].judge.score, 2);
  });
});
