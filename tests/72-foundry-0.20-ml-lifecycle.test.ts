import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { BUILDER_SERVICE_NAMES, resolveBuilderServiceNamespace } from '../apps/gateway/mcp-consumer.js';
import { publicError } from '../apps/gateway/public-error.js';
import { Conflict } from '../packages/core/identity.js';
import { Access, businessGrants, setGrants, syncAccountGrants } from '../packages/runtime/access.js';
import { PgAiFdeApplyOutboxStore } from '../packages/runtime/aifde-apply-outbox.js';
import { ComputeRegistry } from '../packages/runtime/compute-registry.js';
import { Database } from '../packages/runtime/database.js';
import { ExecutionTrace } from '../packages/runtime/execution-trace.js';
import { Functions, type FunctionHandler } from '../packages/runtime/functions.js';
import { Metadata } from '../packages/runtime/metadata.js';
import { Objects } from '../packages/runtime/objects.js';
import { listAppliedSchemaMigrations } from '../packages/runtime/online-migration.js';
import { installOwnerIsolation } from '../packages/runtime/owner-isolation.js';
import { upgradePublicationStorage } from '../packages/runtime/upgrade.js';
import { ensureAccountProviderCredentialsTable } from '../packages/capabilities/didi/account-credentials.js';
import { businessDefinition } from '../packages/solutions/eigos/definition.js';
import { eigosInstallation } from '../packages/solutions/eigos/installation.js';
import { grantVmRuntime } from '../packages/solutions/eigos/vm-role.js';
import { accountGateway, type AccountGateway } from './account-harness.js';
import { fakeAmap, testConnection, type Recorded } from './amap-fixture.js';
import { fixture } from './fixture.js';

const baseDbUrl = process.env.EIGOS_TEST_DATABASE_URL!;

const COMPUTE_ML_BUILDER_SERVICES = [
  'register_compute_endpoint',
  'list_compute_endpoints',
  'set_compute_endpoint_status',
  'probe_compute_endpoint',
  'invoke_compute_endpoint',
  'get_compute_invocation',
  'list_compute_invocations',
  'complete_compute_invocation',
  'reconcile_compute_invocation',
  'register_training_run',
  'complete_training_run',
  'get_training_run',
  'list_training_runs',
  'register_model_artifact',
  'get_model_artifact',
  'list_model_artifacts',
  'bind_endpoint_model',
  'rollback_endpoint_model',
  'list_endpoint_model_bindings',
  'record_compute_outcome',
  'list_compute_outcomes',
  'summarize_compute_outcomes',
] as const;

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

const parseToolJson = (result: { content?: unknown }) =>
  JSON.parse((result.content as { text: string }[])[0]!.text);

interface LocalScorerHandle {
  baseUrl: string;
  getActiveDigest: () => string | null;
  reloads: Array<{ artifactDigest: string; transition?: string; authHeader?: string }>;
  scores: Array<{ input: unknown; authHeader?: string }>;
  close: () => Promise<void>;
}

async function startLocalMlScorer(expectedAuth?: string): Promise<LocalScorerHandle> {
  let activeDigest: string | null = null;
  const reloads: LocalScorerHandle['reloads'] = [];
  const scores: LocalScorerHandle['scores'] = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const authHeader = req.headers.authorization;
      if (expectedAuth && authHeader !== expectedAuth) {
        res.statusCode = 401;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }

      const rawBody = Buffer.concat(chunks).toString('utf8');
      const parsed = rawBody.trim() ? JSON.parse(rawBody) as Record<string, unknown> : {};

      if (req.method === 'POST' && req.url === '/reload') {
        const nextDigest = String(parsed.artifactDigest ?? '').toLowerCase();
        activeDigest = nextDigest;
        reloads.push({
          artifactDigest: nextDigest,
          transition: typeof parsed.transition === 'string' ? parsed.transition : undefined,
          authHeader,
        });
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        if (activeDigest) {
          res.setHeader('x-mdn-active-model-digest', activeDigest);
          res.setHeader('x-mdn-served-model-digest', activeDigest);
        }
        res.end(JSON.stringify({ status: 'reloaded', activeArtifactDigest: activeDigest }));
        return;
      }

      if (req.method === 'GET' && req.url === '/health') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        if (activeDigest) {
          res.setHeader('x-mdn-active-model-digest', activeDigest);
          res.setHeader('x-mdn-served-model-digest', activeDigest);
        }
        res.end(JSON.stringify({ status: 'ok', activeArtifactDigest: activeDigest }));
        return;
      }

      if (req.method === 'POST' && req.url === '/score') {
        const input = (parsed.input ?? parsed) as Record<string, unknown>;
        scores.push({ input, authHeader });
        const value = Number(input.distanceKm ?? 5);
        const predictedEtaMin = Math.round(value * 2.4 * 10) / 10;
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        if (activeDigest) {
          res.setHeader('x-mdn-active-model-digest', activeDigest);
          res.setHeader('x-mdn-served-model-digest', activeDigest);
        }
        res.end(JSON.stringify({
          predictedEtaMin,
          confidence: 0.94,
          activeArtifactDigest: activeDigest,
        }));
        return;
      }

      res.statusCode = 404;
      res.end('Not Found');
    });
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    getActiveDigest: () => activeDigest,
    reloads,
    scores,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

test('Foundry v0.20.0 fresh init & online upgrade (0.20.0/0.20.1/0.20.2): ML tables, columns, RLS, and immutable TRUNCATE trigger', async t => {
  const schema = 'eigos_f020_mig_' + randomUUID().replaceAll('-', '').slice(0, 14);
  const db = new Database(baseDbUrl, schema);
  t.after(async () => {
    await db.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
    await db.close();
  });

  await db.query(`CREATE SCHEMA "${schema}"`);
  await db.initialize();
  await ensureAccountProviderCredentialsTable(db);
  await installOwnerIsolation(db);

  const verifySchemaInvariants = async (stage: string) => {
    const mlTables = [
      'ml_training_runs',
      'ml_model_artifacts',
      'ml_endpoint_model_bindings',
      'ml_prediction_outcomes',
    ];
    for (const table of [...mlTables, 'aifde_apply_outbox']) {
      const { rows } = await db.query<{ reg: string | null }>(
        `SELECT to_regclass($1) AS reg`,
        [`"${schema}".${table}`],
      );
      assert.ok(rows[0]?.reg, `[${stage}] expected table ${table} to exist`);
    }

    const expectedColumns: Record<string, string[]> = {
      compute_endpoints: ['reload_url', 'health_url', 'reload_timeout_ms', 'require_verified_reload', 'active_reload_lease_id', 'active_reload_lease_expires_at'],
      compute_invocations: ['model_artifact_digest', 'model_name', 'model_version', 'model_binding_id'],
      ml_training_runs: ['id', 'owner', 'ontology', 'model_name', 'target_version', 'status', 'metrics'],
      ml_model_artifacts: ['id', 'owner', 'ontology', 'artifact_digest', 'model_name', 'model_version', 'artifact_kind', 'payload_digest'],
      ml_endpoint_model_bindings: ['id', 'sequence', 'endpoint_id', 'model_artifact_id', 'binding_status', 'apollo_delivery_id', 'reload_receipt'],
      ml_prediction_outcomes: ['id', 'invocation_id', 'endpoint_id', 'model_artifact_digest', 'outcome_label', 'error_metrics', 'idempotency_key'],
      aifde_apply_outbox: ['proposal_id', 'artifact_digest', 'receipt_status', 'idempotency_key', 'attempt_count'],
    };
    for (const [table, cols] of Object.entries(expectedColumns)) {
      const { rows } = await db.query<{ attname: string }>(
        `SELECT a.attname
           FROM pg_attribute a
           JOIN pg_class c ON c.oid = a.attrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped`,
        [schema, table],
      );
      const present = new Set(rows.map(r => r.attname));
      for (const col of cols) {
        assert.ok(present.has(col), `[${stage}] expected ${table}.${col}`);
      }
    }

    // Verify RLS enabled and restrictive eigos_owner_isolation policy on all 4 ML tables
    for (const table of mlTables) {
      const { rows: [rel] } = await db.query<{ rls: boolean; has_restrictive: boolean }>(
        `SELECT c.relrowsecurity AS rls,
                EXISTS (
                  SELECT 1 FROM pg_policy p
                   WHERE p.polrelid = c.oid
                     AND p.polname = 'eigos_owner_isolation'
                     AND NOT p.polpermissive
                ) AS has_restrictive
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1 AND c.relname = $2`,
        [schema, table],
      );
      assert.equal(rel?.rls, true, `[${stage}] RLS must be enabled on ${table}`);
      assert.equal(rel?.has_restrictive, true, `[${stage}] restrictive owner policy must exist on ${table}`);
    }

    // Verify ml_model_artifacts immutability trigger covers BEFORE UPDATE OR DELETE OR TRUNCATE
    const { rows: [trig] } = await db.query<{ def: string }>(
      `SELECT pg_get_triggerdef(t.oid) AS def
         FROM pg_trigger t
        WHERE t.tgrelid = to_regclass($1)
          AND t.tgname = 'ml_model_artifacts_immutable'
          AND NOT t.tgisinternal`,
      [`"${schema}".ml_model_artifacts`],
    );
    assert.ok(trig?.def, `[${stage}] expected ml_model_artifacts_immutable trigger`);
    assert.match(trig.def, /BEFORE\b/i, `[${stage}] trigger must fire BEFORE`);
    assert.match(trig.def, /\bUPDATE\b/i, `[${stage}] trigger must block UPDATE`);
    assert.match(trig.def, /\bDELETE\b/i, `[${stage}] trigger must block DELETE`);
    assert.match(trig.def, /\bTRUNCATE\b/i, `[${stage}] trigger must block TRUNCATE`);
  };

  await verifySchemaInvariants('fresh-init');

  // Simulate upgrading a pre-0.20 database in online mode by removing the v0.20 tables/columns
  // and verifying upgradePublicationStorage(db, { mode: 'online' }) cleanly runs 0.20.0 / 0.20.1 / 0.20.2.
  await db.query(`
    DROP TABLE IF EXISTS "${schema}".ml_prediction_outcomes CASCADE;
    DROP TABLE IF EXISTS "${schema}".ml_endpoint_model_bindings CASCADE;
    DROP TABLE IF EXISTS "${schema}".ml_model_artifacts CASCADE;
    DROP TABLE IF EXISTS "${schema}".ml_training_runs CASCADE;
    DROP TABLE IF EXISTS "${schema}".aifde_apply_outbox CASCADE;
    ALTER TABLE "${schema}".compute_endpoints
      DROP COLUMN IF EXISTS reload_url,
      DROP COLUMN IF EXISTS health_url,
      DROP COLUMN IF EXISTS reload_timeout_ms,
      DROP COLUMN IF EXISTS require_verified_reload,
      DROP COLUMN IF EXISTS active_reload_lease_id,
      DROP COLUMN IF EXISTS active_reload_lease_expires_at;
    ALTER TABLE "${schema}".compute_invocations
      DROP COLUMN IF EXISTS model_artifact_digest,
      DROP COLUMN IF EXISTS model_name,
      DROP COLUMN IF EXISTS model_version,
      DROP COLUMN IF EXISTS model_binding_id;
    DELETE FROM "${schema}".schema_migrations WHERE id LIKE '0.20.%';
  `);

  const upgradeRes = await upgradePublicationStorage(db, { mode: 'online', lockTimeoutMs: 2000, maxLockAttempts: 3 });
  assert.equal(upgradeRes.mode, 'online');
  for (const migrationId of [
    '0.20.0-aifde-outbox-and-bundle-provenance',
    '0.20.0-ml-model-lifecycle-registry',
    '0.20.1-ml-lifecycle-truncate-trigger-rls-grants',
    '0.20.2-ml-evolve-reload-and-outcome-idempotency',
  ]) {
    assert.ok(upgradeRes.applied.includes(migrationId), `Expected online upgrade to apply ${migrationId}`);
  }
  const recorded = await listAppliedSchemaMigrations(db);
  for (const migrationId of [
    '0.20.0-aifde-outbox-and-bundle-provenance',
    '0.20.0-ml-model-lifecycle-registry',
    '0.20.1-ml-lifecycle-truncate-trigger-rls-grants',
    '0.20.2-ml-evolve-reload-and-outcome-idempotency',
  ]) {
    assert.ok(recorded.some(m => m.id === migrationId), `Expected ${migrationId} in schema_migrations`);
  }

  await verifySchemaInvariants('post-online-upgrade');
});

test('Non-privileged VM runtime role (grantVmRuntime + owner RLS): full ML lifecycle, immutability fail-closed, outbox, and zero cross-tenant leakage', async t => {
  const schema = 'eigos_f020_vm_' + randomUUID().replaceAll('-', '').slice(0, 14);
  const role = 'eigos_ml_rt_' + randomUUID().replaceAll('-', '').slice(0, 12);
  const adminDb = new Database(baseDbUrl, schema);
  const scorerSecret = 'synthetic-ml-secret-' + randomUUID();
  const scorer = await startLocalMlScorer(`Bearer ${scorerSecret}`);
  t.after(async () => {
    await scorer.close();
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
  const installation = await eigosInstallation();
  const metadata = new Metadata(adminDb, installation.model.document.id);
  const bindings = installation.assemble(adminDb);
  await setGrants(adminDb, 'deployment', [{ resource: 'Eigos', permission: 'manage_definition' }]);
  const deployAccess = await Access.load(adminDb, { owner: 'deployment', scopes: [] });
  const published = await metadata.publish(businessDefinition, bindings, deployAccess);

  await installOwnerIsolation(adminDb);
  await adminDb.query(`CREATE ROLE "${role}" LOGIN PASSWORD 'synthetic-role-pw' NOSUPERUSER NOBYPASSRLS`);
  await adminDb.transaction(client => grantVmRuntime(adminDb, role, client));

  // 1. Assert exact least-privilege PostgreSQL grants for all v0.20.0 tables
  const hasPriv = async (table: string, privilege: 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE' | 'TRUNCATE') => {
    const { rows: [row] } = await adminDb.query<{ ok: boolean }>(
      `SELECT has_table_privilege($1, $2, $3) AS ok`,
      [role, `"${schema}".${table}`, privilege],
    );
    return Boolean(row?.ok);
  };

  for (const immutableTable of ['ml_model_artifacts', 'ml_prediction_outcomes'] as const) {
    assert.equal(await hasPriv(immutableTable, 'SELECT'), true, `${immutableTable}.SELECT`);
    assert.equal(await hasPriv(immutableTable, 'INSERT'), true, `${immutableTable}.INSERT`);
    assert.equal(await hasPriv(immutableTable, 'UPDATE'), false, `${immutableTable}.UPDATE must be denied`);
    assert.equal(await hasPriv(immutableTable, 'DELETE'), false, `${immutableTable}.DELETE must be denied`);
    assert.equal(await hasPriv(immutableTable, 'TRUNCATE'), false, `${immutableTable}.TRUNCATE must be denied`);
  }
  for (const rwTable of ['ml_training_runs', 'ml_endpoint_model_bindings', 'aifde_apply_outbox'] as const) {
    assert.equal(await hasPriv(rwTable, 'SELECT'), true, `${rwTable}.SELECT`);
    assert.equal(await hasPriv(rwTable, 'INSERT'), true, `${rwTable}.INSERT`);
    assert.equal(await hasPriv(rwTable, 'UPDATE'), true, `${rwTable}.UPDATE`);
    assert.equal(await hasPriv(rwTable, 'DELETE'), false, `${rwTable}.DELETE must be denied`);
  }

  const ownerA = 'user:ml-owner-a';
  const ownerB = 'user:ml-owner-b';
  const mlGrants = [
    ...businessGrants(published),
    { resource: 'Eigos', permission: 'view_definition' as const },
    { resource: 'Eigos', permission: 'edit_definition' as const },
    { resource: 'Eigos', permission: 'manage_definition' as const },
  ];
  await setGrants(adminDb, ownerA, mlGrants);
  await setGrants(adminDb, ownerB, mlGrants);

  const vmUrl = new URL(baseDbUrl);
  vmUrl.username = role;
  vmUrl.password = 'synthetic-role-pw';
  const vmDb = new Database(vmUrl.href, schema, adminDb.runtimeId, undefined, true);
  t.after(async () => {
    await vmDb.close();
  });

  const secrets = {
    get: async (ref: string) => {
      if (ref === 'ml/eta-scorer') return scorerSecret;
      throw new Error(`Unknown secret: ${ref}`);
    },
  };
  const registry = new ComputeRegistry(vmDb, {
    allowLocalHttp: true,
    secrets,
  });

  const accessA = await Access.load(vmDb, { owner: ownerA, scopes: ['ontology:read', 'ontology:write'] });
  const accessB = await Access.load(vmDb, { owner: ownerB, scopes: ['ontology:read', 'ontology:write'] });

  // 2. Owner A executes full ML lifecycle under non-privileged VM runtime role + RLS
  const run = await registry.registerTrainingRun(accessA, published, {
    modelName: 'eigos-eta-ranker',
    targetVersion: '1.0.0',
    datasetSnapshotDigest: sha256Hex('dataset-snap-v1'),
    featureSpecDigest: sha256Hex('feature-spec-v1'),
    hyperparameters: { lr: 0.05, maxDepth: 6 },
    status: 'running',
  });
  assert.equal(run.status, 'running');

  const completedRun = await registry.completeTrainingRun(accessA, published, {
    trainingRunId: run.id,
    status: 'succeeded',
    metrics: { mae: 0.14, r2: 0.91 },
  });
  assert.equal(completedRun.status, 'succeeded');
  assert.equal(completedRun.metrics.mae, 0.14);

  const fetchedRun = await registry.getTrainingRun(accessA, published, run.id);
  assert.equal(fetchedRun.id, run.id);
  assert.equal((await registry.listTrainingRuns(accessA, published, { modelName: 'eigos-eta-ranker' })).length, 1);

  const digestV1 = sha256Hex('weights-v1.0.0');
  const digestV2 = sha256Hex('weights-v2.0.0');

  const artifactV1 = await registry.registerModelArtifact(accessA, published, {
    artifactDigest: digestV1,
    modelName: 'eigos-eta-ranker',
    modelVersion: '1.0.0',
    artifactKind: 'weights_bundle',
    artifactUri: 's3://synthetic-ml/eigos-eta-ranker/1.0.0.bin',
    trainingRunId: run.id,
    evalSummary: { mae: 0.14, p95ErrorMin: 1.2 },
  });
  assert.equal(artifactV1.artifactDigest, digestV1);

  // Idempotent re-register with identical digest & payload returns duplicate: true
  const dupArtifact = await registry.registerModelArtifact(accessA, published, {
    artifactDigest: digestV1,
    modelName: 'eigos-eta-ranker',
    modelVersion: '1.0.0',
    artifactKind: 'weights_bundle',
    artifactUri: 's3://synthetic-ml/eigos-eta-ranker/1.0.0.bin',
    trainingRunId: run.id,
    evalSummary: { mae: 0.14, p95ErrorMin: 1.2 },
  });
  assert.equal(dupArtifact.duplicate, true);
  assert.equal(dupArtifact.id, artifactV1.id);

  // Mutating digest for same (modelName, modelVersion) fails closed with 409 Conflict
  await assert.rejects(
    () => registry.registerModelArtifact(accessA, published, {
      artifactDigest: sha256Hex('tampered-weights-v1.0.0'),
      modelName: 'eigos-eta-ranker',
      modelVersion: '1.0.0',
      artifactKind: 'weights_bundle',
      artifactUri: 's3://synthetic-ml/eigos-eta-ranker/1.0.0.bin',
      trainingRunId: run.id,
      evalSummary: { mae: 0.14, p95ErrorMin: 1.2 },
    }),
    err => err instanceof Conflict && publicError(err).status === 409,
  );

  const artifactV2 = await registry.registerModelArtifact(accessA, published, {
    artifactDigest: digestV2,
    modelName: 'eigos-eta-ranker',
    modelVersion: '2.0.0',
    artifactKind: 'weights_bundle',
    artifactUri: 's3://synthetic-ml/eigos-eta-ranker/2.0.0.bin',
    evalSummary: { mae: 0.09, p95ErrorMin: 0.8 },
  });
  assert.equal(artifactV2.artifactDigest, digestV2);

  // Register compute endpoint with verified two-phase reload & healthUrl + secretRef auth
  const endpoint = await registry.register(accessA, published, {
    name: 'eta-scorer',
    version: '1.0.0',
    kind: 'ml_model',
    endpointUrl: `${scorer.baseUrl}/score`,
    reloadUrl: `${scorer.baseUrl}/reload`,
    healthUrl: `${scorer.baseUrl}/health`,
    requireVerifiedReload: true,
    secretRef: 'ml/eta-scorer',
    boundFunctions: ['validateMultiLegTrip'],
  });
  assert.equal(endpoint.name, 'eta-scorer');
  assert.equal(endpoint.requireVerifiedReload, true);

  // Bind v1 -> promotes to v2 -> rollback back to v1
  const bindV1 = await registry.bindEndpointModel(accessA, published, {
    endpointId: endpoint.id,
    artifactDigest: digestV1,
    apolloDeliveryId: 'apollo-delivery-v1',
    reason: 'Initial model activation',
  });
  assert.equal(bindV1.binding.bindingStatus, 'active');
  assert.equal(bindV1.binding.reloadReceipt?.verifiedDigest, digestV1);
  assert.equal(scorer.getActiveDigest(), digestV1);

  const probeV1 = await registry.probeEndpoint(accessA, published, { endpointId: endpoint.id });
  assert.equal(probeV1.healthy, true);
  assert.equal(probeV1.digestParity, 'matched');
  assert.equal(probeV1.digestMatched, true);

  const promoteV2 = await registry.bindEndpointModel(accessA, published, {
    endpointId: endpoint.id,
    artifactDigest: digestV2,
    transition: 'promote',
    reason: 'Promote lower-MAE candidate',
  });
  assert.equal(promoteV2.binding.artifactDigest, digestV2);
  assert.equal(promoteV2.previousBinding?.bindingStatus, 'superseded');
  assert.equal(scorer.getActiveDigest(), digestV2);

  const rollbackV1 = await registry.rollbackEndpointModel(accessA, published, {
    endpointId: endpoint.id,
    targetArtifactDigest: digestV1,
    reason: 'Rollback drill verification',
  });
  assert.equal(rollbackV1.binding.artifactDigest, digestV1);
  assert.equal(rollbackV1.previousBinding?.bindingStatus, 'rolled_back');
  assert.equal(scorer.getActiveDigest(), digestV1);

  const bindingsHistory = await registry.listEndpointModelBindings(accessA, published, { endpointId: endpoint.id });
  assert.equal(bindingsHistory.length, 3);
  assert.equal(bindingsHistory[0]!.bindingStatus, 'active');

  // Invoke bound endpoint & list invocations
  const inv = await registry.invoke(accessA, published, {
    endpointId: endpoint.id,
    input: { distanceKm: 10 },
    idempotencyKey: 'invoke-eta-001',
  });
  assert.equal(inv.status, 'succeeded');
  assert.equal(inv.modelArtifactDigest, digestV1);
  assert.equal(inv.servedModelArtifactDigest, digestV1);
  assert.equal(inv.servedDigestMismatch, false);
  assert.equal((inv.result as { predictedEtaMin: number }).predictedEtaMin, 24);

  const invPage = await registry.listComputeInvocationsPage(accessA, published, {
    endpointId: endpoint.id,
    modelArtifactDigest: digestV1,
  });
  assert.equal(invPage.items.length, 1);
  assert.equal(invPage.items[0]!.invocationId, inv.invocationId);

  // Record outcome with idempotencyKey replay + conflict detection
  const outcome = await registry.recordComputeOutcome(accessA, published, {
    invocationId: inv.invocationId,
    actualValue: { actualEtaMin: 24.3 },
    outcomeLabel: 'on_time',
    errorMetrics: { mae: 0.3 },
    idempotencyKey: 'outcome-eta-001',
  });
  assert.equal(outcome.duplicate, false);
  assert.equal(outcome.modelArtifactDigest, digestV1);

  const replayedOutcome = await registry.recordComputeOutcome(accessA, published, {
    invocationId: inv.invocationId,
    actualValue: { actualEtaMin: 24.3 },
    outcomeLabel: 'on_time',
    errorMetrics: { mae: 0.3 },
    idempotencyKey: 'outcome-eta-001',
  });
  assert.equal(replayedOutcome.duplicate, true);
  assert.equal(replayedOutcome.id, outcome.id);

  await assert.rejects(
    () => registry.recordComputeOutcome(accessA, published, {
      invocationId: inv.invocationId,
      actualValue: { actualEtaMin: 99.9 },
      outcomeLabel: 'late',
      errorMetrics: { mae: 75.9 },
      idempotencyKey: 'outcome-eta-001',
    }),
    err => err instanceof Conflict && publicError(err).status === 409,
  );

  const listedOutcomes = await registry.listComputeOutcomesPage(accessA, published, {
    endpointId: endpoint.id,
    modelArtifactDigest: digestV1,
  });
  assert.equal(listedOutcomes.items.length, 1);
  assert.equal(listedOutcomes.items[0]!.id, outcome.id);

  const summary = await registry.summarizeComputeOutcomes(accessA, published, {
    endpointId: endpoint.id,
    modelArtifactDigest: digestV1,
  });
  assert.equal(summary.invocations.succeeded, 1);
  assert.equal(summary.outcomes.outcomeCount, 1);
  assert.equal(summary.outcomes.outcomeLabelHistogram.on_time, 1);
  assert.equal(summary.errorMetrics.mae?.mean, 0.3);
  assert.equal(summary.baselineComparison.source, 'target_artifact_eval_summary');

  // Verify PgAiFdeApplyOutboxStore works under the non-privileged VM runtime role
  const outbox = new PgAiFdeApplyOutboxStore(vmDb);
  const outboxRec = await outbox.recordApplied({
    proposalId: 'prop-vm-020',
    artifactDigest: digestV1,
    artifactKind: 'overlay',
    appliedBy: ownerA,
    applyResult: { ok: true },
    receiptPayload: { status: 'applied' },
  });
  assert.equal(outboxRec.created, true);
  const retried = await outbox.markAttemptFailed('prop-vm-020', digestV1, 'transient timeout');
  assert.equal(retried?.attemptCount, 1);
  const recordedOutbox = await outbox.markRecorded('prop-vm-020', digestV1, 'apply-receipt');
  assert.equal(recordedOutbox?.receiptStatus, 'recorded');
  assert.equal((await outbox.summary()).recorded, 1);

  // 3. Direct SQL UPDATE / DELETE / TRUNCATE on ml_model_artifacts fail closed (both VM role privileges AND admin immutability trigger)
  await assert.rejects(
    () => vmDb.withOwner(ownerA, () =>
      vmDb.query(`UPDATE "${schema}".ml_model_artifacts SET artifact_uri = 's3://evil' WHERE id = $1`, [artifactV1.id]),
    ),
    /permission denied/i,
  );
  await assert.rejects(
    () => vmDb.withOwner(ownerA, () =>
      vmDb.query(`DELETE FROM "${schema}".ml_model_artifacts WHERE id = $1`, [artifactV1.id]),
    ),
    /permission denied/i,
  );
  await assert.rejects(
    () => vmDb.withOwner(ownerA, () =>
      vmDb.query(`TRUNCATE "${schema}".ml_model_artifacts`),
    ),
    /permission denied/i,
  );

  await assert.rejects(
    () => adminDb.query(`UPDATE "${schema}".ml_model_artifacts SET artifact_uri = 's3://evil' WHERE id = $1`, [artifactV1.id]),
    /ml_model_artifacts records are immutable/i,
  );
  await assert.rejects(
    () => adminDb.query(`DELETE FROM "${schema}".ml_model_artifacts WHERE id = $1`, [artifactV1.id]),
    /ml_model_artifacts records are immutable/i,
  );
  await assert.rejects(
    () => adminDb.query(`TRUNCATE "${schema}".ml_model_artifacts CASCADE`),
    /ml_model_artifacts records are immutable/i,
  );

  // 4. Cross-tenant RLS isolation under the same non-privileged VM role: Owner B sees 0 rows from Owner A
  assert.equal((await registry.listTrainingRuns(accessB, published)).length, 0);
  assert.equal((await registry.listModelArtifacts(accessB, published)).length, 0);
  assert.equal((await registry.listEndpointModelBindings(accessB, published)).length, 0);
  assert.equal((await registry.listComputeOutcomes(accessB, published)).length, 0);
  assert.equal((await registry.listComputeInvocations(accessB, published)).length, 0);

  for (const table of ['ml_training_runs', 'ml_model_artifacts', 'ml_endpoint_model_bindings', 'ml_prediction_outcomes']) {
    const { rows: [row] } = await vmDb.withOwner(ownerB, () =>
      vmDb.query<{ cnt: number }>(`SELECT count(*)::int AS cnt FROM "${schema}".${table}`),
    );
    assert.equal(row?.cnt, 0, `Owner B must observe 0 rows in ${table} under RLS`);
  }
});

test('FunctionContext.compute.invoke + ExecutionTrace(kind=compute) + Builder MCP vs Consumer MCP isolation', async t => {
  const scorerSecret = 'synthetic-gateway-ml-secret-' + randomUUID();
  const scorer = await startLocalMlScorer(`Bearer ${scorerSecret}`);
  const folder = await mkdtemp(join(tmpdir(), 'eigos-f020-mcp-'));
  const amapCalls: Recorded[] = [];
  let g: AccountGateway | undefined;
  const clients: Client[] = [];

  const f = await fixture();
  t.after(async () => {
    await Promise.allSettled(clients.map(client => client.close()));
    await g?.close();
    await f.close();
    await scorer.close();
    await rm(folder, { recursive: true, force: true });
  });

  // 1. Verify FunctionContext.compute.invoke() emits ExecutionTrace(kind='compute') in EIGOS runtime
  const operatorOwner = 'user:compute-fn-operator';
  await setGrants(f.db, operatorOwner, [
    ...businessGrants(f.model),
    { resource: 'Eigos', permission: 'view_definition' },
    { resource: 'Eigos', permission: 'edit_definition' },
    { resource: 'Eigos', permission: 'manage_definition' },
  ]);
  const operatorPrincipal = { owner: operatorOwner, scopes: ['ontology:read', 'ontology:write', 'tasks:read', 'tasks:write'] };
  const operatorAccess = await Access.load(f.db, operatorPrincipal);

  const secrets = {
    get: async (ref: string) => {
      if (ref === 'ml/trace-scorer') return scorerSecret;
      throw new Error(`Unknown secret: ${ref}`);
    },
  };
  const computeRegistry = new ComputeRegistry(f.db, { allowLocalHttp: true, secrets });

  const artifactDigest = sha256Hex('trace-model-v1');
  await computeRegistry.registerModelArtifact(operatorAccess, f.model, {
    artifactDigest,
    modelName: 'trace-eta-model',
    modelVersion: '1.0.0',
    artifactKind: 'weights_bundle',
    artifactUri: 's3://synthetic-ml/trace-eta-model/1.0.0.bin',
  });
  const boundFnName = 'validateMultiLegTrip';
  const endpoint = await computeRegistry.register(operatorAccess, f.model, {
    name: 'trace-eta-endpoint',
    version: '1.0.0',
    kind: 'ml_model',
    endpointUrl: `${scorer.baseUrl}/score`,
    reloadUrl: `${scorer.baseUrl}/reload`,
    healthUrl: `${scorer.baseUrl}/health`,
    requireVerifiedReload: true,
    secretRef: 'ml/trace-scorer',
    boundFunctions: [boundFnName],
  });
  await computeRegistry.bindEndpointModel(operatorAccess, f.model, {
    endpointId: endpoint.id,
    artifactDigest,
  });

  const fnDef = f.model.functions.get(boundFnName)!;
  let capturedInvocation: Awaited<ReturnType<NonNullable<Parameters<FunctionHandler>[1]['compute']>['invoke']>> | undefined;
  const invokeHandler: FunctionHandler = async (input, ctx) => {
    assert.ok(ctx.compute, 'FunctionContext.compute bridge must be attached when ComputeRegistry is configured');
    capturedInvocation = await ctx.compute.invoke('trace-eta-endpoint', {
      distanceKm: 12,
    });
    const trip = input.trip as { type: string; id: string };
    return {
      trip,
      tripId: trip.id,
      title: 'Compute Trace Probe',
      status: 'draft',
      revision: 1,
      valid: true,
      errorCount: 0,
      warningCount: 0,
      infoCount: 0,
      legCount: 0,
      activeLegCount: 0,
      citiesVisited: [],
      warnings: [],
    };
  };
  const testFunctions = new Functions(
    new Map([[boundFnName, invokeHandler]]),
    [fnDef],
  );
  testFunctions.attachRuntime({ db: f.db, computeRegistry });

  const taskId = randomUUID();
  const requestId = `req-compute-trace-${randomUUID().slice(0, 8)}`;
  await f.db.query(
    `INSERT INTO ${f.db.schema}.tasks (id, owner, request_id, input_digest, input, release, scopes, state, ontology)
     VALUES ($1, $2, $3, $4, '{}'::jsonb, $5, '["tasks:read","tasks:write"]'::jsonb, 'completed', 'Eigos')`,
    [taskId, operatorOwner, requestId, sha256Hex(requestId), f.model.release],
  );

  await testFunctions.invoke(
    f.model,
    boundFnName,
    { trip: { type: 'MultiLegTrip', id: 'trip-compute-trace-1' } },
    {
      principal: operatorPrincipal,
      objects: new Objects(f.db, f.model, operatorAccess),
      signal: AbortSignal.timeout(10_000),
      taskId,
      operationId: requestId,
    },
  );

  assert.ok(capturedInvocation, 'Expected ctx.compute.invoke to return an invocation record');
  assert.equal(capturedInvocation.modelArtifactDigest, artifactDigest);
  assert.equal((capturedInvocation.result as { predictedEtaMin: number }).predictedEtaMin, 28.8);

  const trace = await new ExecutionTrace(f.db, f.metadata).read(operatorAccess, 'Eigos', { taskId });
  const computeEvents = trace.events.filter(event => event.kind === 'compute');
  assert.equal(computeEvents.length, 1, `Expected 1 compute ExecutionTrace event, got ${computeEvents.length}`);
  const computeEvent = computeEvents[0]!;
  assert.equal(computeEvent.kind, 'compute');
  assert.equal(computeEvent.invocationId, capturedInvocation.invocationId);
  assert.equal(computeEvent.endpointRid, endpoint.rid);
  assert.equal(computeEvent.endpointName, 'trace-eta-endpoint');
  assert.equal(computeEvent.modelArtifactDigest, artifactDigest);
  assert.equal(computeEvent.status, 'succeeded');
  assert.ok(computeEvent.inputDigest.length > 0);
  assert.ok(computeEvent.outputDigest && computeEvent.outputDigest.length > 0);

  // 2. Verify BUILDER_SERVICE_NAMES & real /mcp/builder vs consumer /mcp tool isolation
  for (const serviceName of COMPUTE_ML_BUILDER_SERVICES) {
    assert.ok(BUILDER_SERVICE_NAMES.has(serviceName), `BUILDER_SERVICE_NAMES must include ${serviceName}`);
  }

  const connection = await testConnection(folder);
  const betaConnection = join(folder, 'beta-amap.json');
  const { owner: _owner, ...shared } = JSON.parse(await readFile(connection, 'utf8'));
  await writeFile(betaConnection, JSON.stringify(shared), { mode: 0o600 });

  const gateway = g = await accountGateway(f, {
    signup: 'invite',
    env: { EIGOS_BETA_AMAP_CONNECTION_FILE: betaConnection },
    amapFetch: fakeAmap(amapCalls),
    hostOptions: {
      compute: { allowLocalHttp: true, secrets },
    },
  });
  await syncAccountGrants(f.db, f.model);

  const connectMcp = async (path: string, token: string) => {
    const client = new Client({ name: 'f020-mcp-client', version: '1.0.0' });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(new URL(gateway.url + path), {
      requestInit: { headers: { Authorization: 'Bearer ' + token } },
    }));
    return client;
  };

  // Operator token on /mcp/builder sees ALL 22 Compute/ML tools and can invoke them live
  const builderOwner = gateway.owner('f020-builder-operator');
  await setGrants(f.db, builderOwner, [
    ...businessGrants(f.model),
    { resource: 'Eigos', permission: 'view_definition' },
    { resource: 'Eigos', permission: 'edit_definition' },
    { resource: 'Eigos', permission: 'manage_definition' },
  ]);
  const operatorToken = await gateway.token('f020-builder-operator', {
    azp: 'existing-client',
    aud: gateway.config.PUBLIC_URL,
    scope: 'ontology:read ontology:write tasks:read tasks:write',
  });
  const builderClient = await connectMcp('/mcp/builder', operatorToken);
  const builderToolNames = new Set((await builderClient.listTools()).tools.map(tool => tool.name));
  for (const serviceName of COMPUTE_ML_BUILDER_SERVICES) {
    assert.ok(builderToolNames.has(`ontology_${serviceName}`), `/mcp/builder must expose ontology_${serviceName}`);
  }

  const mcpRun = await builderClient.callTool({
    name: 'ontology_register_training_run',
    arguments: {
      modelName: 'builder-mcp-model',
      targetVersion: '1.0.0',
      status: 'queued',
    },
  });
  assert.equal(mcpRun.isError, undefined, JSON.stringify(mcpRun));
  const createdRunId = (parseToolJson(mcpRun) as { id: string }).id;
  assert.ok(createdRunId);

  const mcpListRuns = await builderClient.callTool({
    name: 'ontology_list_training_runs',
    arguments: { modelName: 'builder-mcp-model' },
  });
  assert.equal(mcpListRuns.isError, undefined, JSON.stringify(mcpListRuns));
  assert.equal((parseToolJson(mcpListRuns) as { items: Array<{ id: string }> }).items[0]?.id, createdRunId);

  const mcpEndpoint = await builderClient.callTool({
    name: 'ontology_register_compute_endpoint',
    arguments: {
      name: 'builder-mcp-scorer',
      version: '1.0.0',
      kind: 'ml_model',
      endpointUrl: `${scorer.baseUrl}/score`,
      healthUrl: `${scorer.baseUrl}/health`,
      secretRef: 'ml/trace-scorer',
    },
  });
  assert.equal(mcpEndpoint.isError, undefined, JSON.stringify(mcpEndpoint));
  const mcpProbe = await builderClient.callTool({
    name: 'ontology_probe_compute_endpoint',
    arguments: { endpointName: 'builder-mcp-scorer', endpointVersion: '1.0.0' },
  });
  assert.equal(mcpProbe.isError, undefined, JSON.stringify(mcpProbe));
  assert.equal((parseToolJson(mcpProbe) as { healthy: boolean }).healthy, true);

  // PR #372 P2 #1: malformed _ontology must be rejected BEFORE touching OntologyServiceCache
  let cacheGets = 0;
  const mockCache = {
    get(name: string) {
      cacheGets += 1;
      return new Map([[name, true]]);
    },
  };
  const defaultMap = new Map([['Eigos', true]]);
  assert.equal(resolveBuilderServiceNamespace(mockCache, defaultMap, undefined), defaultMap);
  assert.equal(cacheGets, 0);
  for (const invalidOntology of ['../evil', 'bad ontology!', '1startsWithDigit', 'Eigos/sub', 'a'.repeat(81), '']) {
    assert.throws(
      () => resolveBuilderServiceNamespace(mockCache, defaultMap, invalidOntology),
      (err: unknown) => err instanceof Error && err.name === 'ZodError',
      `Expected malformed _ontology ${JSON.stringify(invalidOntology)} to be rejected`,
    );
  }
  assert.equal(cacheGets, 0, 'Malformed _ontology must never call serviceCache.get(...)');
  const resolvedValid = resolveBuilderServiceNamespace(mockCache, defaultMap, 'CustomOntology2');
  assert.equal(cacheGets, 1);
  assert.equal(resolvedValid.get('CustomOntology2'), true);

  const malformedOntologyMcp = await builderClient.callTool({
    name: 'ontology_list_training_runs',
    arguments: { _ontology: '../evil' },
  });
  assert.equal(malformedOntologyMcp.isError, true, 'Live /mcp/builder must reject malformed _ontology');

  // Beta member token on /mcp sees ZERO Compute/ML builder tools and is rejected with 403 on /mcp/builder
  const beta = await gateway.login('f020-beta-member', 'f020-beta@example.test');
  const inviteCode = await gateway.accounts.invite('f020-beta@example.test', 24);
  await gateway.form('activate', beta.cookie, new URLSearchParams({ code: inviteCode }));
  const tokenRes = await gateway.form('agent-token', beta.cookie);
  const flashCookie = tokenRes.headers.getSetCookie().find(v => v.startsWith('__Host-eigos-account-token='))?.split(';')[0];
  assert.ok(flashCookie);
  const tokenHtml = await (await fetch(`${gateway.url}/account`, {
    headers: { Cookie: `${beta.cookie}; ${flashCookie}` },
  })).text();
  const agentToken = tokenHtml.match(/id="agent-token" readonly value="(eigos_agent_[A-Za-z0-9_-]{43})"/)?.[1];
  assert.ok(agentToken);

  const betaMcpClient = await connectMcp('/mcp', agentToken);
  const betaToolNames = new Set((await betaMcpClient.listTools()).tools.map(tool => tool.name));
  for (const serviceName of COMPUTE_ML_BUILDER_SERVICES) {
    assert.equal(
      betaToolNames.has(`ontology_${serviceName}`),
      false,
      `Consumer /mcp must NOT expose builder Compute/ML tool ontology_${serviceName}`,
    );
  }

  const forbiddenBuilderRes = await fetch(`${gateway.url}/mcp/builder`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${agentToken}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  assert.equal(forbiddenBuilderRes.status, 403);
});
