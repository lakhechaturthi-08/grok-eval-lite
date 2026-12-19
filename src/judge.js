function extractJsonObject(rawText) {
  const trimmed = rawText.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    // Fall through to fence/brace extraction.
  }

  const fenceMatch = trimmed.match(/```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```/i);
  if (fenceMatch) {
    try {
      return JSON.parse(fenceMatch[1].trim());
    } catch {
      // Fall through to balanced brace scan.
    }
  }

  // Scan for the first balanced JSON object in prose responses.
  const start = trimmed.indexOf('{');
  if (start !== -1) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\' && inString) {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = !inString;
        continue;
      }
      if (!inString) {
        if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          if (depth === 0) {
            const slice = trimmed.slice(start, i + 1);
            return JSON.parse(slice);
          }
        }
      }
    }
  }

  throw new Error(`Judge returned non-JSON output: ${trimmed.slice(0, 140)}`);
}

/**
 * Parses and validates the judge LLM's JSON evaluation response.
 * @param {string} rawText
 * @param {number} scale
 * @returns {{ score: number, reason: string }}
 */
export function parseJudgeResponse(rawText, scale) {
  const parsed = extractJsonObject(rawText);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Judge output must be a JSON object containing "score" and "reason".');
  }

  const numericScore = typeof parsed.score === 'string' ? Number(parsed.score) : parsed.score;
  if (typeof numericScore !== 'number' || !Number.isFinite(numericScore)) {
    throw new Error(`Judge response missing numeric "score" (got ${JSON.stringify(parsed.score)}).`);
  }
  if (numericScore < 0 || numericScore > scale) {
    throw new Error(`Judge score ${numericScore} is outside valid range [0, ${scale}].`);
  }

  const reason =
    typeof parsed.reason === 'string' && parsed.reason.trim().length > 0
      ? parsed.reason.trim()
      : 'No reason provided.';

  return { score: numericScore, reason };
}

/**
 * Builds the evaluation prompt messages for LLM-as-a-judge scoring.
 * @param {object} test
 * @param {object} judgeConfig
 * @param {string} candidateOutput
 */
export function buildJudgeMessages(test, judgeConfig, candidateOutput) {
  const minBound = judgeConfig.scale <= 1 ? 0 : 1;
  const systemContent = [
    'You are an impartial, strict automated evaluator for LLM prompt regression tests.',
    `Score the candidate response against the evaluation criteria on a scale from ${minBound} to ${judgeConfig.scale} (higher is better).`,
    'Respond with ONLY a raw JSON object (no markdown fences, no extra text) matching:',
    `{"score": <number between ${minBound} and ${judgeConfig.scale}>, "reason": "<concise 1-2 sentence explanation>"}`,
  ].join('\n');

  const parts = [];
  if (judgeConfig.includePrompt) {
    const promptSummary = test.messages
      .map((m) => `[${m.role.toUpperCase()}]\n${m.content}`)
      .join('\n\n');
    parts.push(`=== ORIGINAL PROMPT ===\n${promptSummary}`);
  }
  parts.push(`=== EVALUATION CRITERIA ===\n${judgeConfig.criteria}`);
  parts.push(`=== CANDIDATE RESPONSE ===\n${candidateOutput}`);

  return [
    { role: 'system', content: systemContent },
    { role: 'user', content: parts.join('\n\n') },
  ];
}

/**
 * Runs optional LLM-as-a-judge evaluation via either stubProvider or live xAI client.
 * Never throws on judge execution failure; returns a structured failed judge result instead.
 * @param {object} params
 * @param {object} params.test
 * @param {object} params.judgeConfig
 * @param {string} params.candidateOutput
 * @param {object} [params.client]
 * @param {object} [params.stubProvider]
 */
export async function evaluateWithJudge({
  test,
  judgeConfig,
  candidateOutput,
  client,
  stubProvider,
}) {
  try {
    if (stubProvider) {
      return await stubProvider.runJudge(test, judgeConfig);
    }

    const messages = buildJudgeMessages(test, judgeConfig, candidateOutput);
    const response = await client.chatCompletion({
      model: judgeConfig.model,
      messages,
      temperature: judgeConfig.temperature,
      maxTokens: judgeConfig.maxTokens,
      timeoutMs: test.timeoutMs,
      retries: test.retries,
    });

    const { score, reason } = parseJudgeResponse(response.content, judgeConfig.scale);
    return {
      score,
      scale: judgeConfig.scale,
      threshold: judgeConfig.threshold,
      passed: score >= judgeConfig.threshold,
      reason,
      model: response.model,
      latencyMs: response.latencyMs,
      usage: response.usage,
      stubbed: false,
    };
  } catch (err) {
    return {
      score: null,
      scale: judgeConfig.scale,
      threshold: judgeConfig.threshold,
      passed: false,
      error: err.message,
      reason: err.message,
      model: judgeConfig.model,
      latencyMs: 0,
      usage: null,
      stubbed: Boolean(stubProvider),
    };
  }
}
