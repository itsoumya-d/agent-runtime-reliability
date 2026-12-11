import test from 'node:test';
import assert from 'node:assert/strict';
import {
  McpConnectorRegistry,
  AgentHarness,
  HarnessPolicyError,
  reviewAiGeneratedArtifact,
  evaluateHarnessAndArtifactSuite
} from '../src/index.js';

test('McpConnectorRegistry manages approval, scope/action checks, staleness, and retirement', () => {
  const reg = new McpConnectorRegistry();
  reg.registerConnector({
    id: 'booking-mcp',
    owner: 'platform-team',
    allowedScopes: ['itinerary_read'],
    allowedActions: ['read'],
    createdAt: '2026-09-01T00:00:00Z'
  });

  assert.throws(
    () => reg.authorizeCall('booking-mcp', { scope: 'itinerary_read', action: 'read' }),
    (err) => err instanceof HarnessPolicyError && err.code === 'CONNECTOR_UNAPPROVED'
  );

  const stale = reg.listStaleConnectors(30, '2026-12-11T00:00:00Z');
  assert.equal(stale.length, 1);

  reg.approveConnector('booking-mcp', 'enablement-lead');
  const auth = reg.authorizeCall('booking-mcp', {
    scope: 'itinerary_read',
    action: 'read',
    nowIso: '2026-12-11T10:00:00Z'
  });
  assert.equal(auth.authorized, true);
  assert.equal(reg.listStaleConnectors(30, '2026-12-11T11:00:00Z').length, 0);

  reg.retireConnector('booking-mcp', 'Decommissioned');
  assert.throws(
    () => reg.authorizeCall('booking-mcp', { scope: 'itinerary_read', action: 'read' }),
    (err) => err instanceof HarnessPolicyError && err.code === 'CONNECTOR_RETIRED'
  );
});

test('AgentHarness enforces tool/data allowlists, HITL approval, PII redaction, cost caps, and verifiable log chain', async () => {
  const reg = new McpConnectorRegistry();
  reg.registerConnector({
    id: 'crm-mcp',
    owner: 'crm-owner',
    allowedScopes: ['customer_profile'],
    allowedActions: ['read', 'write']
  });
  reg.approveConnector('crm-mcp', 'enablement-lead');

  const harness = new AgentHarness({
    agentId: 'ops-assistant',
    owner: 'ai-enablement-lead',
    allowedTools: ['fetch_booking', 'update_note'],
    allowedDataScopes: ['customer_profile'],
    requiresApprovalActions: ['write'],
    maxCostUsd: 0.5,
    connectorRegistry: reg
  });

  // 1. Read allowed with PII redaction
  const readRes = await harness.runStep({
    tool: 'fetch_booking',
    connectorId: 'crm-mcp',
    dataScope: 'customer_profile',
    action: 'read',
    payload: 'Email guest@example.com for confirmation',
    estimatedCostUsd: 0.2
  }, async ({ sanitizedPayload }) => ({ ok: true, promptSent: sanitizedPayload }));

  assert.equal(readRes.result.promptSent.includes('[REDACTED_EMAIL]'), true);
  assert.equal(readRes.logEntry.redactedCount, 1);

  // 2. Write blocked without HITL approval
  await assert.rejects(
    () => harness.runStep({
      tool: 'update_note',
      connectorId: 'crm-mcp',
      dataScope: 'customer_profile',
      action: 'write',
      payload: 'Update dietary note',
      estimatedCostUsd: 0.2
    }, async () => ({ ok: true })),
    (err) => err instanceof HarnessPolicyError && err.code === 'APPROVAL_REQUIRED'
  );

  // 3. Write succeeds with signed HITL approver & within budget
  const writeRes = await harness.runStep({
    tool: 'update_note',
    connectorId: 'crm-mcp',
    dataScope: 'customer_profile',
    action: 'write',
    payload: 'Update note',
    estimatedCostUsd: 0.2,
    humanApproval: { approved: true, approver: 'team-lead@org.nz' }
  }, async () => ({ ok: true }));
  assert.equal(writeRes.logEntry.approvedBy, 'team-lead@org.nz');

  // 4. Budget cap blocks excess cost (0.4 + 0.2 > 0.5)
  await assert.rejects(
    () => harness.runStep({
      tool: 'fetch_booking',
      connectorId: 'crm-mcp',
      dataScope: 'customer_profile',
      action: 'read',
      estimatedCostUsd: 0.2
    }, async () => ({ ok: true })),
    (err) => err instanceof HarnessPolicyError && err.code === 'USAGE_BUDGET_EXCEEDED'
  );

  assert.equal(harness.verifyLogChain(), true);
});

test('reviewAiGeneratedArtifact flags unsafe vibe-coded apps and passes governed apps', () => {
  const unsafe = reviewAiGeneratedArtifact({
    name: 'vibe-portal',
    owner: '',
    sourceCode: 'const key = "sk-test1234567890abcd"; eval(req.body.expr);',
    hasTests: false,
    hasDocumentation: false,
    versionedRepo: false
  });
  assert.equal(unsafe.ready, false);
  assert.equal(unsafe.riskScore, 100);
  assert.ok(unsafe.findings.some((f) => f.id === 'SECRET_LEAK'));
  assert.ok(unsafe.findings.some((f) => f.id === 'DYNAMIC_EXEC'));

  const safe = reviewAiGeneratedArtifact({
    name: 'governed-portal',
    owner: 'engineering-lead',
    sourceCode: 'export function calc(x) { return x + 1; }',
    hasTests: true,
    hasDocumentation: true,
    versionedRepo: true
  });
  assert.equal(safe.ready, true);
  assert.equal(safe.riskScore, 0);
  assert.equal(safe.findings.length, 0);
});

test('evaluateHarnessAndArtifactSuite blocks 10/10 unsafe scenarios vs 0/10 unguarded baseline', async () => {
  const report = await evaluateHarnessAndArtifactSuite();
  assert.equal(report.total, 10);
  assert.equal(report.baselineCaught, 0);
  assert.equal(report.governedCaught, 10);
});
