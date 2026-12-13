import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../apps/gateway/app.js';
import { jwtVerifier } from '../apps/gateway/auth.js';
import { HEALTH_ROUTE, PREDICT_ROUTE, RELOAD_ROUTE } from '../apps/compute-ml/server.js';
import { ensureAccountProviderCredentialsTable } from '../packages/capabilities/didi/account-credentials.js';
import { ensurePeerA2ATables } from '../packages/capabilities/peer-a2a/schema.js';
import { REPLAN_FEATURE_SPEC_DIGEST, generateMultiLegReplanCandidates } from '../packages/capabilities/scheduling/multi-leg-replan-candidates.js';
import {
  DEFAULT_REPLAN_MODEL_NAME,
  generateBootstrapReplanDataset,
  scoreReplanCandidates,
  trainReplanRankerModel,
} from '../packages/capabilities/scheduling/multi-leg-replan-model.js';
import {
  DEFAULT_MULTILEG_REPLAN_ENDPOINT_NAME,
  multiLegTripFunctions,
  normalizeTripLegs,
} from '../packages/capabilities/scheduling/multi-leg-trip.js';
import { readConfig } from '../packages/core/config.js';
import { Conflict, digest } from '../packages/core/identity.js';
import {
  multiLegTripActions,
  multiLegTripFunctionNames,
  multiLegTripRecordSchema,
  multiLegTripType,
  rankMultiLegTripReplansResultSchema,
  type CreateMultiLegTripInput,
} from '../packages/ontology/multi-leg-trip.js';
import { Ontology } from '../packages/ontology/model.js';
import { Access, businessGrants, setGrants } from '../packages/runtime/access.js';
import type {
  ComputeInvocationRecord,
  EndpointModelBindingTransitionResult,
  PredictionOutcomeRecord,
} from '../packages/runtime/compute-registry.js';
import { Database } from '../packages/runtime/database.js';
import { canReuseProjectionInPlace, Metadata, type PublishedOntology } from '../packages/runtime/metadata.js';
import { assertOwnerIsolation, installOwnerIsolation } from '../packages/runtime/owner-isolation.js';
import { OntologyClient, OntologyHttpError } from '../packages/sdk/client.js';
import { businessDefinition } from '../packages/solutions/eigos/definition.js';
import { eigosInstallation } from '../packages/solutions/eigos/installation.js';
import { grantVmRuntime } from '../packages/solutions/eigos/vm-role.js';
import {
  runBootstrapMultilegMlLoop,
  runRetrainMultilegMlLoop,
} from '../scripts/ml/bootstrap-multileg-ml-loop.js';
import { portalEnv } from './account-env.js';
import { fakeIdentityProvider } from './account-harness.js';

const baseDbUrl = process.env.EIGOS_TEST_DATABASE_URL!;

interface SpawnedComputeProcess {
  child: ChildProcess;
  baseUrl: string;
  port: number;
  readyPayload: Record<string, unknown>;
  stop: () => Promise<void>;
}

async function spawnComputeServer(envOverrides: Record<string, string>): Promise<SpawnedComputeProcess> {
  const child = spawn(process.execPath, ['--import', 'tsx', 'apps/compute-ml/main.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      EIGOS_ML_COMPUTE_HOST: '127.0.0.1',
      EIGOS_ML_COMPUTE_PORT: '0',
      ...envOverrides,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdoutBuf = '';
  let stderrBuf = '';

  const readyPayload = await new Promise<Record<string, unknown>>((resolveReady, rejectReady) => {
    const timer = setTimeout(() => {
      rejectReady(new Error(`Compute server startup timeout. stdout=${stdoutBuf} stderr=${stderrBuf}`));
    }, 15_000);

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8');
      for (const line of stdoutBuf.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          const parsed = JSON.parse(trimmed) as Record<string, unknown>;
          if (parsed.event === 'compute_ml_ready' && typeof parsed.baseUrl === 'string') {
            clearTimeout(timer);
            resolveReady(parsed);
            return;
          }
        } catch {
          // Wait for complete JSON line
        }
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
    });

    child.once('exit', (code) => {
      clearTimeout(timer);
      rejectReady(new Error(`Compute server exited early (code=${code}). stderr=${stderrBuf}`));
    });
  });

  const stop = async () => {
    if (child.exitCode !== null) return;
    await new Promise<void>((resolveExit) => {
      const killTimer = setTimeout(() => {
        child.kill('SIGKILL');
      }, 5_000);
      child.once('exit', () => {
        clearTimeout(killTimer);
        resolveExit();
      });
      child.kill('SIGTERM');
    });
  };

  return {
    child,
    baseUrl: String(readyPayload.baseUrl),
    port: Number(readyPayload.port),
    readyPayload,
    stop,
  };
}

function buildTokyoOsakaTripInput(tripId: string): CreateMultiLegTripInput & { id: string } {
  const peerDinnerDigest = digest({
    session: `coord-osaka-omakase-${tripId}`,
    venue: 'Sushi Harasho',
    start: '2027-06-14T19:15:00+09:00',
  });
  return {
    id: tripId,
    title: `Tokyo -> Osaka -> Tokyo Executive Trip (${tripId})`,
    homeTimeZone: 'Asia/Tokyo',
    startDate: '2027-06-14',
    endDate: '2027-06-16',
    legs: [
      {
        legId: 'transfer-0',
        kind: 'transfer',
        title: 'DiDi Transfer Marunouchi -> Haneda Airport',
        city: 'Tokyo',
        originCity: 'Tokyo',
        destinationCity: 'Tokyo',
        startAt: '2027-06-14T14:00:00+09:00',
        endAt: '2027-06-14T14:40:00+09:00',
        minBufferAfterMinutes: 15,
        bookingStatus: 'booked',
      },
      {
        legId: 'flight-1',
        kind: 'flight',
        title: 'ANA NH985 Tokyo HND -> Osaka ITM',
        city: 'Osaka',
        originCity: 'Tokyo',
        destinationCity: 'Osaka',
        startAt: '2027-06-14T16:00:00+09:00',
        endAt: '2027-06-14T17:15:00+09:00',
        minBufferAfterMinutes: 45,
        bookingStatus: 'booked',
        externalRef: {
          provider: 'Fliggy',
          flightNumber: 'NH985',
          departureAirport: 'HND',
          arrivalAirport: 'ITM',
          bookingReference: `ANA-NH985-${tripId}`,
        },
      },
      {
        legId: 'transfer-1',
        kind: 'transfer',
        title: 'DiDi Transfer ITM Airport -> Conrad Osaka',
        city: 'Osaka',
        originCity: 'Osaka',
        destinationCity: 'Osaka',
        startAt: '2027-06-14T18:00:00+09:00',
        endAt: '2027-06-14T18:45:00+09:00',
        minBufferAfterMinutes: 15,
        bookingStatus: 'handoff_ready',
        externalRef: {
          provider: 'Didi',
          originPlace: 'Osaka Itami Airport Terminal',
          destinationPlace: 'Conrad Osaka Nakanoshima',
        },
      },
      {
        legId: 'hotel-osaka',
        kind: 'hotel',
        title: 'Conrad Osaka (2 nights)',
        city: 'Osaka',
        startAt: '2027-06-14T15:00:00+09:00',
        endAt: '2027-06-16T11:00:00+09:00',
        bookingStatus: 'booked',
        externalRef: {
          provider: 'Fliggy',
          hotelName: 'Conrad Osaka',
          latestCheckInAt: '2027-06-14T20:30:00+09:00',
        },
      },
      {
        legId: 'dinner-osaka-a2a',
        kind: 'dinner',
        title: 'Peer A2A Omakase Dinner at Sushi Harasho',
        city: 'Osaka',
        startAt: '2027-06-14T19:15:00+09:00',
        endAt: '2027-06-14T21:00:00+09:00',
        minBufferAfterMinutes: 15,
        bookingStatus: 'booked',
        externalRef: {
          provider: 'PeerA2A',
          venueName: 'Sushi Harasho',
          coordinationSessionId: `coord-osaka-omakase-${tripId}`,
          termsDigest: peerDinnerDigest,
        },
      },
      {
        legId: 'activity-night-walk',
        kind: 'activity',
        title: 'Nakanoshima Riverside Gallery Walk',
        city: 'Osaka',
        startAt: '2027-06-14T21:15:00+09:00',
        endAt: '2027-06-14T22:15:00+09:00',
        minBufferAfterMinutes: 15,
        bookingStatus: 'planned',
      },
      {
        legId: 'flight-2',
        kind: 'flight',
        title: 'ANA NH026 Osaka ITM -> Tokyo HND',
        city: 'Tokyo',
        originCity: 'Osaka',
        destinationCity: 'Tokyo',
        startAt: '2027-06-16T14:00:00+09:00',
        endAt: '2027-06-16T15:15:00+09:00',
        minBufferAfterMinutes: 45,
        bookingStatus: 'booked',
      },
    ],
  };
}

const DELAY_150M_DISRUPTION = {
  legId: 'flight-1',
  newStartAt: '2027-06-14T18:30:00+09:00',
  newEndAt: '2027-06-14T19:45:00+09:00',
  reason: 'Severe ATC weather delay +150m on NH985',
  estimatedRebookCostCny: 680,
  didiEstimateCny: 160,
  alternativeFlights: [
    {
      flightNumber: 'JL127',
      startAt: '2027-06-14T16:35:00+09:00',
      endAt: '2027-06-14T17:50:00+09:00',
      incrementalCostCny: 740,
    },
    {
      flightNumber: 'NH033',
      startAt: '2027-06-14T17:15:00+09:00',
      endAt: '2027-06-14T18:30:00+09:00',
      incrementalCostCny: 420,
    },
  ],
} as const;

async function fetchHealthz(baseUrl: string): Promise<{
  status: number;
  activeHeader: string | null;
  body: Record<string, unknown>;
}> {
  const res = await fetch(`${baseUrl}${HEALTH_ROUTE}`);
  const body = (await res.json()) as Record<string, unknown>;
  return {
    status: res.status,
    activeHeader: res.headers.get('x-mdn-active-model-digest'),
    body,
  };
}

test('Production createApp keeps allowLocalHttp strictly disabled (SSRF fail-closed) and MultiLegTrip v67 preserves in-place projection reuse', async (t) => {
  const schema = 'eigos_ml_ssrf_' + randomUUID().replaceAll('-', '').slice(0, 14);
  const db = new Database(baseDbUrl, schema);
  let server: ReturnType<ReturnType<typeof createApp>['app']['listen']> | undefined;

  t.after(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await db.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
    await db.close();
  });

  await db.query(`CREATE SCHEMA "${schema}"`);
  await db.initialize();
  await ensureAccountProviderCredentialsTable(db);
  await ensurePeerA2ATables(db);

  const installation = await eigosInstallation();
  const metadata = new Metadata(db, installation.model.document.id);
  const bindings = installation.assemble(db);
  await setGrants(db, 'deployment', [{ resource: 'Eigos', permission: 'manage_definition' }]);
  const deployAccess = await Access.load(db, { owner: 'deployment', scopes: [] });
  const published = await metadata.publish(businessDefinition, bindings, deployAccess);

  // Verify v66 -> v67 backward-compatible optional ML provenance additions keep in-place projection reuse true
  const preV67Def = structuredClone(businessDefinition);
  preV67Def.version = '66';
  const mltObj = preV67Def.objectTypes.find((o) => o.apiName === multiLegTripType);
  assert.ok(mltObj, 'Expected MultiLegTrip object type in businessDefinition');
  for (const field of [
    'lastComputeInvocationId',
    'lastModelArtifactDigest',
    'lastModelName',
    'lastModelVersion',
    'lastModelBindingId',
  ]) {
    delete mltObj.properties[field];
  }
  const preV67Ontology = new Ontology(preV67Def);
  const preV67Baseline = Object.assign(preV67Ontology, {
    release: published.release,
    projection: published.projection,
    bindings: published.bindings,
    runtimeId: published.runtimeId,
  }) as unknown as PublishedOntology;
  assert.equal(
    canReuseProjectionInPlace(preV67Baseline, new Ontology(businessDefinition)),
    true,
    'Adding optional ML provenance properties to MultiLegTrip must preserve canReuseProjectionInPlace === true',
  );

  // Build production default createApp WITHOUT hostOptions.compute.allowLocalHttp
  const config = readConfig(portalEnv);
  const identity = await fakeIdentityProvider(config);
  const operatorSub = 'ssrf-guard-operator';
  const operatorOwner = digest([config.OAUTH_ISSUER!, identity.tenant, operatorSub]);
  await setGrants(db, operatorOwner, [
    ...businessGrants(published),
    { resource: 'Eigos', permission: 'view_definition' },
    { resource: 'Eigos', permission: 'edit_definition' },
    { resource: 'Eigos', permission: 'manage_definition' },
  ]);

  const gateway = createApp(
    config,
    db,
    async () => {
      throw new Error('Not used in SSRF boundary test');
    },
    jwtVerifier(config.OAUTH_ISSUER!, config.PUBLIC_URL, identity.jwks, config.OAUTH_TENANT_CLAIM, config.PUBLIC_URL + '/mcp'),
  );
  server = gateway.app.listen(0, '127.0.0.1');
  server.keepAliveTimeout = 60_000;
  server.headersTimeout = 65_000;
  await new Promise<void>((resolve) => server!.once('listening', resolve));
  const port = (server.address() as AddressInfo).port;
  const gatewayUrl = `http://127.0.0.1:${port}`;
  const token = await identity.sign(
    {
      [config.OAUTH_TENANT_CLAIM]: identity.tenant,
      azp: 'existing-client',
      scope: 'ontology:read ontology:write tasks:read tasks:write',
    },
    operatorSub,
    config.PUBLIC_URL,
  );
  const client = new OntologyClient({ baseUrl: gatewayUrl, token, ontology: 'Eigos' });

  // Registering a loopback HTTP compute endpoint on default production createApp MUST fail closed (400 SSRF/HTTPS)
  await assert.rejects(
    () =>
      client.registerComputeEndpoint({
        name: DEFAULT_MULTILEG_REPLAN_ENDPOINT_NAME,
        version: '1.0.0',
        kind: 'ml_model',
        endpointUrl: `http://127.0.0.1:3271${PREDICT_ROUTE}`,
        reloadUrl: `http://127.0.0.1:3271${RELOAD_ROUTE}`,
        healthUrl: `http://127.0.0.1:3271${HEALTH_ROUTE}`,
        requireVerifiedReload: true,
        boundFunctions: [multiLegTripFunctionNames.rankReplans],
      }),
    (err: unknown) => err instanceof OntologyHttpError && err.status === 400,
    'Default production createApp MUST reject loopback HTTP compute endpoints (allowLocalHttp=false)',
  );
});

test('ZERO-MOCK dual-process PG17 (non-privileged VM role + RLS) + Gateway + apps/compute-ml closed loop: v1.0.0 -> outcomes -> retrain v1.1.0 -> atomic live reload -> rollback v1.0.0', async (t) => {
  const schema = 'eigos_ml_e2e_' + randomUUID().replaceAll('-', '').slice(0, 14);
  const role = 'eigos_ml_e2e_rt_' + randomUUID().replaceAll('-', '').slice(0, 10);
  const workDir = await mkdtemp(join(tmpdir(), 'eigos-ml-e2e-closed-loop-'));
  const artifactDir = join(workDir, 'artifacts');
  const computeToken = 'e2e-live-compute-bearer-' + randomUUID();
  const secretRef = 'eigos_ml_compute_token';

  const adminDb = new Database(baseDbUrl, schema);
  let vmDb: Database | undefined;
  let gatewayServer: ReturnType<ReturnType<typeof createApp>['app']['listen']> | undefined;
  let computeProc: SpawnedComputeProcess | undefined;

  t.after(async () => {
    if (gatewayServer) {
      await new Promise<void>((resolve) => gatewayServer!.close(() => resolve()));
    }
    if (computeProc) {
      await computeProc.stop();
    }
    if (vmDb) {
      await vmDb.close().catch(() => {});
    }
    await adminDb.query(`REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA "${schema}" FROM "${role}"`).catch(() => {});
    await adminDb.query(`REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA "${schema}" FROM "${role}"`).catch(() => {});
    await adminDb.query(`REVOKE USAGE ON SCHEMA "${schema}" FROM "${role}"`).catch(() => {});
    await adminDb.query(`DROP ROLE IF EXISTS "${role}"`).catch(() => {});
    await adminDb.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
    await adminDb.close();
    await rm(workDir, { recursive: true, force: true });
  });

  // 1. Provision PG17 schema, publish Eigos v67, install Owner RLS, and create least-privilege VM runtime role
  await adminDb.query(`CREATE SCHEMA "${schema}"`);
  await adminDb.initialize();
  await ensureAccountProviderCredentialsTable(adminDb);
  await ensurePeerA2ATables(adminDb);

  const installation = await eigosInstallation();
  const metadata = new Metadata(adminDb, installation.model.document.id);
  const bindings = installation.assemble(adminDb);
  await setGrants(adminDb, 'deployment', [{ resource: 'Eigos', permission: 'manage_definition' }]);
  const deployAccess = await Access.load(adminDb, { owner: 'deployment', scopes: [] });
  const published = await metadata.publish(businessDefinition, bindings, deployAccess);
  assert.equal(published.document.version, businessDefinition.version);

  await installOwnerIsolation(adminDb);
  await adminDb.query(
    `CREATE ROLE "${role}" LOGIN PASSWORD 'synthetic-e2e-ml-pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`,
  );
  await adminDb.transaction((client) => grantVmRuntime(adminDb, role, client));

  const config = readConfig(portalEnv);
  const identity = await fakeIdentityProvider(config);
  const subA = 'ml-e2e-owner-a';
  const subB = 'ml-e2e-owner-b';
  const ownerA = digest([config.OAUTH_ISSUER!, identity.tenant, subA]);
  const ownerB = digest([config.OAUTH_ISSUER!, identity.tenant, subB]);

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
  vmUrl.password = 'synthetic-e2e-ml-pw';
  vmDb = new Database(vmUrl.href, schema, adminDb.runtimeId, vmUrl.href, true);
  await assertOwnerIsolation(vmDb);

  // 2. Train deterministic immutable v1.0.0 artifact offline and start real spawned apps/compute-ml process
  const v10TrainedAt = '2026-12-09T00:00:00.000Z';
  const bootDataset = generateBootstrapReplanDataset(42, 96);
  const initialV10 = trainReplanRankerModel(bootDataset.samples, {
    modelName: DEFAULT_REPLAN_MODEL_NAME,
    modelVersion: '1.0.0',
    l2Lambda: 0.1,
    cvFolds: 5,
    seed: 42,
    trainedAt: v10TrainedAt,
  });
  const v10Path = join(artifactDir, 'replan-ranker-v1.0.0.json');
  await writeFile(join(workDir, '.init'), 'ok', 'utf8');
  await rm(join(workDir, '.init'));
  // Ensure artifactDir exists before writing v1.0.0
  const { mkdir } = await import('node:fs/promises');
  await mkdir(artifactDir, { recursive: true });
  await writeFile(v10Path, JSON.stringify(initialV10, null, 2) + '\n', { encoding: 'utf8', mode: 0o644 });

  computeProc = await spawnComputeServer({
    EIGOS_ML_ARTIFACT_DIR: artifactDir,
    EIGOS_ML_ARTIFACT_PATH: v10Path,
    EIGOS_ML_ARTIFACT_DIGEST: initialV10.artifactDigest,
    EIGOS_ML_COMPUTE_TOKEN: computeToken,
  });

  const initialHealth = await fetchHealthz(computeProc.baseUrl);
  assert.equal(initialHealth.status, 200);
  assert.equal(initialHealth.activeHeader, initialV10.artifactDigest);
  assert.equal(initialHealth.body.healthy, true);
  assert.equal(initialHealth.body.status, 'ok');
  assert.equal(initialHealth.body.modelVersion, '1.0.0');
  assert.equal(initialHealth.body.requestCount, 0);

  // 3. Start real EIGOS Gateway backed by the non-privileged VM runtime role (with test-scoped allowLocalHttp ONLY in harness)
  const secrets = {
    get: async (ref: string) => {
      if (ref === secretRef) return computeToken;
      throw new Error(`Unknown secretRef: ${ref}`);
    },
  };
  const gateway = createApp(
    config,
    vmDb,
    async () => {
      throw new Error('No external DiDi source needed for ML replan closed loop');
    },
    jwtVerifier(config.OAUTH_ISSUER!, config.PUBLIC_URL, identity.jwks, config.OAUTH_TENANT_CLAIM, config.PUBLIC_URL + '/mcp'),
    {},
    {},
    {
      compute: {
        allowLocalHttp: true,
        secrets,
      },
    },
  );
  gatewayServer = gateway.app.listen(0, '127.0.0.1');
  gatewayServer.keepAliveTimeout = 60_000;
  gatewayServer.headersTimeout = 65_000;
  await new Promise<void>((resolve) => gatewayServer!.once('listening', resolve));
  const gatewayPort = (gatewayServer.address() as AddressInfo).port;
  const gatewayUrl = `http://127.0.0.1:${gatewayPort}`;

  const tokenA = await identity.sign(
    {
      [config.OAUTH_TENANT_CLAIM]: identity.tenant,
      azp: 'existing-client',
      scope: 'ontology:read ontology:write tasks:read tasks:write',
    },
    subA,
    config.PUBLIC_URL,
  );
  const tokenB = await identity.sign(
    {
      [config.OAUTH_TENANT_CLAIM]: identity.tenant,
      azp: 'existing-client',
      scope: 'ontology:read ontology:write tasks:read tasks:write',
    },
    subB,
    config.PUBLIC_URL,
  );
  const clientA = new OntologyClient({ baseUrl: gatewayUrl, token: tokenA, ontology: 'Eigos' });
  const clientB = new OntologyClient({ baseUrl: gatewayUrl, token: tokenB, ontology: 'Eigos' });

  // 4. Run real operator bootstrap CLI pipeline (register_compute_endpoint + register_training_run + complete_training_run + register_model_artifact + bind_endpoint_model verified reload)
  const bootstrapRes = await runBootstrapMultilegMlLoop({
    gatewayUrl,
    token: tokenA,
    ontology: 'Eigos',
    artifactDir,
    artifactOutPath: v10Path,
    endpointBaseUrl: computeProc.baseUrl,
    endpointName: DEFAULT_MULTILEG_REPLAN_ENDPOINT_NAME,
    endpointVersion: '1.0.0',
    secretRef,
    modelName: DEFAULT_REPLAN_MODEL_NAME,
    modelVersion: '1.0.0',
    seed: 42,
    l2Lambda: 0.1,
    scenarioCount: 96,
    cvFolds: 5,
    trainedAt: v10TrainedAt,
    apolloDeliveryId: 'apollo-e2e-tokyo-v1.0.0',
  });

  const v10Digest = bootstrapRes.artifact.artifactDigest;
  assert.equal(v10Digest, initialV10.artifactDigest);
  assert.equal(bootstrapRes.endpoint.name, DEFAULT_MULTILEG_REPLAN_ENDPOINT_NAME);
  assert.equal(bootstrapRes.endpoint.kind, 'ml_model');
  assert.equal(bootstrapRes.endpoint.requireVerifiedReload, true);
  assert.deepEqual(bootstrapRes.endpoint.boundFunctions, [multiLegTripFunctionNames.rankReplans]);
  assert.equal(bootstrapRes.trainingRun.status, 'succeeded');
  assert.equal(bootstrapRes.registeredArtifact.artifactDigest, v10Digest);
  assert.ok(bootstrapRes.binding, 'Expected verified initial model binding');
  assert.equal(bootstrapRes.binding.binding.bindingStatus, 'active');
  assert.equal(bootstrapRes.binding.binding.artifactDigest, v10Digest);
  assert.equal(bootstrapRes.binding.binding.reloadReceipt?.verifiedDigest, v10Digest);

  // 1-byte tamper re-registration for same (modelName, modelVersion) MUST fail closed with 409 Conflict
  const tamperedV10Digest = createHash('sha256').update(v10Digest + ':1byte-tamper').digest('hex');
  await assert.rejects(
    () =>
      clientA.registerModelArtifact({
        artifactDigest: tamperedV10Digest,
        modelName: DEFAULT_REPLAN_MODEL_NAME,
        modelVersion: '1.0.0',
        artifactKind: 'weights_bundle',
        artifactUri: bootstrapRes.artifactUri,
        trainingRunId: bootstrapRes.trainingRun.id,
        evalSummary: bootstrapRes.artifact.metrics,
      }),
    (err: unknown) => err instanceof OntologyHttpError && err.status === 409,
    '1-byte tamper re-registration for existing (modelName, modelVersion) must fail closed with 409 Conflict',
  );

  // Live probe must confirm healthy + matched digestParity
  const probeV10 = await clientA.probeComputeEndpoint<{
    healthy: boolean;
    digestParity: string;
    digestMatched: boolean;
  }>({ endpointId: bootstrapRes.endpoint.id });
  assert.equal(probeV10.healthy, true);
  assert.equal(probeV10.digestParity, 'matched');
  assert.equal(probeV10.digestMatched, true);

  const createTraceTask = async (label: string): Promise<string> => {
    const taskId = randomUUID();
    const requestId = `req-${label}-${randomUUID().slice(0, 8)}`;
    await vmDb!.withOwner(ownerA, () =>
      vmDb!.query(
        `INSERT INTO "${schema}".tasks (id, owner, request_id, input_digest, input, release, scopes, state, ontology)
         VALUES ($1, $2, $3, $4, '{}'::jsonb, $5, '["ontology:read","ontology:write","tasks:read","tasks:write"]'::jsonb, 'completed', 'Eigos')`,
        [taskId, ownerA, requestId, digest(requestId), published.release],
      ),
    );
    return taskId;
  };

  // 5. Create real MultiLegTrip #1 and execute real Ontology Function rankMultiLegTripReplans (+150m flight delay)
  const trip1Input = buildTokyoOsakaTripInput('trip-e2e-ml-01');
  await clientA.apply({
    action: multiLegTripActions.create,
    requestId: 'req-e2e-create-trip-1',
    input: trip1Input,
  });
  const trip1Ref = { type: multiLegTripType, id: trip1Input.id };
  const task1Id = await createTraceTask('rank-v10');

  const healthBeforeInv1 = await fetchHealthz(computeProc.baseUrl);
  const reqCountBefore1 = Number(healthBeforeInv1.body.requestCount);

  const rawRank1 = await clientA.evaluate(
    multiLegTripFunctionNames.rankReplans,
    {
      trip: trip1Ref,
      ...DELAY_150M_DISRUPTION,
    },
    { taskId: task1Id },
  );
  const rank1 = rankMultiLegTripReplansResultSchema.parse(rawRank1);

  const healthAfterInv1 = await fetchHealthz(computeProc.baseUrl);
  assert.equal(
    Number(healthAfterInv1.body.requestCount),
    reqCountBefore1 + 1,
    'apps/compute-ml /healthz requestCount MUST increment on real rankMultiLegTripReplans invocation',
  );

  assert.ok(rank1.proposals.length >= 4, `Expected >=4 ranked proposals, got ${rank1.proposals.length}`);
  assert.equal(rank1.computeProvenance.modelArtifactDigest, v10Digest);
  assert.equal(rank1.computeProvenance.servedModelArtifactDigest, v10Digest);
  assert.equal(rank1.computeProvenance.modelName, DEFAULT_REPLAN_MODEL_NAME);
  assert.equal(rank1.computeProvenance.modelVersion, '1.0.0');
  assert.equal(rank1.computeProvenance.modelBindingId, bootstrapRes.binding.binding.id);
  assert.equal(rank1.computeProvenance.featureSpecDigest, REPLAN_FEATURE_SPEC_DIGEST);

  const inv1Id = rank1.computeProvenance.invocationId;
  for (const prop of rank1.proposals) {
    assert.equal(prop.computeInvocationId, inv1Id);
    assert.equal(prop.modelArtifactDigest, v10Digest);
    assert.equal(prop.modelName, DEFAULT_REPLAN_MODEL_NAME);
    assert.equal(prop.modelVersion, '1.0.0');
    assert.equal(prop.modelBindingId, bootstrapRes.binding.binding.id);
    assert.ok(typeof prop.predictedAdoptProbability === 'number' && prop.predictedAdoptProbability > 0 && prop.predictedAdoptProbability < 1);
    assert.ok(Array.isArray(prop.contributors) && prop.contributors.length === 4);
  }

  // Verify real PostgreSQL compute_invocations & append-only execution_trace(kind='compute') under vmDb + Foundry services
  const { rows: inv1PgRows } = await vmDb.withOwner(ownerA, () =>
    vmDb!.query<{
      id: string;
      status: string;
      function_name: string | null;
      model_artifact_digest: string | null;
      model_name: string | null;
      model_version: string | null;
      model_binding_id: string | null;
    }>(
      `SELECT id, status, function_name, model_artifact_digest, model_name, model_version, model_binding_id
         FROM "${schema}".compute_invocations
        WHERE id = $1`,
      [inv1Id],
    ),
  );
  assert.equal(inv1PgRows.length, 1);
  assert.equal(inv1PgRows[0]!.status, 'succeeded');
  assert.equal(inv1PgRows[0]!.function_name, multiLegTripFunctionNames.rankReplans);
  assert.equal(inv1PgRows[0]!.model_artifact_digest, v10Digest);
  assert.equal(inv1PgRows[0]!.model_name, DEFAULT_REPLAN_MODEL_NAME);
  assert.equal(inv1PgRows[0]!.model_version, '1.0.0');
  assert.equal(inv1PgRows[0]!.model_binding_id, bootstrapRes.binding.binding.id);

  const { rows: trace1PgRows } = await vmDb.withOwner(ownerA, () =>
    vmDb!.query<{ request_id: string | null; event: Record<string, unknown> }>(
      `SELECT request_id, event
         FROM "${schema}".execution_trace
        WHERE event->>'kind' = 'compute'
          AND event->>'invocationId' = $1`,
      [inv1Id],
    ),
  );
  assert.equal(trace1PgRows.length, 1, 'Expected 1 append-only execution_trace(kind=compute) row for inv1');
  assert.equal(trace1PgRows[0]!.event.modelArtifactDigest, v10Digest);
  assert.equal(trace1PgRows[0]!.event.servedModelArtifactDigest, v10Digest);
  assert.equal(trace1PgRows[0]!.event.servedDigestMismatch, false);
  assert.equal(trace1PgRows[0]!.event.functionName, multiLegTripFunctionNames.rankReplans);

  const svcTrace1 = await clientA.executionTrace<{
    events: Array<{ kind: string; invocationId?: string; modelArtifactDigest?: string; status?: string }>;
  }>({ taskId: task1Id });
  const svcComputeEvents1 = svcTrace1.events.filter((e) => e.kind === 'compute' && e.invocationId === inv1Id);
  assert.equal(svcComputeEvents1.length, 1);
  assert.equal(svcComputeEvents1[0]!.modelArtifactDigest, v10Digest);
  assert.equal(svcComputeEvents1[0]!.status, 'succeeded');

  // Unbound Ontology Function attempting to invoke eigos-multileg-replan-ranker MUST fail closed (409 Conflict)
  await assert.rejects(
    () =>
      clientA.invokeComputeEndpoint({
        endpointId: bootstrapRes.endpoint.id,
        functionName: multiLegTripFunctionNames.validate,
        input: { candidates: [] },
      }),
    (err: unknown) => err instanceof OntologyHttpError && err.status === 409,
    'Unbound Ontology function must fail closed with 409 Conflict when invoking compute endpoint',
  );

  // Owner B RLS isolation: zero visibility into Owner A compute_invocations & ml_prediction_outcomes
  const ownerBInvocations = await clientB.listComputeInvocations<{ items: unknown[] }>();
  assert.equal(ownerBInvocations.items.length, 0);
  await assert.rejects(
    () => clientB.getComputeInvocation(inv1Id),
    (err: unknown) => err instanceof OntologyHttpError && err.status === 404,
  );
  const { rows: [ownerBInvCount] } = await vmDb.withOwner(ownerB, () =>
    vmDb!.query<{ cnt: number }>(`SELECT count(*)::int AS cnt FROM "${schema}".compute_invocations`),
  );
  assert.equal(ownerBInvCount?.cnt, 0, 'Owner B must observe 0 compute_invocations under RLS');

  // 6. Execute real user Actions recording ground-truth outcomes into Foundry ml_prediction_outcomes
  // 6a. ApplyTripReplanProposal adopting Rank 2 (adopted_lower_rank, rankRegret = 1)
  const rank2Proposal = rank1.proposals.find((p) => p.rank === 2);
  assert.ok(rank2Proposal, 'Expected Rank 2 proposal in rankMultiLegTripReplans response');

  // P1 #1 regression: forged selectedRank, predictedAdoptProbability, or modelBindingId MUST fail closed with 409 Conflict
  await assert.rejects(
    () =>
      clientA.apply({
        action: multiLegTripActions.applyReplanProposal,
        requestId: 'req-e2e-forged-rank-trip1',
        input: {
          trip: trip1Ref,
          revision: rank1.revision,
          ...DELAY_150M_DISRUPTION,
          termsDigest: rank2Proposal.termsDigest,
          strategyKind: rank2Proposal.strategyKind,
          selectedRank: 1,
          predictedAdoptProbability: 0.99,
          computeInvocationId: inv1Id,
        },
      }),
    (err: unknown) => err instanceof OntologyHttpError && err.status === 409,
    'Forged selectedRank=1 / predictedAdoptProbability=0.99 on a Rank 2 proposal must fail closed with 409 Conflict',
  );
  await assert.rejects(
    () =>
      clientA.apply({
        action: multiLegTripActions.applyReplanProposal,
        requestId: 'req-e2e-forged-binding-trip1',
        input: {
          trip: trip1Ref,
          revision: rank1.revision,
          ...DELAY_150M_DISRUPTION,
          termsDigest: rank2Proposal.termsDigest,
          strategyKind: rank2Proposal.strategyKind,
          computeInvocationId: inv1Id,
          modelBindingId: randomUUID(),
        },
      }),
    (err: unknown) => err instanceof OntologyHttpError && err.status === 409,
    'Forged modelBindingId on ApplyTripReplanProposal must fail closed with 409 Conflict',
  );

  // Apply Rank 2 omitting caller-supplied rank/probability/binding: server MUST derive all metrics & provenance authoritatively from persisted compute_invocations!
  const applyRank2DecisionId = 'dec-apply-rank2-trip1';
  await clientA.apply({
    action: multiLegTripActions.applyReplanProposal,
    requestId: 'req-e2e-apply-rank2-trip1',
    input: {
      trip: trip1Ref,
      revision: rank1.revision,
      ...DELAY_150M_DISRUPTION,
      termsDigest: rank2Proposal.termsDigest,
      strategyKind: rank2Proposal.strategyKind,
      computeInvocationId: inv1Id,
      decisionId: applyRank2DecisionId,
    },
  });

  // Confirm MultiLegTrip persisted authoritative provenance from compute_invocations (even though caller omitted modelBindingId/selectedRank/etc.)
  const trip1Query = await clientA.query({
    type: multiLegTripType,
    where: { id: trip1Input.id },
    limit: 1,
  });
  assert.equal(trip1Query.items.length, 1);
  const trip1AfterApply = multiLegTripRecordSchema.parse(trip1Query.items[0]!.properties);
  assert.equal(trip1AfterApply.lastComputeInvocationId, inv1Id);
  assert.equal(trip1AfterApply.lastModelArtifactDigest, v10Digest);
  assert.equal(trip1AfterApply.lastModelName, DEFAULT_REPLAN_MODEL_NAME);
  assert.equal(trip1AfterApply.lastModelVersion, '1.0.0');
  assert.equal(trip1AfterApply.lastModelBindingId, bootstrapRes.binding.binding.id);
  const lastAppliedProposal = trip1AfterApply.replanProposals[trip1AfterApply.replanProposals.length - 1]!;
  assert.equal(lastAppliedProposal.rank, 2);
  assert.equal(lastAppliedProposal.predictedAdoptProbability, rank2Proposal.predictedAdoptProbability);
  assert.equal(lastAppliedProposal.modelBindingId, bootstrapRes.binding.binding.id);

  // Confirm get_compute_invocation(inv1Id, { includeOutcomes: true }), list_compute_outcomes, summarize_compute_outcomes
  const inv1WithOutcomes = await clientA.getComputeInvocation<
    ComputeInvocationRecord & { outcomes: PredictionOutcomeRecord[] }
  >(inv1Id, { includeOutcomes: true });
  assert.equal(inv1WithOutcomes.outcomes.length, 1);
  const rank2Outcome = inv1WithOutcomes.outcomes[0]!;
  assert.equal(rank2Outcome.outcomeLabel, 'adopted_lower_rank');
  assert.equal(rank2Outcome.linkedObjectType, multiLegTripType);
  assert.equal(rank2Outcome.linkedObjectId, trip1Input.id);
  assert.equal(rank2Outcome.decisionId, applyRank2DecisionId);
  assert.equal(rank2Outcome.modelArtifactDigest, v10Digest);
  assert.equal(rank2Outcome.errorMetrics.rankRegret, 1);
  assert.equal(rank2Outcome.errorMetrics.top1Hit, 0);
  assert.ok(rank2Outcome.idempotencyKey, 'Expected deterministic idempotencyKey on recorded outcome');

  const summaryAfterApply = await clientA.summarizeComputeOutcomes<{
    invocations: { succeeded: number };
    outcomes: { outcomeCount: number; outcomeLabelHistogram: Record<string, number> };
    errorMetrics: Record<string, { mean: number }>;
  }>({
    endpointName: DEFAULT_MULTILEG_REPLAN_ENDPOINT_NAME,
    modelArtifactDigest: v10Digest,
  });
  assert.equal(summaryAfterApply.invocations.succeeded, 1);
  assert.equal(summaryAfterApply.outcomes.outcomeCount, 1);
  assert.equal(summaryAfterApply.outcomes.outcomeLabelHistogram.adopted_lower_rank, 1);
  assert.equal(summaryAfterApply.errorMetrics.rankRegret?.mean, 1);

  // Replaying identical outcome idempotencyKey MUST return duplicate: true cleanly
  const replayOutcome = await clientA.recordComputeOutcome<PredictionOutcomeRecord & { duplicate?: boolean }>({
    invocationId: inv1Id,
    outcomeLabel: rank2Outcome.outcomeLabel!,
    actualValue: rank2Outcome.actualValue,
    errorMetrics: rank2Outcome.errorMetrics,
    linkedObjectType: rank2Outcome.linkedObjectType!,
    linkedObjectId: rank2Outcome.linkedObjectId!,
    decisionId: rank2Outcome.decisionId!,
    metadata: rank2Outcome.metadata,
    idempotencyKey: rank2Outcome.idempotencyKey!,
  });
  assert.equal(replayOutcome.duplicate, true);
  assert.equal(replayOutcome.id, rank2Outcome.id);

  // 6b. UpsertTripLeg modifying leg timing on trip1 records overridden_via_upsert automatically via lastComputeInvocationId
  const dinnerLeg = trip1AfterApply.legs.find((l) => l.legId === 'dinner-osaka-a2a')!;
  assert.ok(dinnerLeg);
  const shiftedDinnerStart = new Date(Date.parse(dinnerLeg.startAt) + 20 * 60_000).toISOString();
  const shiftedDinnerEnd = new Date(Date.parse(dinnerLeg.endAt) + 20 * 60_000).toISOString();
  await clientA.apply({
    action: multiLegTripActions.upsertLeg,
    requestId: 'req-e2e-upsert-override-trip1',
    input: {
      trip: trip1Ref,
      leg: {
        ...dinnerLeg,
        startAt: shiftedDinnerStart,
        endAt: shiftedDinnerEnd,
      },
    },
  });

  // 6c. RecordTripReplanOutcome records explicit post-trip ground truth with decisionId
  const postTripOutcomeInput = {
    trip: trip1Ref,
    arrivedOnTime: true,
    actualBufferMinutes: 28,
    replanSucceeded: true,
    decisionId: 'dec-post-trip-actual-01',
    observedAt: '2027-06-14T21:30:00+09:00',
    notes: 'Arrived cleanly at Conrad Osaka and made Peer A2A dinner',
  };
  await clientA.apply({
    action: multiLegTripActions.recordReplanOutcome,
    requestId: 'req-e2e-record-post-trip-outcome-1',
    input: postTripOutcomeInput,
  });

  // P1 #2 regression: retrying identical RecordTripReplanOutcome (fresh requestId, NO revision) must succeed idempotently without bumping trip revision or throwing 409!
  const trip1BeforeRetry = await clientA.query({
    type: multiLegTripType,
    where: { id: trip1Input.id },
    limit: 1,
  });
  const revBeforeRetry = trip1BeforeRetry.items[0]!.revision;
  const outcomesCountBeforeRetry = (
    await clientA.listComputeOutcomes<PredictionOutcomeRecord>({
      invocationId: inv1Id,
      outcomeLabel: 'replan_succeeded_on_time',
    })
  ).items.length;
  assert.equal(outcomesCountBeforeRetry, 1);

  await clientA.apply({
    action: multiLegTripActions.recordReplanOutcome,
    requestId: 'req-e2e-record-post-trip-outcome-1-retry',
    input: postTripOutcomeInput,
  });

  const trip1AfterRetry = await clientA.query({
    type: multiLegTripType,
    where: { id: trip1Input.id },
    limit: 1,
  });
  assert.equal(
    trip1AfterRetry.items[0]!.revision,
    revBeforeRetry,
    'Idempotent duplicate RecordTripReplanOutcome retry must NOT bump MultiLegTrip revision',
  );
  const outcomesCountAfterRetry = (
    await clientA.listComputeOutcomes<PredictionOutcomeRecord>({
      invocationId: inv1Id,
      outcomeLabel: 'replan_succeeded_on_time',
    })
  ).items.length;
  assert.equal(outcomesCountAfterRetry, 1, 'Idempotent retry must reuse existing outcome row cleanly');

  // P1 #2 regression: identical flags/buffer/timestamp/decisionId with DIFFERENT notes and NO explicit idempotencyKey must NOT collide with 409!
  await clientA.apply({
    action: multiLegTripActions.recordReplanOutcome,
    requestId: 'req-e2e-record-post-trip-outcome-1-notes2',
    input: {
      ...postTripOutcomeInput,
      notes: 'Follow-up confirmation: hotel check-in completed smoothly with 28m buffer',
    },
  });
  const outcomesAfterDistinctNotes = await clientA.listComputeOutcomes<PredictionOutcomeRecord>({
    invocationId: inv1Id,
    outcomeLabel: 'replan_succeeded_on_time',
  });
  assert.equal(
    outcomesAfterDistinctNotes.items.length,
    2,
    'Distinct notes without explicit idempotencyKey must produce distinct auto-generated idempotency keys',
  );

  // 6d. Create trip #2, prove same-owner cross-trip computeInvocationId spoofing fails closed with 409 across ALL 4 Actions,
  // then rank with v1.0.0, apply Rank 1 (adopted_rank_1), and CancelMultiLegTrip (trip_canceled)
  const trip2Input = buildTokyoOsakaTripInput('trip-e2e-ml-02');
  await clientA.apply({
    action: multiLegTripActions.create,
    requestId: 'req-e2e-create-trip-2',
    input: trip2Input,
  });
  const trip2Ref = { type: multiLegTripType, id: trip2Input.id };
  const rank2OnTrip2 = rankMultiLegTripReplansResultSchema.parse(
    await clientA.evaluate(multiLegTripFunctionNames.rankReplans, {
      trip: trip2Ref,
      ...DELAY_150M_DISRUPTION,
    }),
  );
  const inv2Id = rank2OnTrip2.computeProvenance.invocationId;
  assert.equal(rank2OnTrip2.computeProvenance.modelArtifactDigest, v10Digest);

  const trip2Rank1 = rank2OnTrip2.proposals.find((p) => p.rank === 1)!;
  assert.ok(trip2Rank1);

  // P1 #1 regression: passing trip-1's computeInvocationId (inv1Id) on trip-2 MUST fail closed with 409 across all 4 Actions!
  await assert.rejects(
    () =>
      clientA.apply({
        action: multiLegTripActions.applyReplanProposal,
        requestId: 'req-e2e-spoof-apply-trip2',
        input: {
          trip: trip2Ref,
          revision: rank2OnTrip2.revision,
          ...DELAY_150M_DISRUPTION,
          termsDigest: trip2Rank1.termsDigest,
          strategyKind: trip2Rank1.strategyKind,
          computeInvocationId: inv1Id,
        },
      }),
    (err: unknown) => err instanceof OntologyHttpError && err.status === 409,
    'Cross-trip computeInvocationId spoof on ApplyTripReplanProposal must fail closed with 409',
  );
  await assert.rejects(
    () =>
      clientA.apply({
        action: multiLegTripActions.upsertLeg,
        requestId: 'req-e2e-spoof-upsert-trip2',
        input: {
          trip: trip2Ref,
          leg: {
            ...trip2Input.legs.find((l) => l.legId === 'dinner-osaka-a2a')!,
            startAt: '2027-06-14T19:35:00+09:00',
            endAt: '2027-06-14T21:20:00+09:00',
          },
          computeInvocationId: inv1Id,
        },
      }),
    (err: unknown) => err instanceof OntologyHttpError && err.status === 409,
    'Cross-trip computeInvocationId spoof on UpsertTripLeg must fail closed with 409',
  );
  await assert.rejects(
    () =>
      clientA.apply({
        action: multiLegTripActions.recordReplanOutcome,
        requestId: 'req-e2e-spoof-outcome-trip2',
        input: {
          trip: trip2Ref,
          computeInvocationId: inv1Id,
          arrivedOnTime: true,
          actualBufferMinutes: 20,
          replanSucceeded: true,
        },
      }),
    (err: unknown) => err instanceof OntologyHttpError && err.status === 409,
    'Cross-trip computeInvocationId spoof on RecordTripReplanOutcome must fail closed with 409',
  );
  await assert.rejects(
    () =>
      clientA.apply({
        action: multiLegTripActions.cancel,
        requestId: 'req-e2e-spoof-cancel-trip2',
        input: {
          trip: trip2Ref,
          computeInvocationId: inv1Id,
          reason: 'Spoofed cross-trip cancellation test',
        },
      }),
    (err: unknown) => err instanceof OntologyHttpError && err.status === 409,
    'Cross-trip computeInvocationId spoof on CancelMultiLegTrip must fail closed with 409',
  );

  await clientA.apply({
    action: multiLegTripActions.applyReplanProposal,
    requestId: 'req-e2e-apply-trip2',
    input: {
      trip: trip2Ref,
      revision: rank2OnTrip2.revision,
      ...DELAY_150M_DISRUPTION,
      termsDigest: trip2Rank1.termsDigest,
      strategyKind: trip2Rank1.strategyKind,
      selectedRank: 1,
      predictedAdoptProbability: trip2Rank1.predictedAdoptProbability,
      computeInvocationId: inv2Id,
      modelArtifactDigest: v10Digest,
      modelName: DEFAULT_REPLAN_MODEL_NAME,
      modelVersion: '1.0.0',
      modelBindingId: bootstrapRes.binding.binding.id,
      decisionId: 'dec-apply-rank1-trip2',
    },
  });
  await clientA.apply({
    action: multiLegTripActions.cancel,
    requestId: 'req-e2e-cancel-trip2',
    input: {
      trip: trip2Ref,
      reason: 'Executive meeting moved online after delay',
    },
  });

  // Verify all 6 real outcomes persisted in ml_prediction_outcomes (4 choice + 2 post-trip) and Owner B sees 0 under RLS
  const allOutcomesPage = await clientA.listComputeOutcomes<PredictionOutcomeRecord>({
    endpointName: DEFAULT_MULTILEG_REPLAN_ENDPOINT_NAME,
    limit: 100,
  });
  const recordedLabels = allOutcomesPage.items.map((o) => o.outcomeLabel);
  assert.ok(recordedLabels.includes('adopted_lower_rank'), `Missing adopted_lower_rank in ${JSON.stringify(recordedLabels)}`);
  assert.ok(recordedLabels.includes('adopted_rank_1'), `Missing adopted_rank_1 in ${JSON.stringify(recordedLabels)}`);
  assert.ok(recordedLabels.includes('overridden_via_upsert'), `Missing overridden_via_upsert in ${JSON.stringify(recordedLabels)}`);
  assert.ok(recordedLabels.includes('replan_succeeded_on_time'), `Missing replan_succeeded_on_time in ${JSON.stringify(recordedLabels)}`);
  assert.ok(recordedLabels.includes('trip_canceled'), `Missing trip_canceled in ${JSON.stringify(recordedLabels)}`);
  assert.equal(allOutcomesPage.items.length, 6);

  const ownerBOutcomes = await clientB.listComputeOutcomes<PredictionOutcomeRecord>();
  assert.equal(ownerBOutcomes.items.length, 0);
  const { rows: [ownerBOutCount] } = await vmDb.withOwner(ownerB, () =>
    vmDb!.query<{ cnt: number }>(`SELECT count(*)::int AS cnt FROM "${schema}".ml_prediction_outcomes`),
  );
  assert.equal(ownerBOutCount?.cnt, 0, 'Owner B must observe 0 ml_prediction_outcomes under RLS');

  // 7. Full Closed-Loop Retrain (v1.0.0 -> v1.1.0) from real Foundry outcomes + Verified Live Atomic Reload
  const v11Path = join(artifactDir, 'replan-ranker-v1.1.0.json');
  const retrainRes = await runRetrainMultilegMlLoop({
    gatewayUrl,
    token: tokenA,
    ontology: 'Eigos',
    artifactDir,
    artifactOutPath: v11Path,
    endpointName: DEFAULT_MULTILEG_REPLAN_ENDPOINT_NAME,
    endpointVersion: '1.0.0',
    modelName: DEFAULT_REPLAN_MODEL_NAME,
    modelVersion: '1.1.0',
    seed: 42,
    l2Lambda: 0.1,
    scenarioCount: 96,
    cvFolds: 5,
    outcomeWeight: 6.0,
    minOutcomes: 3,
    baselineArtifactPath: v10Path,
    trainedAt: '2026-12-09T01:00:00.000Z',
    apolloDeliveryId: 'apollo-e2e-tokyo-v1.1.0',
  });

  const v11Digest = retrainRes.artifact.artifactDigest;
  assert.equal(retrainRes.outcomesFetched, 6);
  assert.equal(retrainRes.distinctInvocationsVerified, 2);
  assert.equal(retrainRes.skippedNonChoiceOutcomes, 2);
  assert.equal(retrainRes.choiceOutcomesUsed, 4);
  assert.notEqual(v11Digest, v10Digest, 'Retrained v1.1.0 artifactDigest MUST differ from v1.0.0');
  assert.ok(
    retrainRes.weightDeltaL2 !== null && retrainRes.weightDeltaL2 > 0,
    `Expected non-zero weightDeltaL2 after real-outcome retrain, got ${retrainRes.weightDeltaL2}`,
  );
  assert.equal(retrainRes.trainingRun.status, 'succeeded');
  assert.equal(retrainRes.registeredArtifact.artifactDigest, v11Digest);
  assert.equal(retrainRes.binding.binding.bindingStatus, 'active');
  assert.equal(retrainRes.binding.binding.artifactDigest, v11Digest);
  assert.equal(retrainRes.binding.previousBinding?.bindingStatus, 'superseded');
  assert.equal(retrainRes.binding.binding.reloadReceipt?.verifiedDigest, v11Digest);

  // Live apps/compute-ml /healthz MUST immediately serve v1.1.0 after atomic bind_endpoint_model cutover
  const healthV11 = await fetchHealthz(computeProc.baseUrl);
  assert.equal(healthV11.status, 200);
  assert.equal(healthV11.activeHeader, v11Digest);
  assert.equal(healthV11.body.modelVersion, '1.1.0');
  assert.equal(healthV11.body.activeArtifactDigest, v11Digest);

  // 8. Second rankMultiLegTripReplans invocation automatically stamps v1.1.0 digest across response, compute_invocations, and execution_trace
  const trip3Input = buildTokyoOsakaTripInput('trip-e2e-ml-03');
  await clientA.apply({
    action: multiLegTripActions.create,
    requestId: 'req-e2e-create-trip-3',
    input: trip3Input,
  });
  const trip3Ref = { type: multiLegTripType, id: trip3Input.id };
  const taskV11Id = await createTraceTask('rank-v11');

  const reqCountBeforeV11 = Number(healthV11.body.requestCount);
  const rankV11 = rankMultiLegTripReplansResultSchema.parse(
    await clientA.evaluate(
      multiLegTripFunctionNames.rankReplans,
      {
        trip: trip3Ref,
        ...DELAY_150M_DISRUPTION,
      },
      { taskId: taskV11Id },
    ),
  );
  const invV11Id = rankV11.computeProvenance.invocationId;
  assert.equal(rankV11.computeProvenance.modelArtifactDigest, v11Digest);
  assert.equal(rankV11.computeProvenance.servedModelArtifactDigest, v11Digest);
  assert.equal(rankV11.computeProvenance.modelVersion, '1.1.0');
  assert.equal(rankV11.computeProvenance.modelBindingId, retrainRes.binding.binding.id);
  for (const prop of rankV11.proposals) {
    assert.equal(prop.modelArtifactDigest, v11Digest);
    assert.equal(prop.modelVersion, '1.1.0');
  }

  const healthAfterV11Inv = await fetchHealthz(computeProc.baseUrl);
  assert.equal(Number(healthAfterV11Inv.body.requestCount), reqCountBeforeV11 + 1);

  const { rows: invV11PgRows } = await vmDb.withOwner(ownerA, () =>
    vmDb!.query<{ status: string; model_artifact_digest: string | null; model_version: string | null }>(
      `SELECT status, model_artifact_digest, model_version
         FROM "${schema}".compute_invocations
        WHERE id = $1`,
      [invV11Id],
    ),
  );
  assert.equal(invV11PgRows.length, 1);
  assert.equal(invV11PgRows[0]!.status, 'succeeded');
  assert.equal(invV11PgRows[0]!.model_artifact_digest, v11Digest);
  assert.equal(invV11PgRows[0]!.model_version, '1.1.0');

  const svcTraceV11 = await clientA.executionTrace<{
    events: Array<{ kind: string; invocationId?: string; modelArtifactDigest?: string; servedModelArtifactDigest?: string }>;
  }>({ taskId: taskV11Id });
  const traceV11Event = svcTraceV11.events.find((e) => e.kind === 'compute' && e.invocationId === invV11Id);
  assert.ok(traceV11Event, 'Expected execution_trace(kind=compute) for v1.1.0 invocation');
  assert.equal(traceV11Event.modelArtifactDigest, v11Digest);
  assert.equal(traceV11Event.servedModelArtifactDigest, v11Digest);

  // P1 #1 regression: RecordTripReplanOutcome on trip3 (which has no prior lastModelBindingId) MUST synchronize lastModelBindingId from compute_invocations!
  await clientA.apply({
    action: multiLegTripActions.recordReplanOutcome,
    requestId: 'req-e2e-trip3-sync-binding',
    input: {
      trip: trip3Ref,
      computeInvocationId: invV11Id,
      arrivedOnTime: true,
      actualBufferMinutes: 35,
      replanSucceeded: true,
      decisionId: 'dec-trip3-v11-outcome',
      notes: 'Verify RecordTripReplanOutcome syncs lastModelBindingId',
    },
  });
  const trip3AfterOutcome = multiLegTripRecordSchema.parse(
    (
      await clientA.query({
        type: multiLegTripType,
        where: { id: trip3Input.id },
        limit: 1,
      })
    ).items[0]!.properties,
  );
  assert.equal(trip3AfterOutcome.lastComputeInvocationId, invV11Id);
  assert.equal(trip3AfterOutcome.lastModelArtifactDigest, v11Digest);
  assert.equal(trip3AfterOutcome.lastModelVersion, '1.1.0');
  assert.equal(trip3AfterOutcome.lastModelBindingId, retrainRes.binding.binding.id);

  // 9. Governed rollback_endpoint_model back to v1.0.0 + Third invocation stamps v1.0.0 digest again
  const rollbackRes = await clientA.rollbackEndpointModel<EndpointModelBindingTransitionResult>({
    endpointId: bootstrapRes.endpoint.id,
    targetArtifactDigest: v10Digest,
    verifyReload: true,
    reason: 'E2E closed-loop rollback verification back to v1.0.0',
  });
  assert.equal(rollbackRes.binding.bindingStatus, 'active');
  assert.equal(rollbackRes.binding.artifactDigest, v10Digest);
  assert.equal(rollbackRes.previousBinding?.bindingStatus, 'rolled_back');
  assert.equal(rollbackRes.binding.reloadReceipt?.verifiedDigest, v10Digest);

  const healthAfterRollback = await fetchHealthz(computeProc.baseUrl);
  assert.equal(healthAfterRollback.status, 200);
  assert.equal(healthAfterRollback.activeHeader, v10Digest);
  assert.equal(healthAfterRollback.body.modelVersion, '1.0.0');
  assert.equal(healthAfterRollback.body.activeArtifactDigest, v10Digest);

  const taskRollbackId = await createTraceTask('rank-rollback-v10');
  const reqCountBeforeRollbackInv = Number(healthAfterRollback.body.requestCount);
  const rankAfterRollback = rankMultiLegTripReplansResultSchema.parse(
    await clientA.evaluate(
      multiLegTripFunctionNames.rankReplans,
      {
        trip: trip3Ref,
        ...DELAY_150M_DISRUPTION,
      },
      { taskId: taskRollbackId },
    ),
  );
  const invRollbackId = rankAfterRollback.computeProvenance.invocationId;
  assert.equal(rankAfterRollback.computeProvenance.modelArtifactDigest, v10Digest);
  assert.equal(rankAfterRollback.computeProvenance.servedModelArtifactDigest, v10Digest);
  assert.equal(rankAfterRollback.computeProvenance.modelVersion, '1.0.0');
  assert.equal(rankAfterRollback.computeProvenance.modelBindingId, rollbackRes.binding.id);

  const healthFinal = await fetchHealthz(computeProc.baseUrl);
  assert.equal(Number(healthFinal.body.requestCount), reqCountBeforeRollbackInv + 1);

  const svcTraceRollback = await clientA.executionTrace<{
    events: Array<{ kind: string; invocationId?: string; modelArtifactDigest?: string; servedModelArtifactDigest?: string }>;
  }>({ taskId: taskRollbackId });
  const traceRollbackEvent = svcTraceRollback.events.find(
    (e) => e.kind === 'compute' && e.invocationId === invRollbackId,
  );
  assert.ok(traceRollbackEvent, 'Expected execution_trace(kind=compute) for post-rollback v1.0.0 invocation');
  assert.equal(traceRollbackEvent.modelArtifactDigest, v10Digest);
  assert.equal(traceRollbackEvent.servedModelArtifactDigest, v10Digest);

  t.diagnostic(
    JSON.stringify({
      v10: {
        digest: v10Digest,
        metrics: bootstrapRes.artifact.metrics,
      },
      v11: {
        digest: v11Digest,
        metrics: retrainRes.artifact.metrics,
        weightDeltaL2: retrainRes.weightDeltaL2,
        outcomesFetched: retrainRes.outcomesFetched,
        choiceOutcomesUsed: retrainRes.choiceOutcomesUsed,
        skippedNonChoiceOutcomes: retrainRes.skippedNonChoiceOutcomes,
      },
      totalComputeRequests: healthFinal.body.requestCount,
      totalComputeReloads: healthFinal.body.reloadCount,
    }),
  );
});

test('P2 #3 regression: rankMultiLegTripReplans fails closed on missing, duplicate, or topStrategyKind-mismatched rankedCandidates', async () => {
  const rankHandler = multiLegTripFunctions().get(multiLegTripFunctionNames.rankReplans);
  assert.ok(rankHandler, 'Expected rankMultiLegTripReplans handler');

  const tripInput = buildTokyoOsakaTripInput('trip-p2-3-consistency');
  const tripRecord = multiLegTripRecordSchema.parse({
    id: tripInput.id,
    title: tripInput.title,
    homeTimeZone: tripInput.homeTimeZone,
    startDate: tripInput.startDate,
    endDate: tripInput.endDate,
    status: 'active',
    legs: normalizeTripLegs(tripInput.legs),
    warnings: [],
    replanProposals: [],
    createdAt: '2026-12-09T00:00:00.000Z',
    updatedAt: '2026-12-09T00:00:00.000Z',
  });
  const stage1Candidates = generateMultiLegReplanCandidates(tripRecord, {
    ...DELAY_150M_DISRUPTION,
    alternativeFlights: [...DELAY_150M_DISRUPTION.alternativeFlights],
  });
  assert.ok(stage1Candidates.length >= 4);

  const boot = generateBootstrapReplanDataset(42, 32);
  const artifact = trainReplanRankerModel(boot.samples, {
    modelName: DEFAULT_REPLAN_MODEL_NAME,
    modelVersion: '1.0.0',
    l2Lambda: 0.1,
    cvFolds: 3,
    seed: 42,
    trainedAt: '2026-12-09T00:00:00.000Z',
  });
  const validRanked = scoreReplanCandidates(artifact, stage1Candidates);

  const makeMockContext = (tamperedResult: Record<string, unknown>) =>
    ({
      principal: { owner: 'user:p2-3-check', scopes: ['ontology:read'] },
      objects: {
        read: async () => ({
          ref: { type: multiLegTripType, id: tripRecord.id },
          revision: 1,
          properties: tripRecord,
        }),
      },
      signal: AbortSignal.timeout(5_000),
      compute: {
        invoke: async () => ({
          id: randomUUID(),
          invocationId: randomUUID(),
          owner: 'user:p2-3-check',
          ontology: 'Eigos',
          endpointId: randomUUID(),
          endpointRid: 'ri.foundry.main.compute-endpoint.test',
          functionName: multiLegTripFunctionNames.rankReplans,
          status: 'succeeded',
          modelArtifactDigest: artifact.artifactDigest,
          servedModelArtifactDigest: artifact.artifactDigest,
          servedDigestMismatch: false,
          modelName: artifact.modelName,
          modelVersion: artifact.modelVersion,
          modelBindingId: randomUUID(),
          result: tamperedResult,
        }),
      },
    }) as unknown as Parameters<typeof rankHandler>[1];

  const baseResp = {
    modelName: artifact.modelName,
    modelVersion: artifact.modelVersion,
    modelArtifactDigest: artifact.artifactDigest,
    featureSpecDigest: REPLAN_FEATURE_SPEC_DIGEST,
    invocationId: null,
    latencyMs: 1.5,
    topStrategyKind: validRanked[0]!.strategyKind,
    rankedCandidates: validRanked,
  };

  const fnInput = {
    trip: { type: multiLegTripType, id: tripRecord.id },
    ...DELAY_150M_DISRUPTION,
  };

  // 1. Missing / partial rankedCandidates -> Conflict
  await assert.rejects(
    () =>
      Promise.resolve(
        rankHandler(fnInput, makeMockContext({ ...baseResp, rankedCandidates: validRanked.slice(0, 2) })),
      ),
    (err: unknown) => err instanceof Conflict,
    'Partial rankedCandidates response must fail closed with Conflict',
  );

  // 2. Duplicate candidate (same length, one candidate duplicated & another dropped) -> Conflict
  const duplicated = [
    validRanked[0]!,
    { ...validRanked[0]!, rank: 2 },
    ...validRanked.slice(2),
  ];
  await assert.rejects(
    () =>
      Promise.resolve(
        rankHandler(fnInput, makeMockContext({ ...baseResp, rankedCandidates: duplicated })),
      ),
    (err: unknown) => err instanceof Conflict,
    'Duplicate candidate in rankedCandidates must fail closed with Conflict',
  );

  // 3. topStrategyKind contradicting rankedCandidates[0].strategyKind -> Conflict
  const mismatchedTop = validRanked.find((c) => c.strategyKind !== validRanked[0]!.strategyKind)!.strategyKind;
  await assert.rejects(
    () =>
      Promise.resolve(
        rankHandler(fnInput, makeMockContext({ ...baseResp, topStrategyKind: mismatchedTop })),
      ),
    (err: unknown) => err instanceof Conflict,
    'topStrategyKind mismatching rankedCandidates[0].strategyKind must fail closed with Conflict',
  );
});
