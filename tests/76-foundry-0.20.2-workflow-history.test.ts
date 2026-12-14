import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { BUILDER_SERVICE_NAMES } from '../apps/gateway/mcp-consumer.js';
import { publicError } from '../apps/gateway/public-error.js';
import { Conflict, NotFound } from '../packages/core/identity.js';
import { Access, businessGrants, setGrants } from '../packages/runtime/access.js';
import { Automation } from '../packages/runtime/automation.js';
import { Database } from '../packages/runtime/database.js';
import { Metadata } from '../packages/runtime/metadata.js';
import { assertOwnerIsolation, installOwnerIsolation } from '../packages/runtime/owner-isolation.js';
import { WorkflowHistory } from '../packages/runtime/workflow-history.js';
import { ensureAccountProviderCredentialsTable } from '../packages/capabilities/didi/account-credentials.js';
import { businessDefinition } from '../packages/solutions/eigos/definition.js';
import { eigosInstallation } from '../packages/solutions/eigos/installation.js';
import { grantVmRuntime } from '../packages/solutions/eigos/vm-role.js';
import { accountGateway } from './account-harness.js';
import { fixture } from './fixture.js';

const baseDbUrl = process.env.EIGOS_TEST_DATABASE_URL!;

const HTTP_ONLY_WORKFLOW_HISTORY_SERVICES = [
  'list_workflow_revisions',
  'get_workflow_revision',
  'diff_workflow_revisions',
  'list_workflow_publications',
] as const;

const parseToolJson = (result: { content?: unknown }) =>
  JSON.parse((result.content as { text: string }[])[0]!.text);

const expireHoldStep = (name: string) => ({
  name,
  action: 'ExpireTableCheckReservation',
  input: { commitment: { object: true as const } },
});

test('Foundry v0.20.2 workflow_revisions & workflow_publications: schema triggers, VM role least-privilege grants, lifecycle & rollback', async t => {
  const schema = 'eigos_f0202_wf_' + randomUUID().replaceAll('-', '').slice(0, 14);
  const role = 'eigos_wf_rt_' + randomUUID().replaceAll('-', '').slice(0, 12);
  const adminDb = new Database(baseDbUrl, schema);
  t.after(async () => {
    await adminDb.query(`REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA "${schema}" FROM "${role}"`).catch(() => {});
    await adminDb.query(`REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA "${schema}" FROM "${role}"`).catch(() => {});
    await adminDb.query(`REVOKE USAGE ON SCHEMA "${schema}" FROM "${role}"`).catch(() => {});
    await adminDb.query(`DROP ROLE IF EXISTS "${role}"`).catch(() => {});
    await adminDb.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
    await adminDb.close();
  });

  await adminDb.query(`CREATE SCHEMA "${schema}"`);
  await adminDb.initialize();
  await ensureAccountProviderCredentialsTable(adminDb);

  // 1. Verify v0.20.2 tables, columns, and append-only triggers initialized by db.initialize()
  for (const table of ['workflow_revisions', 'workflow_publications'] as const) {
    const { rows: [reg] } = await adminDb.query<{ reg: string | null }>(
      `SELECT to_regclass($1) AS reg`,
      [`"${schema}".${table}`],
    );
    assert.ok(reg?.reg, `Expected table ${table} to exist`);
  }

  const expectedColumns: Record<string, string[]> = {
    workflows: ['publication_generation'],
    workflow_runs: ['workflow_revision', 'workflow_llm_digest'],
    workflow_revisions: ['workflow_id', 'owner', 'ontology', 'revision', 'body', 'body_digest', 'saved_by'],
    workflow_publications: [
      'workflow_id', 'generation', 'owner', 'ontology', 'kind', 'actor',
      'previous_revision', 'revision', 'body_digest', 'release', 'target_type',
      'source_generation', 'request_id', 'request_digest', 'recorded_at',
    ],
  };
  for (const [table, cols] of Object.entries(expectedColumns)) {
    const { rows } = await adminDb.query<{ attname: string }>(
      `SELECT a.attname
         FROM pg_attribute a
         JOIN pg_class c ON c.oid = a.attrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped`,
      [schema, table],
    );
    const present = new Set(rows.map(r => r.attname));
    for (const col of cols) {
      assert.ok(present.has(col), `Expected column ${table}.${col}`);
    }
  }

  for (const [table, triggerName] of [
    ['workflows', 'workflow_publication_generation'],
    ['workflow_revisions', 'workflow_revisions_append_only'],
    ['workflow_publications', 'workflow_publications_append_only'],
  ] as const) {
    const { rows: [trig] } = await adminDb.query<{ def: string }>(
      `SELECT pg_get_triggerdef(t.oid) AS def
         FROM pg_trigger t
        WHERE t.tgrelid = to_regclass($1)
          AND t.tgname = $2
          AND NOT t.tgisinternal`,
      [`"${schema}".${table}`, triggerName],
    );
    assert.ok(trig?.def, `Expected trigger ${triggerName} on ${table}`);
    assert.match(trig.def, /BEFORE\b/i, `Trigger ${triggerName} must fire BEFORE`);
    if (table !== 'workflows') {
      assert.match(trig.def, /\bUPDATE\b/i);
      assert.match(trig.def, /\bDELETE\b/i);
      assert.match(trig.def, /\bTRUNCATE\b/i);
    }
  }

  const installation = await eigosInstallation();
  const adminMetadata = new Metadata(adminDb, installation.model.document.id);
  const adminBindings = installation.assemble(adminDb);
  await setGrants(adminDb, 'deployment', [{ resource: 'Eigos', permission: 'manage_definition' }]);
  const deployAccess = await Access.load(adminDb, { owner: 'deployment', scopes: [] });
  const published = await adminMetadata.publish(businessDefinition, adminBindings, deployAccess);

  await installOwnerIsolation(adminDb);
  await adminDb.query(`CREATE ROLE "${role}" LOGIN PASSWORD 'synthetic-role-pw' NOSUPERUSER NOBYPASSRLS`);
  await adminDb.transaction(client => grantVmRuntime(adminDb, role, client));

  // 2. Assert exact least-privilege PostgreSQL grants on workflow_revisions & workflow_publications
  const hasPriv = async (table: string, privilege: 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE' | 'TRUNCATE') => {
    const { rows: [row] } = await adminDb.query<{ ok: boolean }>(
      `SELECT has_table_privilege($1, $2, $3) AS ok`,
      [role, `"${schema}".${table}`, privilege],
    );
    return Boolean(row?.ok);
  };
  for (const table of ['workflow_revisions', 'workflow_publications'] as const) {
    assert.equal(await hasPriv(table, 'SELECT'), true, `${table}.SELECT must be granted`);
    assert.equal(await hasPriv(table, 'INSERT'), true, `${table}.INSERT must be granted`);
    assert.equal(await hasPriv(table, 'UPDATE'), false, `${table}.UPDATE must be denied`);
    assert.equal(await hasPriv(table, 'DELETE'), false, `${table}.DELETE must be denied`);
    assert.equal(await hasPriv(table, 'TRUNCATE'), false, `${table}.TRUNCATE must be denied`);
  }

  const ownerA = 'user:wf-owner-a';
  const ownerB = 'user:wf-owner-b';
  const operatorGrants = [
    ...businessGrants(published),
    { resource: 'Eigos', permission: 'view_definition' as const },
    { resource: 'Eigos', permission: 'edit_definition' as const },
    { resource: 'Eigos', permission: 'manage_definition' as const },
  ];
  await setGrants(adminDb, ownerA, operatorGrants);
  await setGrants(adminDb, ownerB, operatorGrants);

  const vmUrl = new URL(baseDbUrl);
  vmUrl.username = role;
  vmUrl.password = 'synthetic-role-pw';
  const vmDb = new Database(vmUrl.href, schema, adminDb.runtimeId, undefined, true);
  t.after(async () => {
    await vmDb.close();
  });
  await assertOwnerIsolation(vmDb);

  const vmMetadata = new Metadata(vmDb, installation.model.document.id);
  const vmBindings = installation.assemble(vmDb);
  const automation = new Automation(vmDb, vmMetadata, vmBindings.actions);
  const history = new WorkflowHistory(vmDb, vmMetadata, 'Eigos');
  const accessA = await Access.load(vmDb, { owner: ownerA, scopes: ['ontology:read', 'ontology:write'] });
  const accessB = await Access.load(vmDb, { owner: ownerB, scopes: ['ontology:read', 'ontology:write'] });

  // 3. Full save -> publish v1 -> edit v2 -> publish v2 -> rollback v1 -> idempotent replay -> withdraw under VM role
  const rev1 = await automation.workflow(accessA, published, {
    name: 'VM Role TableCheck Hold Release v1',
    description: 'Initial revision',
    steps: [expireHoldStep('ExpireHoldV1')],
  });
  assert.equal(rev1.revision, 1);

  const pub1 = await automation.publishWorkflow(accessA, published, {
    id: rev1.id,
    revision: 1,
    targetType: 'TableCheckReservation',
  });
  assert.equal(pub1.revision, 1);
  assert.equal(pub1.targetType, 'TableCheckReservation');

  const rev2 = await automation.workflow(accessA, published, {
    id: rev1.id,
    revision: 1,
    name: 'VM Role TableCheck Hold Release v2',
    description: 'Updated revision',
    steps: [expireHoldStep('ExpireHoldV2')],
  });
  assert.equal(rev2.revision, 2);

  const pub2 = await automation.publishWorkflow(accessA, published, {
    id: rev1.id,
    revision: 2,
    targetType: 'TableCheckReservation',
  });
  assert.equal(pub2.revision, 2);

  const listedBeforeRollback = await automation.list(accessA, published, 'workflows');
  const headBeforeRollback = listedBeforeRollback.items.find(item => item.id === rev1.id);
  assert.ok(headBeforeRollback);
  assert.equal(headBeforeRollback.revision, 2);
  assert.equal(headBeforeRollback.publication?.revision, 2);
  assert.equal(headBeforeRollback.publicationGeneration, '2');

  const rollbackRequestId = randomUUID();
  const rolledBack = await automation.rollbackWorkflow(accessA, published, {
    id: rev1.id,
    revision: 1,
    targetType: 'TableCheckReservation',
    expectedGeneration: '2',
    requestId: rollbackRequestId,
  });
  assert.equal(rolledBack.id, rev1.id);
  assert.equal(rolledBack.previousRevision, 2);
  assert.equal(rolledBack.revision, 1);
  assert.equal(rolledBack.generation, '3');
  assert.equal(rolledBack.sourceGeneration, '1');

  // Idempotent rollback replay with same requestId returns identical receipt
  const replayedRollback = await automation.rollbackWorkflow(accessA, published, {
    id: rev1.id,
    revision: 1,
    targetType: 'TableCheckReservation',
    expectedGeneration: '2',
    requestId: rollbackRequestId,
  });
  assert.deepEqual(replayedRollback, rolledBack);

  // Conflicting payload with same requestId fails closed with 409 Conflict
  await assert.rejects(
    () => automation.rollbackWorkflow(accessA, published, {
      id: rev1.id,
      revision: 2,
      targetType: 'TableCheckReservation',
      expectedGeneration: '3',
      requestId: rollbackRequestId,
    }),
    err => err instanceof Conflict && publicError(err).status === 409,
  );

  // Rollback restored publication to rev 1 without mutating draft rev 2
  const withdrawn = await automation.withdrawWorkflow(accessA, published, {
    id: rev1.id,
    revision: 1,
  });
  assert.equal(withdrawn.withdrawn, true);

  // 4. WorkflowHistory reads work under VM runtime role & isolate owners
  const revisions = await history.listRevisions(accessA, { id: rev1.id, release: published.release });
  assert.equal(revisions.draftRevision, 2);
  assert.equal(revisions.publishedRevision, null);
  assert.deepEqual(revisions.items.map(item => item.revision), [2, 1]);

  const snapshot1 = await history.getRevision(accessA, { id: rev1.id, release: published.release, revision: 1 });
  assert.equal(snapshot1.revision, 1);
  assert.equal(snapshot1.savedBy, ownerA);

  const diff = await history.diffRevisions(accessA, {
    id: rev1.id,
    release: published.release,
    fromRevision: 1,
    toRevision: 2,
  });
  assert.ok(diff.changes.some(change => change.path === '/name' && change.before === 'VM Role TableCheck Hold Release v1' && change.after === 'VM Role TableCheck Hold Release v2'));

  const publications = await history.listPublications(accessA, { id: rev1.id, release: published.release });
  assert.equal(publications.publicationGeneration, '4');
  assert.deepEqual(publications.items.map(item => item.kind), ['withdraw', 'rollback', 'publish', 'publish']);

  // Owner B cannot read Owner A's workflow revisions or publications
  await assert.rejects(
    () => history.listRevisions(accessB, { id: rev1.id, release: published.release }),
    err => err instanceof NotFound,
  );
  await assert.rejects(
    () => history.listPublications(accessB, { id: rev1.id, release: published.release }),
    err => err instanceof NotFound,
  );

  // 5. Append-only immutability fail-closed: both VM role privileges AND admin SQL triggers
  await assert.rejects(
    () => vmDb.query(`UPDATE "${schema}".workflow_revisions SET saved_by = 'tampered' WHERE workflow_id = $1`, [rev1.id]),
    /permission denied/i,
  );
  await assert.rejects(
    () => vmDb.query(`DELETE FROM "${schema}".workflow_revisions WHERE workflow_id = $1`, [rev1.id]),
    /permission denied/i,
  );
  await assert.rejects(
    () => vmDb.query(`TRUNCATE "${schema}".workflow_revisions`),
    /permission denied/i,
  );
  await assert.rejects(
    () => vmDb.query(`UPDATE "${schema}".workflow_publications SET actor = 'tampered' WHERE workflow_id = $1`, [rev1.id]),
    /permission denied/i,
  );
  await assert.rejects(
    () => vmDb.query(`DELETE FROM "${schema}".workflow_publications WHERE workflow_id = $1`, [rev1.id]),
    /permission denied/i,
  );
  await assert.rejects(
    () => vmDb.query(`TRUNCATE "${schema}".workflow_publications`),
    /permission denied/i,
  );

  await assert.rejects(
    () => adminDb.query(`UPDATE "${schema}".workflow_revisions SET saved_by = 'tampered' WHERE workflow_id = $1`, [rev1.id]),
    /Workflow revisions are append-only/i,
  );
  await assert.rejects(
    () => adminDb.query(`DELETE FROM "${schema}".workflow_revisions WHERE workflow_id = $1`, [rev1.id]),
    /Workflow revisions are append-only/i,
  );
  await assert.rejects(
    () => adminDb.query(`TRUNCATE "${schema}".workflow_revisions CASCADE`),
    /Workflow (?:revisions|publications) are append-only/i,
  );
  await assert.rejects(
    () => adminDb.query(`UPDATE "${schema}".workflow_publications SET actor = 'tampered' WHERE workflow_id = $1`, [rev1.id]),
    /Workflow publications are append-only/i,
  );
  await assert.rejects(
    () => adminDb.query(`DELETE FROM "${schema}".workflow_publications WHERE workflow_id = $1`, [rev1.id]),
    /Workflow publications are append-only/i,
  );
  await assert.rejects(
    () => adminDb.query(`TRUNCATE "${schema}".workflow_publications`),
    /Workflow publications are append-only/i,
  );
});

test('Foundry v0.20.2 MCP & HTTP exposure: rollback_workflow on /mcp/builder, httpOnly history excluded from MCP, and backward-compatible defaults', async t => {
  assert.equal(BUILDER_SERVICE_NAMES.has('rollback_workflow'), true, 'BUILDER_SERVICE_NAMES must include rollback_workflow');
  for (const httpOnlyService of HTTP_ONLY_WORKFLOW_HISTORY_SERVICES) {
    assert.equal(BUILDER_SERVICE_NAMES.has(httpOnlyService), false, `BUILDER_SERVICE_NAMES must not expose httpOnly service ${httpOnlyService}`);
  }

  // Part A: Default mode (FOUNDRY_RULE_WORKFLOW_RESOLUTION unset -> legacy) keeps EIGOS backward-compatible
  const previousResolution = process.env.FOUNDRY_RULE_WORKFLOW_RESOLUTION;
  delete process.env.FOUNDRY_RULE_WORKFLOW_RESOLUTION;
  t.after(() => {
    if (previousResolution === undefined) delete process.env.FOUNDRY_RULE_WORKFLOW_RESOLUTION;
    else process.env.FOUNDRY_RULE_WORKFLOW_RESOLUTION = previousResolution;
  });

  const fDefault = await fixture();
  const gatewayDefault = await accountGateway(fDefault, { signup: 'invite' });
  const clients: Client[] = [];
  t.after(async () => {
    await Promise.allSettled(clients.map(c => c.close()));
    await gatewayDefault.close();
    await fDefault.close();
  });

  const connectMcp = async (baseUrl: string, path: '/mcp' | '/mcp/builder', token: string) => {
    const client = new Client({ name: 'f0202-test', version: '1' });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL(baseUrl + path), {
      requestInit: { headers: { Authorization: 'Bearer ' + token } },
    }));
    return client;
  };

  const operatorOwner = gatewayDefault.owner('f0202-operator');
  await setGrants(fDefault.db, operatorOwner, [
    ...businessGrants(fDefault.model),
    { resource: 'Eigos', permission: 'view_definition' },
    { resource: 'Eigos', permission: 'edit_definition' },
    { resource: 'Eigos', permission: 'manage_definition' },
  ]);
  const operatorToken = await gatewayDefault.token('f0202-operator', {
    azp: 'existing-client',
    aud: gatewayDefault.config.PUBLIC_URL,
    scope: 'ontology:read ontology:write tasks:read tasks:write',
  });

  const httpService = async (baseUrl: string, token: string, operation: string, body: Record<string, unknown>) => {
    const res = await fetch(`${baseUrl}/ontology/services/${operation}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + token,
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, headers: res.headers, json: await res.json() as Record<string, unknown> };
  };

  // Default mode: unpublished draft workflow can still be bound by a rule (legacy backward compatibility)
  const draftWf = await httpService(gatewayDefault.url, operatorToken, 'save_workflow', {
    name: 'Legacy Draft Workflow',
    steps: [expireHoldStep('ExpireHold')],
  });
  assert.equal(draftWf.status, 200, JSON.stringify(draftWf.json));
  const draftWorkflowId = String(draftWf.json.id);

  const legacyRule = await httpService(gatewayDefault.url, operatorToken, 'save_rule', {
    name: 'Legacy Draft Rule',
    query: { type: 'TableCheckReservation' },
    workflow: draftWorkflowId,
    enabled: true,
  });
  assert.equal(legacyRule.status, 200, JSON.stringify(legacyRule.json));

  // Default mode without workflowLlmDriver rejects proposal.llm cleanly
  const llmRejected = await httpService(gatewayDefault.url, operatorToken, 'save_workflow', {
    name: 'Unsupported LLM Workflow',
    steps: [],
    proposal: {
      name: 'Unsupported Proposal',
      mergeAction: 'CommitSchedulePlan',
      mergeObjectParameter: 'plan',
      goal: 'Test rejection without driver',
      actions: ['SaveScheduleActivity'],
      functions: ['readSchedulePlan'],
      validation: { function: 'validateSchedule', objectParameter: 'plan' },
      reviewers: ['pa-reviewer'],
      llm: {
        model: { provider: 'openai', name: 'gpt-5' },
        systemPrompt: 'Should be rejected when driver is absent',
      },
    },
  });
  assert.equal(llmRejected.status, 400, JSON.stringify(llmRejected.json));

  // /mcp/builder exposes ontology_rollback_workflow and executes it live
  const builderClient = await connectMcp(gatewayDefault.url, '/mcp/builder', operatorToken);
  const builderTools = (await builderClient.listTools()).tools;
  const rollbackTool = builderTools.find(tool => tool.name === 'ontology_rollback_workflow');
  assert.ok(rollbackTool, '/mcp/builder must expose ontology_rollback_workflow');
  assert.equal(rollbackTool.annotations?.destructiveHint, true);
  assert.equal(rollbackTool.annotations?.readOnlyHint, false);

  const pub1 = await builderClient.callTool({
    name: 'ontology_publish_workflow',
    arguments: { id: draftWorkflowId, revision: 1, targetType: 'TableCheckReservation' },
  });
  assert.equal(pub1.isError, undefined, JSON.stringify(pub1));

  const edit2 = await httpService(gatewayDefault.url, operatorToken, 'save_workflow', {
    id: draftWorkflowId,
    revision: 1,
    name: 'Legacy Draft Workflow v2',
    steps: [expireHoldStep('ExpireHoldV2')],
  });
  assert.equal(edit2.status, 200, JSON.stringify(edit2.json));

  const pub2 = await builderClient.callTool({
    name: 'ontology_publish_workflow',
    arguments: { id: draftWorkflowId, revision: 2, targetType: 'TableCheckReservation' },
  });
  assert.equal(pub2.isError, undefined, JSON.stringify(pub2));

  const rollbackCall = await builderClient.callTool({
    name: 'ontology_rollback_workflow',
    arguments: {
      id: draftWorkflowId,
      revision: 1,
      targetType: 'TableCheckReservation',
      expectedGeneration: '2',
      requestId: randomUUID(),
    },
  });
  assert.equal(rollbackCall.isError, undefined, JSON.stringify(rollbackCall));
  const rollbackReceipt = parseToolJson(rollbackCall) as { revision: number; previousRevision: number; generation: string };
  assert.equal(rollbackReceipt.revision, 1);
  assert.equal(rollbackReceipt.previousRevision, 2);
  assert.equal(rollbackReceipt.generation, '3');

  // Beta member token on /mcp sees neither ontology_rollback_workflow nor any workflow history tool
  const beta = await gatewayDefault.login('f0202-beta', 'f0202-beta@example.test');
  const inviteCode = await gatewayDefault.accounts.invite('f0202-beta@example.test', 24);
  await gatewayDefault.form('activate', beta.cookie, new URLSearchParams({ code: inviteCode }));
  const tokenRes = await gatewayDefault.form('agent-token', beta.cookie);
  const flashCookie = tokenRes.headers.getSetCookie().find(v => v.startsWith('__Host-eigos-account-token='))?.split(';')[0];
  assert.ok(flashCookie);
  const tokenHtml = await (await fetch(`${gatewayDefault.url}/account`, {
    headers: { Cookie: `${beta.cookie}; ${flashCookie}` },
  })).text();
  const agentToken = tokenHtml.match(/id="agent-token" readonly value="(eigos_agent_[A-Za-z0-9_-]{43})"/)?.[1];
  assert.ok(agentToken);

  const betaMcpClient = await connectMcp(gatewayDefault.url, '/mcp', agentToken);
  const betaToolNames = new Set((await betaMcpClient.listTools()).tools.map(tool => tool.name));
  assert.equal(betaToolNames.has('ontology_rollback_workflow'), false);
  for (const httpOnlyService of HTTP_ONLY_WORKFLOW_HISTORY_SERVICES) {
    assert.equal(betaToolNames.has(`ontology_${httpOnlyService}`), false);
  }
  const forbiddenBuilderRes = await fetch(`${gatewayDefault.url}/mcp/builder`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: 'Bearer ' + agentToken,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  assert.equal(forbiddenBuilderRes.status, 403);

  // Part B: published-v1 mode exposes the 4 httpOnly workflow history services ONLY over HTTP (Cache-Control: private, no-store),
  // never on /mcp or /mcp/builder
  process.env.FOUNDRY_RULE_WORKFLOW_RESOLUTION = 'published-v1';
  const fPublished = await fixture();
  const gatewayPublished = await accountGateway(fPublished, { signup: 'invite' });
  t.after(async () => {
    await gatewayPublished.close();
    await fPublished.close();
  });

  const pubOpOwner = gatewayPublished.owner('f0202-pub-operator');
  await setGrants(fPublished.db, pubOpOwner, [
    ...businessGrants(fPublished.model),
    { resource: 'Eigos', permission: 'view_definition' },
    { resource: 'Eigos', permission: 'edit_definition' },
    { resource: 'Eigos', permission: 'manage_definition' },
  ]);
  const pubOpToken = await gatewayPublished.token('f0202-pub-operator', {
    azp: 'existing-client',
    aud: gatewayPublished.config.PUBLIC_URL,
    scope: 'ontology:read ontology:write tasks:read tasks:write',
  });

  const pubBuilderClient = await connectMcp(gatewayPublished.url, '/mcp/builder', pubOpToken);
  const pubFirstPartyMcpClient = await connectMcp(gatewayPublished.url, '/mcp', pubOpToken);
  const pubBuilderTools = new Set((await pubBuilderClient.listTools()).tools.map(tool => tool.name));
  const pubFirstPartyTools = new Set((await pubFirstPartyMcpClient.listTools()).tools.map(tool => tool.name));

  assert.equal(pubBuilderTools.has('ontology_rollback_workflow'), true);
  assert.equal(pubFirstPartyTools.has('ontology_rollback_workflow'), true);
  for (const httpOnlyService of HTTP_ONLY_WORKFLOW_HISTORY_SERVICES) {
    assert.equal(pubBuilderTools.has(`ontology_${httpOnlyService}`), false, `/mcp/builder must exclude httpOnly ${httpOnlyService}`);
    assert.equal(pubFirstPartyTools.has(`ontology_${httpOnlyService}`), false, `/mcp must exclude httpOnly ${httpOnlyService}`);
    await assert.rejects(
      () => pubBuilderClient.callTool({ name: `ontology_${httpOnlyService}`, arguments: {} }),
      /not found/i,
    );
    await assert.rejects(
      () => pubFirstPartyMcpClient.callTool({ name: `ontology_${httpOnlyService}`, arguments: {} }),
      /not found/i,
    );
  }

  // HTTP /ontology/services/* serves all 4 httpOnly endpoints with Cache-Control: private, no-store
  const wf1 = await httpService(gatewayPublished.url, pubOpToken, 'save_workflow', {
    name: 'Published Mode Workflow v1',
    steps: [expireHoldStep('ExpireV1')],
  });
  assert.equal(wf1.status, 200, JSON.stringify(wf1.json));
  const wfId = String(wf1.json.id);

  const pubRes = await httpService(gatewayPublished.url, pubOpToken, 'publish_workflow', {
    id: wfId,
    revision: 1,
    targetType: 'TableCheckReservation',
  });
  assert.equal(pubRes.status, 200, JSON.stringify(pubRes.json));

  const wf2 = await httpService(gatewayPublished.url, pubOpToken, 'save_workflow', {
    id: wfId,
    revision: 1,
    name: 'Published Mode Workflow v2',
    steps: [expireHoldStep('ExpireV2')],
  });
  assert.equal(wf2.status, 200, JSON.stringify(wf2.json));

  const revListHttp = await httpService(gatewayPublished.url, pubOpToken, 'list_workflow_revisions', {
    id: wfId,
    release: fPublished.model.release,
  });
  assert.equal(revListHttp.status, 200, JSON.stringify(revListHttp.json));
  assert.equal(revListHttp.headers.get('cache-control'), 'private, no-store');
  assert.equal(revListHttp.json.draftRevision, 2);
  assert.equal(revListHttp.json.publishedRevision, 1);

  const revGetHttp = await httpService(gatewayPublished.url, pubOpToken, 'get_workflow_revision', {
    id: wfId,
    release: fPublished.model.release,
    revision: 1,
  });
  assert.equal(revGetHttp.status, 200, JSON.stringify(revGetHttp.json));
  assert.equal(revGetHttp.headers.get('cache-control'), 'private, no-store');
  assert.equal(revGetHttp.json.revision, 1);

  const revDiffHttp = await httpService(gatewayPublished.url, pubOpToken, 'diff_workflow_revisions', {
    id: wfId,
    release: fPublished.model.release,
    fromRevision: 1,
    toRevision: 2,
  });
  assert.equal(revDiffHttp.status, 200, JSON.stringify(revDiffHttp.json));
  assert.equal(revDiffHttp.headers.get('cache-control'), 'private, no-store');
  assert.ok(Array.isArray(revDiffHttp.json.changes) && revDiffHttp.json.changes.length > 0);

  const pubListHttp = await httpService(gatewayPublished.url, pubOpToken, 'list_workflow_publications', {
    id: wfId,
    release: fPublished.model.release,
  });
  assert.equal(pubListHttp.status, 200, JSON.stringify(pubListHttp.json));
  assert.equal(pubListHttp.headers.get('cache-control'), 'private, no-store');
  assert.equal((pubListHttp.json.items as unknown[]).length, 1);
});
