import test from 'node:test';
import assert from 'node:assert/strict';
import {
  StructuredOutputGuard,
  StructuredOutputError,
  ToolRegistry,
  validateSchema,
  parseModelJson,
  ScriptedLLMClient,
  runReliabilityEval,
  formatEvalReport
} from '../src/index.js';
import { structuredOutputCases } from '../evals/structured_output.cases.mjs';

const schema = {
  type: 'object',
  required: ['answer', 'confidence'],
  additionalProperties: false,
  properties: {
    answer: { type: 'string' },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    sources: { type: 'array', items: { type: 'integer' } }
  }
};

test('validateSchema reports nested paths for type, enum, range and extra-property errors', () => {
  const errors = validateSchema({ answer: 1, confidence: 2, sources: [1, 'x'], extra: true }, schema);
  assert.deepEqual(errors.map((e) => e.path).sort(), ['$.answer', '$.confidence', '$.extra', '$.sources[1]']);
  assert.deepEqual(validateSchema({ answer: 'ok', confidence: 0.4 }, schema), []);
  assert.equal(validateSchema(3, { type: 'integer' }).length, 0);
  assert.equal(validateSchema(3.5, { type: 'integer' }).length, 1);
  assert.equal(validateSchema(null, { type: ['string', 'null'] }).length, 0);
});

test('parseModelJson handles fences, surrounding prose, braces inside strings, and garbage', () => {
  assert.deepEqual(parseModelJson('```json\n{"a":1}\n```').value, { a: 1 });
  assert.deepEqual(parseModelJson('Result: {"a":"}{"} done').value, { a: '}{' });
  assert.deepEqual(parseModelJson('[1,2]').value, [1, 2]);
  assert.equal(parseModelJson('').ok, false);
  assert.equal(parseModelJson('no json here').ok, false);
  assert.equal(parseModelJson('{"a":1,}').ok, false);
});

test('StructuredOutputGuard returns valid output on first attempt without repair', async () => {
  const client = new ScriptedLLMClient(['{"answer":"42","confidence":0.9}']);
  const res = await new StructuredOutputGuard({ schema }).run(client, [{ role: 'user', content: 'q' }]);
  assert.deepEqual(res.value, { answer: '42', confidence: 0.9 });
  assert.equal(res.attempts, 1);
  assert.equal(res.repaired, false);
});

test('StructuredOutputGuard feeds validation errors back to the model and repairs', async () => {
  const client = new ScriptedLLMClient(['{"answer":"42","confidence":"high"}', '{"answer":"42","confidence":0.8}']);
  const attempts = [];
  const guard = new StructuredOutputGuard({ schema, onAttempt: (a) => attempts.push(a) });
  const callerMessages = [{ role: 'user', content: 'q' }];
  const res = await guard.run(client, callerMessages);

  assert.equal(res.attempts, 2);
  assert.equal(res.repaired, true);
  assert.deepEqual(attempts.map((a) => a.code), ['SCHEMA_MISMATCH', null]);
  const repairMsg = client.requests[1].messages.at(-1);
  assert.equal(repairMsg.role, 'user');
  assert.match(repairMsg.content, /\$\.confidence: expected number, got string/);
  assert.equal(client.requests[0].messages.length, 1, 'each request gets a snapshot of the conversation');
  assert.equal(callerMessages.length, 1, 'caller messages are not mutated');
});

test('StructuredOutputGuard throws StructuredOutputError with a trace after maxAttempts', async () => {
  const client = new ScriptedLLMClient(['oops', '{"answer":"x"}']);
  await assert.rejects(
    () => new StructuredOutputGuard({ schema, maxAttempts: 2 }).run(client, []),
    (err) => err instanceof StructuredOutputError && err.code === 'SCHEMA_MISMATCH' &&
      err.trace.length === 2 && err.trace[0].code === 'INVALID_JSON'
  );
});

test('ToolRegistry rejects hallucinated tools with a suggestion and validates arguments', () => {
  const registry = new ToolRegistry([
    { name: 'get_weather', parameters: { type: 'object', required: ['city'], properties: { city: { type: 'string' } } } }
  ]);
  const unknown = registry.validateCall({ name: 'get_wether', arguments: {} });
  assert.equal(unknown.code, 'UNKNOWN_TOOL');
  assert.match(unknown.errors[0].message, /did you mean "get_weather"/);
  assert.doesNotMatch(registry.validateCall({ name: 'launch_rocket' }).errors[0].message, /did you mean/);

  assert.equal(registry.validateCall({ name: 'get_weather', arguments: '{"city": 5}' }).code, 'INVALID_TOOL_ARGUMENTS');
  assert.equal(registry.validateCall({ name: 'get_weather', arguments: '{"city":' }).code, 'INVALID_JSON');
  assert.deepEqual(registry.validateCall({ name: 'get_weather', input: { city: 'Kolkata' } }).call, { name: 'get_weather', arguments: { city: 'Kolkata' } });
});

test('StructuredOutputGuard rejects tool calls when no tools are registered and text when a tool is required', async () => {
  await assert.rejects(
    () => new StructuredOutputGuard({ schema, maxAttempts: 1 }).run(new ScriptedLLMClient([{ toolCall: { name: 'x' } }]), []),
    (err) => err.code === 'UNKNOWN_TOOL'
  );
  await assert.rejects(
    () => new StructuredOutputGuard({ tools: [{ name: 'x' }], maxAttempts: 1 }).run(new ScriptedLLMClient(['{}']), []),
    (err) => err.code === 'EXPECTED_TOOL_CALL'
  );
});

test('reliability eval: every fixture case matches its expected outcome and repair beats baseline', async () => {
  const report = await runReliabilityEval(structuredOutputCases, { maxAttempts: 3 });
  assert.equal(report.passed, report.total, formatEvalReport(report));
  assert.ok(report.total >= 15);
  assert.ok(report.byCategory['tool-calls'].total >= 3);

  const baseline = await runReliabilityEval(structuredOutputCases, { maxAttempts: 1 });
  assert.ok(report.validOutputRate > baseline.validOutputRate);
  assert.equal(report.firstAttemptValidRate, baseline.validOutputRate);
});

test('reliability eval reports mismatches instead of throwing', async () => {
  const report = await runReliabilityEval([
    { id: 'wrong-expectation', category: 'meta', schema: { type: 'object' }, responses: ['{}'], expect: { ok: false } }
  ]);
  assert.equal(report.passRate, 0);
  assert.match(formatEvalReport(report), /FAIL wrong-expectation: ok: expected false, got true/);
});
