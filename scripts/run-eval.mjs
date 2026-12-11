#!/usr/bin/env node
// Runs the structured-output reliability eval with and without the repair loop.
import { runReliabilityEval, formatEvalReport } from '../src/reliability_eval.js';
import { structuredOutputCases } from '../evals/structured_output.cases.mjs';

const baseline = await runReliabilityEval(structuredOutputCases, { maxAttempts: 1 });
const guarded = await runReliabilityEval(structuredOutputCases, { maxAttempts: 3 });

console.log(`Baseline (no repair): valid output rate ${(baseline.validOutputRate * 100).toFixed(1)}%`);
console.log(formatEvalReport(guarded));
process.exitCode = guarded.passed === guarded.total ? 0 : 1;
