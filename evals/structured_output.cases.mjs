// Fixture cases for the structured-output reliability eval. Responses are scripted
// model replies, replayed in order; `expect` is the outcome with maxAttempts = 3.

const ticketSchema = {
  type: 'object',
  required: ['title', 'priority', 'tags'],
  additionalProperties: false,
  properties: {
    title: { type: 'string', minLength: 3 },
    priority: { type: 'string', enum: ['low', 'medium', 'high'] },
    estimateHours: { type: 'number', minimum: 0 },
    tags: { type: 'array', items: { type: 'string' }, maxItems: 5 }
  }
};

const tools = [
  {
    name: 'search_docs',
    parameters: {
      type: 'object',
      required: ['query'],
      additionalProperties: false,
      properties: { query: { type: 'string', minLength: 1 }, topK: { type: 'integer', minimum: 1, maximum: 20 } }
    }
  },
  {
    name: 'create_ticket',
    parameters: ticketSchema
  }
];

const good = '{"title":"Fix login","priority":"high","tags":["auth"]}';

export const structuredOutputCases = [
  { id: 'valid-first-try', category: 'valid', schema: ticketSchema, responses: [good], expect: { ok: true, attempts: 1 } },
  { id: 'markdown-fenced', category: 'formatting', schema: ticketSchema, responses: ['Here you go:\n```json\n' + good + '\n```'], expect: { ok: true, attempts: 1 } },
  { id: 'prose-wrapped', category: 'formatting', schema: ticketSchema, responses: [`Sure! ${good} Let me know if you need more.`], expect: { ok: true, attempts: 1 } },
  { id: 'trailing-comma', category: 'malformed-json', schema: ticketSchema, responses: ['{"title":"Fix login","priority":"high","tags":["auth"],}', good], expect: { ok: true, attempts: 2 } },
  { id: 'truncated-json', category: 'malformed-json', schema: ticketSchema, responses: ['{"title":"Fix login","priority":"hi', good], expect: { ok: true, attempts: 2 } },
  { id: 'string-for-number', category: 'wrong-types', schema: ticketSchema, responses: ['{"title":"Fix login","priority":"high","tags":["auth"],"estimateHours":"3"}', good], expect: { ok: true, attempts: 2 } },
  { id: 'tags-not-array', category: 'wrong-types', schema: ticketSchema, responses: ['{"title":"Fix login","priority":"high","tags":"auth"}', good], expect: { ok: true, attempts: 2 } },
  { id: 'missing-required', category: 'schema', schema: ticketSchema, responses: ['{"title":"Fix login","tags":[]}', good], expect: { ok: true, attempts: 2 } },
  { id: 'enum-violation', category: 'schema', schema: ticketSchema, responses: ['{"title":"Fix login","priority":"urgent","tags":[]}', good], expect: { ok: true, attempts: 2 } },
  { id: 'extra-property', category: 'schema', schema: ticketSchema, responses: ['{"title":"Fix login","priority":"low","tags":[],"owner":"me"}', good], expect: { ok: true, attempts: 2 } },
  {
    id: 'tool-args-json-string', category: 'tool-calls', tools,
    responses: [{ toolCall: { name: 'search_docs', arguments: '{"query":"rate limits","topK":5}' } }],
    expect: { ok: true, attempts: 1 }
  },
  {
    id: 'hallucinated-tool-name', category: 'tool-calls', tools,
    responses: [{ toolCall: { name: 'search_documents', arguments: { query: 'retries' } } }, { toolCall: { name: 'search_docs', arguments: { query: 'retries' } } }],
    expect: { ok: true, attempts: 2 }
  },
  {
    id: 'tool-arg-out-of-range', category: 'tool-calls', tools,
    responses: [{ toolCall: { name: 'search_docs', input: { query: 'x', topK: 500 } } }, { toolCall: { name: 'search_docs', input: { query: 'x', topK: 10 } } }],
    expect: { ok: true, attempts: 2 }
  },
  {
    id: 'tool-args-malformed', category: 'tool-calls', tools,
    responses: [{ toolCall: { name: 'search_docs', arguments: '{"query": "x"' } }, { toolCall: { name: 'search_docs', arguments: '{"query":"x"}' } }],
    expect: { ok: true, attempts: 2 }
  },
  {
    id: 'persistent-garbage', category: 'unrecoverable', schema: ticketSchema,
    responses: ['I cannot help with that.', 'Still no JSON.', 'nope'],
    expect: { ok: false, attempts: 3, code: 'INVALID_JSON' }
  },
  {
    id: 'persistent-hallucinated-tool', category: 'unrecoverable', tools,
    responses: [{ toolCall: { name: 'delete_database' } }, { toolCall: { name: 'drop_tables' } }, { toolCall: { name: 'rm_rf' } }],
    expect: { ok: false, attempts: 3, code: 'UNKNOWN_TOOL' }
  }
];
