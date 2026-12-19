import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { runCli } from '../src/cli.js';

const execFileAsync = promisify(execFile);

function createBufferStream(isTTY = false) {
  let buffer = '';
  return {
    isTTY,
    write(chunk) {
      buffer += String(chunk);
    },
    text() {
      return buffer;
    },
  };
}

describe('CLI integration', () => {
  it('prints help and version cleanly', async () => {
    const out1 = createBufferStream();
    const err1 = createBufferStream();
    const code1 = await runCli(['--help'], { stdout: out1, stderr: err1 });
    assert.equal(code1, 0);
    assert.match(out1.text(), /grok-eval-lite/);
    assert.match(out1.text(), /--stub/);

    const out2 = createBufferStream();
    const code2 = await runCli(['--version'], { stdout: out2, stderr: createBufferStream() });
    assert.equal(code2, 0);
    assert.match(out2.text().trim(), /^\d+\.\d+\.\d+$/);
  });

  it('returns exit code 2 when XAI_API_KEY is missing in live mode', async () => {
    const out = createBufferStream();
    const err = createBufferStream();
    const code = await runCli(['-f', 'evals.yaml'], { stdout: out, stderr: err, env: {} });
    assert.equal(code, 2);
    assert.match(err.text(), /XAI_API_KEY/);
  });

  it('runs --stub against evals.yaml, supports --json, --report, --filter, and --no-judge', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'grok-eval-cli-'));
    try {
      const reportPath = path.join(tmpDir, 'report.json');
      const out = createBufferStream();
      const err = createBufferStream();

      const code = await runCli(
        ['evals.yaml', '--stub', '--no-judge', '--filter', 'json', '--report', reportPath],
        { stdout: out, stderr: err, env: {} }
      );
      assert.equal(code, 0);
      assert.equal(err.text(), '');
      assert.match(out.text(), /\|\s*PASS\s*\|\s*json-extraction\s*\|/);
      assert.match(out.text(), /Summary: 1 passed, 0 failed, 1 total/);

      const writtenReport = JSON.parse(await readFile(reportPath, 'utf8'));
      assert.equal(writtenReport.mode, 'stub');
      assert.equal(writtenReport.total, 1);
      assert.equal(writtenReport.results[0].judge, null);

      const jsonOut = createBufferStream();
      const jsonCode = await runCli(['evals.yaml', '--stub', '--json'], {
        stdout: jsonOut,
        stderr: createBufferStream(),
        env: {},
      });
      assert.equal(jsonCode, 0);
      const parsedJson = JSON.parse(jsonOut.text());
      assert.equal(parsedJson.total, 4);
      assert.equal(parsedJson.passed, 4);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('returns exit code 1 with failure table details on assertion failure', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'grok-eval-fail-'));
    try {
      const evalPath = path.join(tmpDir, 'fail-evals.yaml');
      await writeFile(
        evalPath,
        `name: Failing Regression Suite
tests:
  - id: bad-json
    prompt: "Return JSON"
    stub:
      content: '{"name":"Alice","extra":"unexpected"}'
      latency_ms: 15
    assert:
      valid_json: true
      exact_keys: [name, plan]
`,
        'utf8'
      );

      const out = createBufferStream();
      const err = createBufferStream();
      const code = await runCli(['-f', evalPath, '--stub'], { stdout: out, stderr: err, env: {} });
      assert.equal(code, 1);
      assert.match(out.text(), /\|\s*FAIL\s*\|\s*bad-json\s*\|/);
      assert.match(out.text(), /Failures:/);
      assert.match(out.text(), /missing: \[plan\]/);
      assert.match(out.text(), /unexpected extra: \[extra\]/);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports --init without overwriting existing files and runs live mode via XAI_BASE_URL', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'grok-eval-init-'));
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          model: 'grok-4.7',
          choices: [{ message: { content: '{"name":"Alice Chen","plan":"Enterprise","urgent":true}' } }],
        })
      );
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      const initFile = path.join(tmpDir, 'starter.yaml');
      const out1 = createBufferStream();
      const err1 = createBufferStream();
      assert.equal(await runCli(['--init', '-f', initFile], { stdout: out1, stderr: err1 }), 0);

      // Second --init on existing file refuses overwrite with exit code 2.
      const err2 = createBufferStream();
      assert.equal(await runCli(['--init', '-f', initFile], { stdout: createBufferStream(), stderr: err2 }), 2);
      assert.match(err2.text(), /already exists/);

      // Live run against local mock server via XAI_BASE_URL & --no-judge.
      const { port } = server.address();
      const outLive = createBufferStream();
      const errLive = createBufferStream();
      const codeLive = await runCli(['-f', initFile, '--filter', 'json-extraction', '--no-judge'], {
        stdout: outLive,
        stderr: errLive,
        env: {
          XAI_API_KEY: 'test-key',
          XAI_BASE_URL: `http://127.0.0.1:${port}/v1`,
        },
      });
      assert.equal(errLive.text(), '');
      assert.equal(codeLive, 0);
      assert.match(outLive.text(), /\[LIVE - http:\/\/127\.0\.0\.1:\d+\/v1\]/);
      assert.match(outLive.text(), /\|\s*PASS\s*\|\s*json-extraction\s*\|/);

      // Full stub run over the generated starter.yaml verifies all tests inside STARTER_EVALS_YAML.
      const outStubStarter = createBufferStream();
      const errStubStarter = createBufferStream();
      assert.equal(await runCli(['-f', initFile, '--stub'], { stdout: outStubStarter, stderr: errStubStarter }), 0);
      assert.equal(errStubStarter.text(), '');
      assert.match(outStubStarter.text(), /Summary: 2 passed, 0 failed, 2 total/);
    } finally {
      await new Promise((r) => server.close(r));
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('executes bin/grok-eval-lite.js as a real subprocess in --stub mode', async () => {
    const binPath = path.resolve('bin/grok-eval-lite.js');
    const { stdout, stderr } = await execFileAsync(process.execPath, [binPath, '--stub']);
    assert.equal(stderr, '');
    assert.match(stdout, /\[STUB MODE - offline, no API calls\]/);
    assert.match(stdout, /Summary: 4 passed, 0 failed, 4 total/);
  });
});
