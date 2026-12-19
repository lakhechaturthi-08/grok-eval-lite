const ANSI_REGEX = /\x1B\[[0-9;]*m/g;

function stripAnsi(str) {
  return String(str).replace(ANSI_REGEX, '');
}

function visibleLength(str) {
  return stripAnsi(str).length;
}

function truncate(str, maxLen) {
  const s = String(str);
  if (s.length <= maxLen) return s;
  if (maxLen <= 3) return s.slice(0, maxLen);
  return `${s.slice(0, maxLen - 3)}...`;
}

function padRight(str, width) {
  const len = visibleLength(str);
  return len >= width ? str : str + ' '.repeat(width - len);
}

function padLeft(str, width) {
  const len = visibleLength(str);
  return len >= width ? str : ' '.repeat(width - len) + str;
}

function makeColorizer(useColor) {
  const wrap = (code) => (text) => (useColor ? `\x1b[${code}m${text}\x1b[0m` : String(text));
  return {
    bold: wrap('1'),
    dim: wrap('2'),
    red: wrap('31'),
    green: wrap('32'),
    yellow: wrap('33'),
    cyan: wrap('36'),
  };
}

function formatChecksSummary(result) {
  if (result.error) {
    return 'API ERROR';
  }
  const total = result.assertions.length;
  if (total === 0) {
    return '0/0';
  }
  const passed = result.assertions.filter((a) => a.passed).length;
  if (passed === total) {
    return `${passed}/${total}`;
  }
  const failedTypes = result.assertions
    .filter((a) => !a.passed)
    .map((a) => a.type);
  const uniqueFailed = [...new Set(failedTypes)].join(',');
  return truncate(`${passed}/${total} (${uniqueFailed})`, 28);
}

function formatJudgeSummary(result) {
  if (!result.judge) {
    return '-';
  }
  const j = result.judge;
  if (j.skipped) {
    return 'SKIP';
  }
  if (j.error || j.score === null) {
    return 'ERROR';
  }
  const cmp = j.passed ? `>=${j.threshold}` : `<${j.threshold}`;
  return `${j.score}/${j.scale} (${cmp})`;
}

function formatOneLinePreview(text, maxLen = 220) {
  if (text === null || text === undefined) {
    return '<no output>';
  }
  const collapsed = String(text).replace(/\s+/g, ' ').trim();
  return truncate(collapsed, maxLen);
}

/**
 * Formats the test suite run as a CI-friendly pass/fail summary table + diagnostics.
 * @param {object} report - Output from runSuite()
 * @param {object} [options]
 * @param {boolean} [options.color=false]
 * @param {boolean} [options.verbose=false]
 * @returns {string}
 */
export function formatSummaryTable(report, options = {}) {
  const { color = false, verbose = false } = options;
  const c = makeColorizer(color);
  const lines = [];

  const modeBadge =
    report.mode === 'stub'
      ? c.yellow('[STUB MODE - offline, no API calls]')
      : c.cyan(`[LIVE - ${report.baseUrl}]`);

  lines.push(`${c.bold('grok-eval-lite')} | ${c.bold(report.suiteName)} | ${modeBadge}`);
  lines.push('');

  if (report.results.length === 0) {
    lines.push(c.yellow('No tests matched the provided filter.'));
    return lines.join('\n');
  }

  const columns = [
    { header: 'Status', align: 'left', minWidth: 6 },
    { header: 'Test ID', align: 'left', minWidth: 10 },
    { header: 'Model', align: 'left', minWidth: 8 },
    { header: 'Latency', align: 'right', minWidth: 7 },
    { header: 'Checks', align: 'left', minWidth: 8 },
    { header: 'Judge', align: 'left', minWidth: 9 },
  ];

  const rows = report.results.map((r) => {
    const statusPlain = r.passed ? 'PASS' : 'FAIL';
    const statusStyled = r.passed ? c.green(c.bold(statusPlain)) : c.red(c.bold(statusPlain));
    const latencyStr = r.error ? '-' : `${r.latencyMs}ms`;
    const checksStr = formatChecksSummary(r);
    const judgeStr = formatJudgeSummary(r);

    const styledChecks =
      r.error || (r.assertions.length > 0 && r.assertions.some((a) => !a.passed))
        ? c.red(checksStr)
        : checksStr;
    const styledJudge =
      r.judge && !r.judge.skipped && !r.judge.passed
        ? c.red(judgeStr)
        : r.judge && r.judge.passed
          ? c.green(judgeStr)
          : judgeStr;

    return [
      statusStyled,
      truncate(r.id, 30),
      truncate(r.model, 24),
      latencyStr,
      styledChecks,
      styledJudge,
    ];
  });

  const widths = columns.map((col, idx) => {
    const cellMax = Math.max(...rows.map((row) => visibleLength(row[idx])));
    return Math.max(col.minWidth, col.header.length, cellMax);
  });

  const border = `+${widths.map((w) => '-'.repeat(w + 2)).join('+')}+`;
  const renderRow = (cells) =>
    `| ${cells
      .map((cell, idx) =>
        columns[idx].align === 'right' ? padLeft(cell, widths[idx]) : padRight(cell, widths[idx])
      )
      .join(' | ')} |`;

  lines.push(border);
  lines.push(renderRow(columns.map((col) => c.bold(col.header))));
  lines.push(border);
  for (const row of rows) {
    lines.push(renderRow(row));
  }
  lines.push(border);

  const detailItems = verbose ? report.results : report.results.filter((r) => !r.passed);
  if (detailItems.length > 0) {
    lines.push('');
    lines.push(c.bold(verbose ? 'Details:' : 'Failures:'));

    for (const r of detailItems) {
      const tag = r.passed ? c.green('[PASS]') : c.red('[FAIL]');
      const desc = r.description ? c.dim(` - ${r.description}`) : '';
      lines.push(`  ${tag} ${c.bold(r.id)}${desc}`);

      if (r.error) {
        lines.push(`    ${c.red('Error:')} ${r.error}`);
      } else {
        const assertionsToShow = verbose ? r.assertions : r.assertions.filter((a) => !a.passed);
        for (const a of assertionsToShow) {
          const mark = a.passed ? c.green('[ok]') : c.red('[x]');
          lines.push(`    ${mark} ${a.type}: ${a.message}`);
        }
        if (r.judge) {
          const j = r.judge;
          const mark = j.passed ? c.green('[ok]') : c.red('[x]');
          const scoreLabel = j.score !== null ? `${j.score}/${j.scale} (threshold ${j.threshold})` : 'error';
          lines.push(`    ${mark} judge [${scoreLabel}]: ${j.reason}`);
        }
        if (verbose) {
          lines.push(`    ${c.dim('Output:')} ${String(r.output ?? '').trim()}`);
        } else if (!r.passed) {
          lines.push(`    ${c.dim('Output:')} ${formatOneLinePreview(r.output)}`);
        }
      }
    }
  }

  lines.push('');
  const passPart = report.passed > 0 ? c.green(`${report.passed} passed`) : `${report.passed} passed`;
  const failPart = report.failed > 0 ? c.red(`${report.failed} failed`) : `${report.failed} failed`;
  const tokenPart =
    report.tokens.total > 0
      ? ` | Tokens: ${report.tokens.total} (${report.tokens.prompt} in / ${report.tokens.completion} out)`
      : '';
  lines.push(
    `${c.bold('Summary:')} ${passPart}, ${failPart}, ${report.total} total | Duration: ${report.durationMs}ms${tokenPart}`
  );

  return lines.join('\n');
}

/**
 * Formats the run result as deterministic CI JSON.
 * @param {object} report
 * @returns {string}
 */
export function formatJsonReport(report) {
  const clean = {
    suiteName: report.suiteName,
    sourcePath: report.sourcePath,
    mode: report.mode,
    baseUrl: report.baseUrl,
    timestamp: report.timestamp,
    durationMs: report.durationMs,
    total: report.total,
    passed: report.passed,
    failed: report.failed,
    tokens: report.tokens,
    results: report.results.map((r) => ({
      id: r.id,
      description: r.description,
      model: r.model,
      passed: r.passed,
      error: r.error,
      latencyMs: r.latencyMs,
      output: r.output,
      assertions: r.assertions,
      judge: r.judge,
      usage: r.usage,
    })),
  };
  return JSON.stringify(clean, null, 2);
}
