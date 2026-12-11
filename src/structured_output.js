/**
 * Structured-output and tool-call reliability layer for LLM responses.
 * Parses model JSON tolerantly, validates it against a JSON-Schema subset,
 * validates tool calls against a tool registry, and runs a bounded repair loop
 * that feeds validation errors back to the model.
 */

const typeOf = (value) => {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (Number.isInteger(value)) return 'integer';
  return typeof value;
};

const matchesType = (value, type) => {
  const actual = typeOf(value);
  if (type === 'number') return actual === 'number' || actual === 'integer';
  return actual === type;
};

/**
 * Validates a value against a JSON-Schema subset: type, enum, const, properties,
 * required, additionalProperties, items, min/maxLength, minimum/maximum, min/maxItems.
 * Returns a list of { path, message } errors (empty when valid).
 */
export function validateSchema(value, schema = {}, path = '$') {
  const errors = [];
  const fail = (message) => errors.push({ path, message });

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => matchesType(value, t))) {
      fail(`expected ${types.join(' | ')}, got ${typeOf(value)}`);
      return errors;
    }
  }
  if (schema.enum && !schema.enum.some((v) => v === value)) fail(`must be one of ${JSON.stringify(schema.enum)}`);
  if ('const' in schema && schema.const !== value) fail(`must equal ${JSON.stringify(schema.const)}`);

  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) fail(`length must be >= ${schema.minLength}`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) fail(`length must be <= ${schema.maxLength}`);
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) fail(`must be >= ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) fail(`must be <= ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) fail(`must have >= ${schema.minItems} items`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) fail(`must have <= ${schema.maxItems} items`);
    if (schema.items) value.forEach((item, i) => errors.push(...validateSchema(item, schema.items, `${path}[${i}]`)));
  }
  if (typeOf(value) === 'object') {
    const properties = schema.properties || {};
    for (const key of schema.required || []) {
      if (!(key in value)) errors.push({ path: `${path}.${key}`, message: 'is required' });
    }
    for (const [key, child] of Object.entries(value)) {
      if (properties[key]) errors.push(...validateSchema(child, properties[key], `${path}.${key}`));
      else if (schema.additionalProperties === false) errors.push({ path: `${path}.${key}`, message: 'is not an allowed property' });
    }
  }
  return errors;
}

/** Extracts the first balanced JSON object/array from text, respecting string literals. */
function extractBalancedJson(text) {
  const start = text.search(/[[{]/);
  if (start === -1) return null;
  const stack = [];
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === '{' || ch === '[') stack.push(ch === '{' ? '}' : ']');
    else if (ch === '}' || ch === ']') {
      if (stack.pop() !== ch) return null;
      if (stack.length === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * Tolerantly parses model output: plain JSON, ```json fenced blocks, or JSON
 * surrounded by prose. Returns { ok, value } or { ok: false, error }.
 */
export function parseModelJson(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return { ok: false, error: 'empty response' };
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = [raw, fenced?.[1]?.trim(), extractBalancedJson(fenced?.[1] ?? raw)].filter(Boolean);
  let lastError = 'no JSON object found';
  for (const candidate of candidates) {
    try {
      return { ok: true, value: JSON.parse(candidate) };
    } catch (err) {
      lastError = err.message;
    }
  }
  return { ok: false, error: lastError };
}

function editDistance(a, b) {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return dp[a.length][b.length];
}

export class StructuredOutputError extends Error {
  constructor(code, message, trace = []) {
    super(message);
    this.name = 'StructuredOutputError';
    this.code = code;
    this.trace = trace;
  }
}

/**
 * Registry of callable tools with JSON-Schema parameters. Validates model tool
 * calls (OpenAI-style string arguments or Anthropic-style object input).
 */
export class ToolRegistry {
  constructor(tools = []) {
    this.tools = new Map(tools.map((t) => [t.name, t]));
  }

  suggest(name) {
    let best = null;
    for (const candidate of this.tools.keys()) {
      const distance = editDistance(String(name).toLowerCase(), candidate.toLowerCase());
      if (distance <= Math.max(2, Math.floor(candidate.length / 3)) && (!best || distance < best.distance)) {
        best = { name: candidate, distance };
      }
    }
    return best?.name ?? null;
  }

  validateCall(call = {}) {
    const tool = this.tools.get(call.name);
    if (!tool) {
      const hint = this.suggest(call.name);
      const known = [...this.tools.keys()].join(', ') || 'none';
      return {
        ok: false,
        code: 'UNKNOWN_TOOL',
        errors: [{ path: '$.name', message: `unknown tool "${call.name}"${hint ? ` (did you mean "${hint}"?)` : ''}; available: ${known}` }]
      };
    }
    let args = call.arguments ?? call.input ?? {};
    if (typeof args === 'string') {
      const parsed = parseModelJson(args);
      if (!parsed.ok) return { ok: false, code: 'INVALID_JSON', errors: [{ path: '$.arguments', message: parsed.error }] };
      args = parsed.value;
    }
    const errors = validateSchema(args, tool.parameters || { type: 'object' }, '$.arguments');
    return errors.length
      ? { ok: false, code: 'INVALID_TOOL_ARGUMENTS', errors }
      : { ok: true, call: { name: tool.name, arguments: args } };
  }
}

const formatErrors = (errors) => errors.map((e) => `- ${e.path}: ${e.message}`).join('\n');

/**
 * Wraps an LLM client and guarantees a schema-valid object or a valid tool call,
 * repairing up to `maxAttempts` times by feeding errors back to the model.
 *
 * Client contract: `await client.complete({ messages, tools, attempt })` returns
 * `{ content: string }` or `{ toolCall: { name, arguments } }`.
 */
export class StructuredOutputGuard {
  constructor(options = {}) {
    this.schema = options.schema ?? null;
    this.registry = options.tools ? new ToolRegistry(options.tools) : null;
    this.maxAttempts = Math.max(1, options.maxAttempts ?? 3);
    this.onAttempt = options.onAttempt ?? null;
  }

  _check(response) {
    if (response?.toolCall) {
      if (!this.registry) return { ok: false, code: 'UNKNOWN_TOOL', errors: [{ path: '$.name', message: 'no tools are available; reply with JSON only' }] };
      const res = this.registry.validateCall(response.toolCall);
      return res.ok ? { ok: true, toolCall: res.call } : res;
    }
    if (!this.schema) {
      return { ok: false, code: 'EXPECTED_TOOL_CALL', errors: [{ path: '$', message: 'expected a tool call' }] };
    }
    const parsed = parseModelJson(response?.content);
    if (!parsed.ok) return { ok: false, code: 'INVALID_JSON', errors: [{ path: '$', message: `invalid JSON: ${parsed.error}` }] };
    const errors = validateSchema(parsed.value, this.schema);
    return errors.length ? { ok: false, code: 'SCHEMA_MISMATCH', errors } : { ok: true, value: parsed.value };
  }

  async run(client, messages) {
    const history = [...messages];
    const trace = [];
    let last;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      const response = await client.complete({ messages: [...history], tools: [...(this.registry?.tools.values() ?? [])], attempt });
      last = this._check(response);
      const entry = { attempt, ok: last.ok, code: last.code ?? null, errors: last.errors ?? [] };
      trace.push(entry);
      this.onAttempt?.(entry);
      if (last.ok) {
        return { value: last.value ?? null, toolCall: last.toolCall ?? null, attempts: attempt, repaired: attempt > 1, trace };
      }
      history.push(
        { role: 'assistant', content: response?.content ?? JSON.stringify({ toolCall: response?.toolCall ?? null }) },
        { role: 'user', content: `Your previous reply was rejected (${last.code}). Fix these problems and reply again:\n${formatErrors(last.errors)}` }
      );
    }
    throw new StructuredOutputError(last.code, `No valid structured output after ${this.maxAttempts} attempt(s): ${last.code}`, trace);
  }
}
