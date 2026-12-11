/**
 * Deterministic eval harness for structured-output / tool-call reliability.
 * Replays scripted model responses (no network, no API keys) through
 * StructuredOutputGuard and reports pass rates per failure category.
 */
import { StructuredOutputGuard, StructuredOutputError } from './structured_output.js';

/** Fake LLM client that returns scripted responses in order and records requests. */
export class ScriptedLLMClient {
  constructor(responses = []) {
    this.responses = [...responses];
    this.requests = [];
  }

  async complete(request) {
    this.requests.push(request);
    if (this.responses.length === 0) throw new Error('ScriptedLLMClient: no scripted responses left');
    const next = this.responses.shift();
    return typeof next === 'string' ? { content: next } : next;
  }
}

const rate = (n, d) => (d === 0 ? 0 : Number((n / d).toFixed(4)));

/**
 * Runs eval cases. Each case: { id, category, schema?, tools?, responses, expect: { ok, attempts?, code? } }.
 * A case passes when the guard's outcome matches `expect`.
 */
export async function runReliabilityEval(cases, options = {}) {
  const maxAttempts = options.maxAttempts ?? 3;
  const results = [];

  for (const testCase of cases) {
    const client = new ScriptedLLMClient(testCase.responses);
    const guard = new StructuredOutputGuard({ schema: testCase.schema, tools: testCase.tools, maxAttempts });
    const messages = [{ role: 'user', content: testCase.prompt ?? `eval case ${testCase.id}` }];
    let outcome;
    try {
      const res = await guard.run(client, messages);
      outcome = { ok: true, attempts: res.attempts, code: null };
    } catch (err) {
      if (!(err instanceof StructuredOutputError)) throw err;
      outcome = { ok: false, attempts: err.trace.length, code: err.code };
    }
    const { expect } = testCase;
    const mismatches = [];
    if (expect.ok !== undefined && expect.ok !== outcome.ok) mismatches.push(`ok: expected ${expect.ok}, got ${outcome.ok}`);
    if (expect.attempts !== undefined && expect.attempts !== outcome.attempts) mismatches.push(`attempts: expected ${expect.attempts}, got ${outcome.attempts}`);
    if (expect.code !== undefined && expect.code !== outcome.code) mismatches.push(`code: expected ${expect.code}, got ${outcome.code}`);
    results.push({ id: testCase.id, category: testCase.category ?? 'uncategorized', passed: mismatches.length === 0, mismatches, outcome });
  }

  const byCategory = {};
  for (const r of results) {
    const bucket = (byCategory[r.category] ??= { total: 0, passed: 0, passRate: 0 });
    bucket.total += 1;
    bucket.passed += r.passed ? 1 : 0;
    bucket.passRate = rate(bucket.passed, bucket.total);
  }
  const valid = results.filter((r) => r.outcome.ok);
  return {
    maxAttempts,
    total: results.length,
    passed: results.filter((r) => r.passed).length,
    passRate: rate(results.filter((r) => r.passed).length, results.length),
    validOutputRate: rate(valid.length, results.length),
    firstAttemptValidRate: rate(valid.filter((r) => r.outcome.attempts === 1).length, results.length),
    repairedCount: valid.filter((r) => r.outcome.attempts > 1).length,
    byCategory,
    results
  };
}

/** Renders a report as a plain-text summary for CI logs. */
export function formatEvalReport(report) {
  const pct = (x) => `${(x * 100).toFixed(1)}%`;
  const lines = [
    `Structured-output reliability eval (maxAttempts=${report.maxAttempts})`,
    `  cases passed:        ${report.passed}/${report.total} (${pct(report.passRate)})`,
    `  valid output rate:   ${pct(report.validOutputRate)} (first attempt ${pct(report.firstAttemptValidRate)}, repaired ${report.repairedCount})`
  ];
  for (const [category, b] of Object.entries(report.byCategory)) {
    lines.push(`  ${category.padEnd(20)} ${b.passed}/${b.total}`);
  }
  for (const r of report.results.filter((x) => !x.passed)) lines.push(`  FAIL ${r.id}: ${r.mismatches.join('; ')}`);
  return lines.join('\n');
}
