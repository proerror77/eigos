import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../apps/gateway/app.js';
import { readConfig } from '../packages/core/config.js';
import { Ontology } from '../packages/ontology/model.js';
import { Access, businessGrants, setGrants } from '../packages/runtime/access.js';
import { CandidateBundles } from '../packages/runtime/candidate-bundles.js';
import { packageSolution, resolveSolutionForCustomer } from '../packages/runtime/solution-packages.js';
import { businessDefinition } from '../packages/solutions/eigos/definition.js';
import { fixture, principal, provider } from './fixture.js';

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

test('EIGOS on Foundry 0.10.0: cross-layer analyzeImpact, D2 CandidateBundle activation gate, Gateway HTTP/MCP tool surface, and D4a Solution packaging on live Eigos Ontology', async t => {
  const f = await fixture();
  t.after(f.close);
  const p = await provider();
  t.after(p.close);

  const workDir = mkdtempSync(join(tmpdir(), 'eigos-f010-'));
  const allowedDir = join(workDir, 'allowed');
  const snapshotDir = join(workDir, 'snapshots');
  mkdirSync(allowedDir, { recursive: true });
  mkdirSync(snapshotDir, { recursive: true });
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  await setGrants(f.db, principal.owner, [
    ...businessGrants(f.model),
    { resource: 'Eigos', permission: 'view_definition' },
    { resource: 'Eigos', permission: 'edit_definition' },
    { resource: 'Eigos', permission: 'manage_definition' },
  ]);
  const access = await Access.load(f.db, principal);
  const bundles = new CandidateBundles(f.db, {
    allowedInputRoots: [allowedDir],
    snapshotStorageRoot: snapshotDir,
  });

  // 1. D2 analyzeImpact walks the real 120-object Eigos Ontology
  const impact = await bundles.analyzeImpact(access, f.model, {
    changedProperties: [{ objectType: 'FlightWatch', property: 'state' }],
  });
  assert.ok(impact.affectedObjectTypes.includes('FlightWatch'));
  assert.ok(impact.affectedActions.length > 0, 'FlightWatch.state change must discover downstream Eigos Actions');
  assert.ok(impact.affectedFunctions.length > 0, 'FlightWatch.state change must discover downstream Eigos Functions');
  assert.ok(impact.affectedProcesses.length > 0, 'FlightWatch.state change must discover its Machinery ProcessLog');

  // 2. D2 synchronous Metadata.activate gate on real Eigos Ontology release
  await bundles.setPolicy(access, f.model, {
    requiredPolicies: [
      { policy: 'pipeline_sample_diff', evaluatorKind: 'pipeline_diff' },
      { policy: 'semantic_signoff', evaluatorKind: 'human_signoff' },
    ],
  });
  const candidateDoc = { ...businessDefinition, version: `${businessDefinition.version}.1` };
  const prepared = await f.metadata.prepare(candidateDoc, f.capabilities, f.publisher);

  // Activation blocked until CandidateBundle passes all required typed policies
  await assert.rejects(
    () => f.metadata.activate(prepared.release, f.capabilities, f.publisher),
    /Bundle evaluation gate blocked activation/,
  );

  const bundle = await bundles.create(access, prepared, {
    name: 'eigos-foundry-010-candidate',
    ontologyRelease: prepared.release,
    agentConfigDigest: sha256Hex('eigos-agent-v62'),
  });
  await bundles.recordEvaluation(access, prepared, {
    bundleDigest: bundle.bundleDigest,
    policy: 'pipeline_sample_diff',
    evaluatorKind: 'pipeline_diff',
    passed: true,
    checks: [{ name: 'diff-clean', passed: true }],
  });
  await bundles.recordEvaluation(access, prepared, {
    bundleDigest: bundle.bundleDigest,
    policy: 'semantic_signoff',
    evaluatorKind: 'human_signoff',
    passed: true,
    checks: [{ name: 'owner-signoff', passed: true }],
  });
  const activated = await f.metadata.activate(
    prepared.release,
    f.capabilities,
    f.publisher,
    undefined,
    { expectedBundleDigest: bundle.bundleDigest },
  );
  assert.equal(activated.release, prepared.release);

  // 3. EIGOS Gateway exposes D1/D2/Trace services over HTTP and MCP
  const token = 'eigos-f010-dev-token-'.repeat(2);
  const config = readConfig({
    DATABASE_URL: process.env.EIGOS_TEST_DATABASE_URL,
    EIGOS_AUTH_MODE: 'development',
    EIGOS_DEV_TOKEN: token,
    EIGOS_PIPELINE_INPUT_ROOTS: allowedDir,
    EIGOS_PIPELINE_SNAPSHOT_DIR: snapshotDir,
  });
  const appHost = createApp(
    config,
    f.db,
    async () => p.source,
    async supplied => {
      if (supplied === token) return principal;
      throw new Error('Unauthorized');
    },
  );
  const server = appHost.app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const mcpListRes = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/list', params: {} }),
  });
  assert.equal(mcpListRes.status, 200);
  const mcpListJson = await mcpListRes.json() as { result?: { tools?: { name: string }[] } };
  const toolNames = new Set((mcpListJson.result?.tools ?? []).map(tool => tool.name));
  for (const requiredTool of [
    'ontology_register_data_connection',
    'ontology_capture_input_snapshot',
    'ontology_register_pipeline',
    'ontology_run_pipeline',
    'ontology_analyze_change_impact',
    'ontology_compare_sample_builds',
    'ontology_create_candidate_bundle',
    'ontology_record_bundle_evaluation',
    'ontology_record_trace_correlation',
    'ontology_execution_trace',
  ]) {
    assert.ok(toolNames.has(requiredTool), `EIGOS MCP must expose ${requiredTool}`);
  }

  const httpImpact = await fetch(`${baseUrl}/ontology/services/analyze_change_impact`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ changedProperties: [{ objectType: 'FlightWatch', property: 'state' }] }),
  });
  assert.equal(httpImpact.status, 200);
  const httpImpactJson = await httpImpact.json() as { affectedObjectTypes: string[] };
  assert.ok(httpImpactJson.affectedObjectTypes.includes('FlightWatch'));

  // 4. D4a Solution Packaging seals the real Eigos Ontology and resolves distinct isolated customer overlays
  const compiled = new Ontology(businessDefinition);
  const eigosPkg = packageSolution({
    solutionId: 'eigos-travel-concierge',
    version: '1.0.0',
    description: 'Packaged EIGOS travel & lifestyle solution',
    ontologyPackage: {
      format: 'eigos-ontology-package-v1',
      ontology: businessDefinition.id,
      version: businessDefinition.version,
      digest: compiled.digest,
      document: businessDefinition,
    },
    parameters: [
      { name: 'region', kind: 'string', required: true, description: 'Deployment region' },
    ],
    requiredPolicies: [
      { policy: 'pipeline_sample_diff', evaluatorKind: 'pipeline_diff' },
      { policy: 'semantic_signoff', evaluatorKind: 'human_signoff' },
    ],
  });
  const resolvedA = resolveSolutionForCustomer(eigosPkg, {
    format: 'mdn-solution-overlay-v1',
    customerId: 'enterprise-a',
    ontologyId: 'EigosEnterpriseA',
    parameters: { region: 'cn-shanghai' },
  });
  const resolvedB = resolveSolutionForCustomer(eigosPkg, {
    format: 'mdn-solution-overlay-v1',
    customerId: 'enterprise-b',
    ontologyId: 'EigosEnterpriseB',
    parameters: { region: 'ap-southeast-1' },
  });
  assert.equal(resolvedA.resolvedDocument.id, 'EigosEnterpriseA');
  assert.equal(resolvedB.resolvedDocument.id, 'EigosEnterpriseB');
  assert.notEqual(resolvedA.solutionConfigDigest, resolvedB.solutionConfigDigest);
});
