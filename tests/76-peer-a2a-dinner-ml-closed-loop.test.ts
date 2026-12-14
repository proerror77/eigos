import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createApp } from '../apps/gateway/app.js';
import { jwtVerifier } from '../apps/gateway/auth.js';
import {
  HEALTH_ROUTE,
  MODEL_KEY_MULTILEG,
  MODEL_KEY_PEER_DINNER,
  PEER_DINNER_HEALTH_ROUTE,
  PEER_DINNER_PREDICT_ROUTE,
  PEER_DINNER_RELOAD_ROUTE,
  startComputeMlServer,
} from '../apps/compute-ml/server.js';
import { ensureAccountProviderCredentialsTable } from '../packages/capabilities/didi/account-credentials.js';
import {
  DEFAULT_PEER_DINNER_ENDPOINT_NAME,
  DEFAULT_PEER_DINNER_MODEL_NAME,
  PEER_DINNER_FEATURE_NAMES,
  PEER_DINNER_FEATURE_SPEC_DIGEST,
  assignPeerDinnerCvFolds,
  generateBootstrapPeerDinnerDataset,
  mergePeerDinnerOutcomesIntoTrainingSamples,
  resolvePeerDinnerCvGroupId,
  trainPeerDinnerRankerModel,
} from '../packages/capabilities/peer-a2a/dinner-ranker-model.js';
import { hashPeerSecretToken, peerA2AFunctions } from '../packages/capabilities/peer-a2a/functions.js';
import { ensurePeerA2ATables } from '../packages/capabilities/peer-a2a/schema.js';
import { PeerA2AService } from '../packages/capabilities/peer-a2a/service.js';
import type { VenueCandidate } from '../packages/capabilities/peer-a2a/types.js';
import {
  generateBootstrapReplanDataset,
  trainReplanRankerModel,
} from '../packages/capabilities/scheduling/multi-leg-replan-model.js';
import { readConfig } from '../packages/core/config.js';
import { InvalidInput, digest } from '../packages/core/identity.js';
import {
  multiLegTripActions,
  multiLegTripFunctionNames,
  multiLegTripType,
  rankMultiLegTripReplansResultSchema,
  type CreateMultiLegTripInput,
} from '../packages/ontology/multi-leg-trip.js';
import { Ontology } from '../packages/ontology/model.js';
import {
  PEER_DINNER_ML_ORG_ID,
  PEER_GUEST_ACTOR,
  PEER_SOLVER_ACTOR,
  coordOrgId,
  coordinationSessionType,
  pairOrgId,
  peerCoordinationAccountResources,
  peerCoordinationActions,
  peerCoordinationDefinition,
  peerCoordinationFunctionNames,
  rankCoordinationDinnerProposalsResultSchema,
  type CoordinationSessionObject,
} from '../packages/ontology/peer-a2a.js';
import { Access, businessGrants, setGrants, syncAccountGrants } from '../packages/runtime/access.js';
import { Accounts } from '../packages/runtime/accounts.js';
import { Actions } from '../packages/runtime/actions.js';
import { Automation, initializeAutomation } from '../packages/runtime/automation.js';
import {
  ComputeRegistry,
  type ComputeInvocationRecord,
  type PredictionOutcomeRecord,
} from '../packages/runtime/compute-registry.js';
import { Database } from '../packages/runtime/database.js';
import { Functions } from '../packages/runtime/functions.js';
import { canReuseProjectionInPlace, Metadata, type PublishedOntology } from '../packages/runtime/metadata.js';
import { Objects } from '../packages/runtime/objects.js';
import { Organizations } from '../packages/runtime/organizations.js';
import { assertOwnerIsolation, installOwnerIsolation } from '../packages/runtime/owner-isolation.js';
import { OntologyClient, OntologyHttpError } from '../packages/sdk/client.js';
import {
  COORDINATION_SESSION_EXPIRY_RULE_NAMES,
  ensureCoordinationSessionExpiryRules,
} from '../packages/solutions/eigos/automations.js';
import { businessDefinition } from '../packages/solutions/eigos/definition.js';
import { eigosInstallation, syncPeerCoordinationAccountGrants } from '../packages/solutions/eigos/installation.js';
import { grantVmRuntime } from '../packages/solutions/eigos/vm-role.js';
import { runBootstrapMultilegMlLoop } from '../scripts/ml/bootstrap-multileg-ml-loop.js';
import {
  runBootstrapPeerDinnerMlLoop,
  runRetrainPeerDinnerMlLoop,
  runRollbackPeerDinnerMlLoop,
} from '../scripts/ml/bootstrap-peer-dinner-ml-loop.js';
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

function closeConnectionFetch(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) {
  const headers = new Headers(init?.headers);
  if (!headers.has('connection')) {
    headers.set('connection', 'close');
  }
  return fetch(input, { ...init, headers });
}

async function fetchJsonHealth(url: string): Promise<{
  status: number;
  activeHeader: string | null;
  body: Record<string, unknown>;
}> {
  const res = await closeConnectionFetch(url);
  const body = (await res.json()) as Record<string, unknown>;
  return {
    status: res.status,
    activeHeader: res.headers.get('x-mdn-active-model-digest'),
    body,
  };
}

function makeVenueCandidates(): VenueCandidate[] {
  return [
    {
      id: 'venue-central-fair',
      name: 'JingAn Central Cantonese Bistro',
      city: 'Shanghai',
      district: 'JingAn',
      address: '888 Nanjing West Rd',
      cuisines: ['Cantonese', 'Dim Sum'],
      allergens: [],
      tags: ['quiet', 'private-room'],
      estimatedPerPersonMinor: 24_000,
      currency: 'CNY',
      rating: 4.8,
      reviewCount: 2400,
      lat: 31.23,
      lng: 121.46,
      provider: 'amap_test',
      bookingUrl: 'https://ditu.amap.com/place/B001',
    },
    {
      id: 'venue-budget-japanese',
      name: 'Xintiandi Izakaya Bar',
      city: 'Shanghai',
      district: 'Huangpu',
      address: '123 Madang Rd',
      cuisines: ['Japanese', 'Izakaya'],
      allergens: [],
      tags: ['casual'],
      estimatedPerPersonMinor: 19_000,
      currency: 'CNY',
      rating: 4.5,
      reviewCount: 820,
      lat: 31.22,
      lng: 121.48,
      provider: 'amap_test',
      bookingUrl: 'https://ditu.amap.com/place/B002',
    },
    {
      id: 'venue-lopsided-gourmet',
      name: 'Pudong Lujiazui Sky Pavilion',
      city: 'Shanghai',
      district: 'Pudong',
      address: '1 Century Ave',
      cuisines: ['Cantonese', 'Shanghainese'],
      allergens: [],
      tags: ['view'],
      estimatedPerPersonMinor: 29_000,
      currency: 'CNY',
      rating: 4.9,
      reviewCount: 3800,
      lat: 31.24,
      lng: 121.54,
      provider: 'amap_test',
      bookingUrl: 'https://ditu.amap.com/place/B003',
    },
    {
      id: 'venue-far-sichuan',
      name: 'Hongqiao Spice House',
      city: 'Shanghai',
      district: 'Changning',
      address: '500 Hongqiao Rd',
      cuisines: ['Sichuan'],
      allergens: [],
      tags: ['spicy'],
      estimatedPerPersonMinor: 18_000,
      currency: 'CNY',
      rating: 4.2,
      reviewCount: 150,
      lat: 31.20,
      lng: 121.38,
      provider: 'amap_test',
      bookingUrl: 'https://ditu.amap.com/place/B004',
    },
  ];
}

function buildMultiLegTripInput(tripId: string): CreateMultiLegTripInput & { id: string } {
  return {
    id: tripId,
    title: `Coexistence MultiLegTrip (${tripId})`,
    homeTimeZone: 'Asia/Tokyo',
    startDate: '2027-08-14',
    endDate: '2027-08-16',
    legs: [
      {
        legId: 'flight-1',
        kind: 'flight',
        title: 'ANA NH985 HND -> ITM',
        city: 'Osaka',
        originCity: 'Tokyo',
        destinationCity: 'Osaka',
        startAt: '2027-08-14T15:30:00+09:00',
        endAt: '2027-08-14T16:45:00+09:00',
        minBufferAfterMinutes: 45,
        bookingStatus: 'booked',
        externalRef: { provider: 'Fliggy', flightNumber: 'NH985', departureAirport: 'HND', arrivalAirport: 'ITM' },
      },
      {
        legId: 'transfer-1',
        kind: 'transfer',
        title: 'DiDi ITM -> Hotel',
        city: 'Osaka',
        originCity: 'Osaka',
        destinationCity: 'Osaka',
        startAt: '2027-08-14T17:30:00+09:00',
        endAt: '2027-08-14T18:15:00+09:00',
        minBufferAfterMinutes: 15,
        bookingStatus: 'handoff_ready',
      },
      {
        legId: 'hotel-1',
        kind: 'hotel',
        title: 'Conrad Osaka',
        city: 'Osaka',
        startAt: '2027-08-14T15:00:00+09:00',
        endAt: '2027-08-16T11:00:00+09:00',
        bookingStatus: 'booked',
        externalRef: {
          provider: 'Fliggy',
          hotelName: 'Conrad Osaka',
          latestCheckInAt: '2027-08-14T20:00:00+09:00',
        },
      },
      {
        legId: 'dinner-1',
        kind: 'dinner',
        title: 'Peer Dinner Osaka',
        city: 'Osaka',
        startAt: '2027-08-14T19:00:00+09:00',
        endAt: '2027-08-14T20:45:00+09:00',
        minBufferAfterMinutes: 15,
        bookingStatus: 'booked',
        externalRef: { provider: 'PeerA2A', venueName: 'Sushi Harasho', coordinationSessionId: `coord-${tripId}` },
      },
    ],
  };
}

test('Eigos v68 -> v69 preserves canReuseProjectionInPlace and production createApp fails closed on loopback compute URL', async (t) => {
  const schema = 'eigos_peer_ml_ssrf_' + randomUUID().replaceAll('-', '').slice(0, 12);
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

  // Verify exact v68 -> v69 backward-compatible optional additions preserve in-place projection reuse
  // (removing the 5 new v69 CoordinationSession provenance fields, `reviewCount` on venueCandidates,
  // and the new `rankCoordinationDinnerProposals` Function).
  const preV69Def = structuredClone(businessDefinition);
  preV69Def.version = '68';
  const v68Session = preV69Def.objectTypes.find((o) => o.apiName === coordinationSessionType);
  assert.ok(v68Session, 'Expected CoordinationSession object type in businessDefinition');
  assert.equal(
    'lastRankedCandidatesJson' in v68Session.properties,
    false,
    'P1-2: CoordinationSession must NOT declare feature-leaking lastRankedCandidatesJson',
  );
  for (const field of [
    'lastComputeInvocationId',
    'lastModelArtifactDigest',
    'lastModelName',
    'lastModelVersion',
    'lastModelBindingId',
  ]) {
    delete v68Session.properties[field];
  }
  const stripReviewCount = (schemaNode: unknown): void => {
    if (!schemaNode || typeof schemaNode !== 'object') return;
    if (Array.isArray(schemaNode)) {
      schemaNode.forEach(stripReviewCount);
      return;
    }
    const rec = schemaNode as Record<string, unknown>;
    if (rec.properties && typeof rec.properties === 'object' && !Array.isArray(rec.properties)) {
      const props = rec.properties as Record<string, unknown>;
      if ('reviewCount' in props) delete props.reviewCount;
    }
    for (const val of Object.values(rec)) stripReviewCount(val);
  };
  stripReviewCount(v68Session.properties.venueCandidates?.schema);
  for (const action of preV69Def.actionTypes) {
    if (
      action.apiName === peerCoordinationActions.proposeDinner ||
      action.apiName === peerCoordinationActions.computeProposals
    ) {
      stripReviewCount(action.parameters);
    }
  }
  preV69Def.functionTypes = preV69Def.functionTypes.filter(
    (fn) => fn.apiName !== peerCoordinationFunctionNames.rankDinnerProposals,
  );
  for (const fn of preV69Def.functionTypes) {
    if (
      fn.apiName === peerCoordinationFunctionNames.proposeDinner ||
      fn.apiName === peerCoordinationFunctionNames.computeProposals
    ) {
      stripReviewCount(fn.parameters);
    }
  }
  const preV69Baseline = Object.assign(new Ontology(preV69Def), {
    release: published.release,
    projection: published.projection,
    bindings: published.bindings,
    runtimeId: published.runtimeId,
  }) as unknown as PublishedOntology;
  assert.equal(businessDefinition.version, '69');
  assert.equal(
    canReuseProjectionInPlace(preV69Baseline, new Ontology(businessDefinition)),
    true,
    'Eigos v68 -> v69 adding optional hidden ML provenance fields on CoordinationSession must preserve in-place projection reuse',
  );

  // Build production default createApp WITHOUT hostOptions.compute.allowLocalHttp
  const config = readConfig(portalEnv);
  const identity = await fakeIdentityProvider(config);
  const operatorSub = 'peer-ml-ssrf-op';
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
  await new Promise<void>((resolve) => server!.once('listening', resolve));
  const addr = server.address() as AddressInfo;
  const gatewayUrl = `http://127.0.0.1:${addr.port}`;
  const token = await identity.sign(
    {
      [config.OAUTH_TENANT_CLAIM]: identity.tenant,
      azp: 'existing-client',
      scope: 'ontology:read ontology:write tasks:read tasks:write',
    },
    operatorSub,
    config.PUBLIC_URL,
  );

  const baseClient = new OntologyClient({ baseUrl: gatewayUrl, token, ontology: 'Eigos', fetch: closeConnectionFetch });
  await baseClient.createOrganization({
    id: PEER_DINNER_ML_ORG_ID,
    displayName: 'Peer Dinner ML SSRF Test Org',
    members: [{ memberOwner: PEER_SOLVER_ACTOR, role: 'editor' }],
  });

  const orgClient = new OntologyClient({
    baseUrl: gatewayUrl,
    token,
    ontology: 'Eigos',
    organization: PEER_DINNER_ML_ORG_ID,
    fetch: closeConnectionFetch,
  });

  await assert.rejects(
    () =>
      orgClient.registerComputeEndpoint({
        name: DEFAULT_PEER_DINNER_ENDPOINT_NAME,
        version: '1.0.0',
        kind: 'ml_model',
        executionMode: 'sync',
        endpointUrl: `http://127.0.0.1:3271${PEER_DINNER_PREDICT_ROUTE}`,
        reloadUrl: `http://127.0.0.1:3271${PEER_DINNER_RELOAD_ROUTE}`,
        healthUrl: `http://127.0.0.1:3271${PEER_DINNER_HEALTH_ROUTE}`,
        requireVerifiedReload: true,
        boundFunctions: [peerCoordinationFunctionNames.rankDinnerProposals],
      }),
    (err: unknown) => err instanceof OntologyHttpError && err.status === 400,
    'Default production createApp MUST reject loopback compute endpoint registration with HTTP 400',
  );
});

test('Zero-Mock Real PG17 + NOBYPASSRLS + Dual-Process Peer A2A Dinner ML Closed Loop, PSP Audit, Retrain/Rollback & Multi-Model Coexistence', async (t) => {
  const schema = 'eigos_peer_ml_e2e_' + randomUUID().replaceAll('-', '').slice(0, 12);
  const vmRole = 'eigos_p76_' + randomUUID().replaceAll('-', '').slice(0, 10);
  const vmPassword = 'synthetic-vm-password-76';
  const adminDb = new Database(baseDbUrl, schema);
  let vmDb: Database | undefined;
  let gatewayServer: ReturnType<ReturnType<typeof createApp>['app']['listen']> | undefined;
  let computeProc: SpawnedComputeProcess | undefined;
  const workDir = await mkdtemp(join(tmpdir(), 'eigos-peer-dinner-ml-76-'));
  const artifactDir = join(workDir, 'ml-artifacts');

  t.after(async () => {
    if (gatewayServer) {
      await new Promise<void>((resolve) => gatewayServer!.close(() => resolve()));
    }
    if (computeProc) await computeProc.stop().catch(() => {});
    if (vmDb) await vmDb.close().catch(() => {});
    await adminDb.query(`REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA "${schema}" FROM "${vmRole}"`).catch(() => {});
    await adminDb.query(`REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA "${schema}" FROM "${vmRole}"`).catch(() => {});
    await adminDb.query(`REVOKE USAGE ON SCHEMA "${schema}" FROM "${vmRole}"`).catch(() => {});
    await adminDb.query(`DROP ROLE IF EXISTS "${vmRole}"`).catch(() => {});
    await adminDb.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
    await adminDb.close().catch(() => {});
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  });

  // 1. Initialize PostgreSQL 17 schema, EIGOS v69, FORCE RLS, and non-privileged NOBYPASSRLS VM role
  await adminDb.query(`CREATE SCHEMA "${schema}"`);
  await adminDb.initialize();
  await initializeAutomation(adminDb);
  await ensureAccountProviderCredentialsTable(adminDb);
  await ensurePeerA2ATables(adminDb);

  const installation = await eigosInstallation();
  const adminMeta = new Metadata(adminDb, installation.model.document.id);
  const adminBindings = installation.assemble(adminDb);
  await setGrants(adminDb, 'deployment', [{ resource: 'Eigos', permission: 'manage_definition' }]);
  const deployAccess = await Access.load(adminDb, { owner: 'deployment', scopes: [] });
  const published = await adminMeta.publish(businessDefinition, adminBindings, deployAccess);
  assert.equal(published.document.version, businessDefinition.version);

  await installOwnerIsolation(adminDb);
  await adminDb.query(
    `CREATE ROLE "${vmRole}" LOGIN PASSWORD '${vmPassword}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`,
  );
  await adminDb.transaction((client) => grantVmRuntime(adminDb, vmRole, client));

  const config = readConfig(portalEnv);
  const identity = await fakeIdentityProvider(config);
  const opSub = 'peer-ml-operator-76';
  const aliceSub = 'peer-ml-alice-secret-sub';
  const bobSub = 'peer-ml-bob-secret-sub';
  const outsiderSub = 'peer-ml-outsider-c';

  const operator = digest([config.OAUTH_ISSUER!, identity.tenant, opSub]);
  const alice = digest([config.OAUTH_ISSUER!, identity.tenant, aliceSub]);
  const bob = digest([config.OAUTH_ISSUER!, identity.tenant, bobSub]);
  const charlieOutsider = digest([config.OAUTH_ISSUER!, identity.tenant, outsiderSub]);

  const operatorGrants = [
    ...businessGrants(published),
    { resource: 'Eigos', permission: 'view_definition' as const },
    { resource: 'Eigos', permission: 'edit_definition' as const },
    { resource: 'Eigos', permission: 'manage_definition' as const },
  ];
  const userGrants = [
    ...businessGrants(published),
    { resource: 'Eigos', permission: 'view_definition' as const },
  ];
  await setGrants(adminDb, operator, operatorGrants);
  await setGrants(adminDb, alice, userGrants);
  await setGrants(adminDb, bob, userGrants);
  await setGrants(adminDb, charlieOutsider, userGrants);

  const vmUrlObj = new URL(baseDbUrl);
  vmUrlObj.username = vmRole;
  vmUrlObj.password = vmPassword;
  const vmUrl = vmUrlObj.href;
  vmDb = new Database(vmUrl, schema, adminDb.runtimeId, vmUrl, true);
  await assertOwnerIsolation(vmDb);

  // 2. Train both immutable v1.0.0 artifacts (MultiLeg + Peer Dinner) and spawn SINGLE apps/compute-ml process!
  const computeBearerToken = `eigos-ml-76-secret-${randomUUID()}`;
  const multilegBoot = generateBootstrapReplanDataset(42, 60);
  const multilegV1 = trainReplanRankerModel(multilegBoot.samples, {
    modelVersion: '1.0.0',
    seed: 42,
    l2Lambda: 0.1,
    cvFolds: 5,
    trainedAt: '2026-12-13T00:00:00.000Z',
  });
  const peerBoot = generateBootstrapPeerDinnerDataset(42, 60);
  const peerV1 = trainPeerDinnerRankerModel(peerBoot.samples, {
    modelVersion: '1.0.0',
    seed: 42,
    l2Lambda: 0.1,
    cvFolds: 5,
    trainedAt: '2026-12-13T00:00:00.000Z',
  });

  mkdirSync(artifactDir, { recursive: true });
  const multilegV1Path = join(artifactDir, 'replan-ranker-v1.0.0.json');
  const peerV1Path = join(artifactDir, 'peer-dinner-ranker-v1.0.0.json');
  await writeFile(multilegV1Path, JSON.stringify(multilegV1, null, 2) + '\n', 'utf8');
  await writeFile(peerV1Path, JSON.stringify(peerV1, null, 2) + '\n', 'utf8');

  computeProc = await spawnComputeServer({
    EIGOS_ML_ARTIFACT_DIR: artifactDir,
    EIGOS_ML_ARTIFACT_PATH: multilegV1Path,
    EIGOS_ML_ARTIFACT_DIGEST: multilegV1.artifactDigest,
    EIGOS_PEER_DINNER_ARTIFACT_PATH: peerV1Path,
    EIGOS_PEER_DINNER_ARTIFACT_DIGEST: peerV1.artifactDigest,
    EIGOS_ML_COMPUTE_TOKEN: computeBearerToken,
  });

  // Verify initial multi-model health endpoint exposes BOTH models with independent immutable digests!
  const initialHealth = await fetchJsonHealth(`${computeProc.baseUrl}${HEALTH_ROUTE}`);
  assert.equal(initialHealth.status, 200);
  assert.equal(initialHealth.activeHeader, multilegV1.artifactDigest);
  const modelsMap = initialHealth.body.models as Record<string, Record<string, unknown>>;
  assert.equal(modelsMap[MODEL_KEY_MULTILEG]?.activeArtifactDigest, multilegV1.artifactDigest);
  assert.equal(modelsMap[MODEL_KEY_PEER_DINNER]?.activeArtifactDigest, peerV1.artifactDigest);

  const peerHealth = await fetchJsonHealth(`${computeProc.baseUrl}${PEER_DINNER_HEALTH_ROUTE}`);
  assert.equal(peerHealth.status, 200);
  assert.equal(peerHealth.activeHeader, peerV1.artifactDigest);
  assert.equal(peerHealth.body.activeArtifactDigest, peerV1.artifactDigest);

  // Nit-4: Verify single-model apps/compute-ml startup (multileg-only -> 200 /healthz, 503 peer-dinner /predict -> hot-load peer-dinner via /reload without disturbing multileg!)
  const singleModelServer = await startComputeMlServer({
    host: '127.0.0.1',
    port: 0,
    artifactDir,
    artifactPath: multilegV1Path,
    expectedArtifactDigest: multilegV1.artifactDigest,
    authToken: computeBearerToken,
  });
  try {
    const singleHealth = await fetchJsonHealth(`${singleModelServer.baseUrl}${HEALTH_ROUTE}`);
    assert.equal(singleHealth.status, 200);
    assert.equal(singleHealth.body.activeArtifactDigest, multilegV1.artifactDigest);
    const singleModels = singleHealth.body.models as Record<string, Record<string, unknown> | null>;
    assert.equal(singleModels[MODEL_KEY_MULTILEG]?.activeArtifactDigest, multilegV1.artifactDigest);
    assert.equal(singleModels[MODEL_KEY_PEER_DINNER], null);

    const unloadedPredict = await closeConnectionFetch(
      `${singleModelServer.baseUrl}${PEER_DINNER_PREDICT_ROUTE}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${computeBearerToken}`,
        },
        body: JSON.stringify({ candidates: [] }),
      },
    );
    assert.equal(unloadedPredict.status, 503, 'Unloaded peer-dinner-ranker predict MUST return 503');

    const hotLoadRes = await closeConnectionFetch(
      `${singleModelServer.baseUrl}${PEER_DINNER_RELOAD_ROUTE}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${computeBearerToken}`,
        },
        body: JSON.stringify({
          artifactPath: peerV1Path,
          artifactDigest: peerV1.artifactDigest,
        }),
      },
    );
    assert.equal(hotLoadRes.status, 200, 'Hot-loading peer-dinner-ranker on single-model server must succeed');

    const afterHotLoadHealth = await fetchJsonHealth(`${singleModelServer.baseUrl}${HEALTH_ROUTE}`);
    assert.equal(afterHotLoadHealth.status, 200);
    const afterHotLoadModels = afterHotLoadHealth.body.models as Record<string, Record<string, unknown>>;
    assert.equal(
      afterHotLoadModels[MODEL_KEY_MULTILEG]?.activeArtifactDigest,
      multilegV1.artifactDigest,
      'Hot-loading peer-dinner-ranker must not disturb multileg-replan-ranker',
    );
    assert.equal(afterHotLoadModels[MODEL_KEY_PEER_DINNER]?.activeArtifactDigest, peerV1.artifactDigest);
  } finally {
    await singleModelServer.close();
  }

  // 3. Start live EIGOS Gateway backed by NOBYPASSRLS vmDb and real secretRef resolver!
  const secrets = {
    async get(ref: string) {
      if (ref === 'eigos_ml_compute_token') return computeBearerToken;
      throw new Error(`Unknown secretRef: ${ref}`);
    },
  };
  const gateway = createApp(
    config,
    vmDb,
    async () => {
      throw new Error('No external DiDi source needed for Peer A2A ML closed loop');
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
  const gwAddr = gatewayServer.address() as AddressInfo;
  const gatewayUrl = `http://127.0.0.1:${gwAddr.port}`;

  const signToken = (sub: string) =>
    identity.sign(
      {
        [config.OAUTH_TENANT_CLAIM]: identity.tenant,
        azp: 'existing-client',
        scope: 'ontology:read ontology:write tasks:read tasks:write',
      },
      sub,
      config.PUBLIC_URL,
    );
  const opToken = await signToken(opSub);
  const aliceToken = await signToken(aliceSub);
  const bobToken = await signToken(bobSub);
  const outsiderToken = await signToken(outsiderSub);

  // 4. Bootstrap Peer Dinner ML endpoint (`org:peer_dinner_ml`) + MultiLeg endpoint (operator scope) on the SAME compute server!
  const peerBootstrap = await runBootstrapPeerDinnerMlLoop({
    gatewayUrl,
    token: opToken,
    artifactDir,
    artifactOutPath: peerV1Path,
    endpointBaseUrl: computeProc.baseUrl,
    secretRef: 'eigos_ml_compute_token',
    modelVersion: '1.0.0',
    seed: 42,
    l2Lambda: 0.1,
    scenarioCount: 60,
    cvFolds: 5,
    trainedAt: '2026-12-13T00:00:00.000Z',
    fetch: closeConnectionFetch,
  });
  assert.equal(peerBootstrap.organizationId, PEER_DINNER_ML_ORG_ID);
  assert.equal(peerBootstrap.artifact.artifactDigest, peerV1.artifactDigest);
  assert.equal(peerBootstrap.binding?.binding.artifactDigest, peerV1.artifactDigest);
  assert.equal(peerBootstrap.binding?.binding.reloadReceipt?.verifiedDigest, peerV1.artifactDigest);
  assert.equal(peerBootstrap.binding?.binding.reloadReceipt?.healthChecked, true);

  const multilegBootstrap = await runBootstrapMultilegMlLoop({
    gatewayUrl,
    token: opToken,
    artifactDir,
    artifactOutPath: multilegV1Path,
    endpointBaseUrl: computeProc.baseUrl,
    secretRef: 'eigos_ml_compute_token',
    modelVersion: '1.0.0',
    seed: 42,
    l2Lambda: 0.1,
    scenarioCount: 60,
    cvFolds: 5,
    trainedAt: '2026-12-13T00:00:00.000Z',
    fetch: closeConnectionFetch,
  });
  assert.equal(multilegBootstrap.artifact.artifactDigest, multilegV1.artifactDigest);

  const opMlClient = new OntologyClient({
    baseUrl: gatewayUrl,
    token: opToken,
    ontology: 'Eigos',
    organization: PEER_DINNER_ML_ORG_ID,
    fetch: closeConnectionFetch,
  });

  // 5. Security proofs: 1-byte tamper -> 409 Conflict; unbound function -> 409 Conflict; cross-tenant RLS -> 403 / 0 rows
  const tamperedDigest = (peerV1.artifactDigest[0] === 'a' ? 'b' : 'a') + peerV1.artifactDigest.slice(1);
  await assert.rejects(
    () =>
      opMlClient.registerModelArtifact({
        artifactDigest: tamperedDigest,
        modelName: DEFAULT_PEER_DINNER_MODEL_NAME,
        modelVersion: '1.0.0',
        artifactKind: 'weights_bundle',
        artifactUri: pathToFileURL(peerV1Path).href,
      }),
    (err: unknown) => err instanceof OntologyHttpError && err.status === 409,
    '1-byte tampered ModelArtifact re-registration MUST fail closed with HTTP 409 Conflict',
  );

  // Tampered file on disk must be rejected with 409 by POST /v1/models/peer-dinner-ranker/reload preserving v1.0.0!
  const tamperedPath = join(artifactDir, 'peer-dinner-tampered.json');
  const tamperedContent = (await readFile(peerV1Path, 'utf8')).replace(
    `"bias": ${peerV1.bias}`,
    `"bias": ${peerV1.bias + 0.001}`,
  );
  await writeFile(tamperedPath, tamperedContent, 'utf8');
  const tamperReloadRes = await closeConnectionFetch(`${computeProc.baseUrl}${PEER_DINNER_RELOAD_ROUTE}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${computeBearerToken}`,
    },
    body: JSON.stringify({
      artifactPath: tamperedPath,
      artifactDigest: peerV1.artifactDigest,
    }),
  });
  assert.equal(tamperReloadRes.status, 409, '1-byte tampered artifact reload MUST return 409 Conflict');

  // Unbound function cannot invoke eigos-peer-dinner-ranker!
  await assert.rejects(
    () =>
      opMlClient.invokeComputeEndpoint({
        name: DEFAULT_PEER_DINNER_ENDPOINT_NAME,
        functionName: 'validateMultiLegTrip',
        input: { candidates: [] },
      }),
    (err: unknown) => err instanceof OntologyHttpError && err.status === 409,
    'Unbound function invoking eigos-peer-dinner-ranker MUST fail closed with 409 Conflict',
  );

  // Outsider & regular users have zero visibility into org:peer_dinner_ml
  const outsiderMlClient = new OntologyClient({
    baseUrl: gatewayUrl,
    token: outsiderToken,
    ontology: 'Eigos',
    organization: PEER_DINNER_ML_ORG_ID,
    fetch: closeConnectionFetch,
  });
  await assert.rejects(
    () => outsiderMlClient.listComputeOutcomes({ endpointName: DEFAULT_PEER_DINNER_ENDPOINT_NAME }),
    (err: unknown) => err instanceof OntologyHttpError && err.status === 403,
    'Non-member Owner C MUST be blocked from org:peer_dinner_ml',
  );
  const outsiderPgCount = await vmDb.withOwner(charlieOutsider, async () => {
    const { rows } = await vmDb!.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM ${vmDb!.schema}.compute_endpoints WHERE name = $1`,
      [DEFAULT_PEER_DINNER_ENDPOINT_NAME],
    );
    return Number(rows[0]!.cnt);
  });
  assert.equal(outsiderPgCount, 0, 'Non-member Owner C must see 0 compute_endpoints rows under NOBYPASSRLS');

  // 6. Set up consented cross-user Peer A2A pair (Alice <-> Bob) via PeerA2AService wired with real ComputeRegistry!
  const peerComputeRegistry = new ComputeRegistry(vmDb, {
    allowLocalHttp: true,
    secrets,
  });
  const peerService = new PeerA2AService(vmDb, {
    allowLoopbackHttp: true,
    computeRegistry: peerComputeRegistry,
  });

  await vmDb.withOwner(alice, () =>
    peerService.upsertPeerProfile(alice, {
      handle: 'ml_alice',
      displayName: 'Alice ML Host',
      discoverability: 'contacts_only',
    }),
  );
  await vmDb.withOwner(bob, () =>
    peerService.upsertPeerProfile(bob, {
      handle: 'ml_bob',
      displayName: 'Bob ML Guest',
      discoverability: 'contacts_only',
    }),
  );
  const conn = await vmDb.withOwner(alice, () =>
    peerService.requestPeerConnection(alice, { handle: 'ml_bob' }),
  );
  await vmDb.withOwner(bob, () =>
    peerService.respondPeerConnection(bob, { connectionId: conn.id, action: 'accept' }),
  );

  const venues = makeVenueCandidates();
  const secretCanaries = [
    'SUPER_SECRET_ALLERGY_SHELLFISH_991',
    'PRIVATE_CUISINE_NOTE_KOBE_882',
    'SECRET_HOME_DISTRICT_XUHUI_773',
    'SECRET_WORK_DISTRICT_YANGPU_664',
    '31.19',
    '121.44',
    '31.28',
    '121.52',
    alice,
    bob,
    aliceSub,
    bobSub,
    'ml_alice',
    'ml_bob',
    '2027-08-15T18:30:00+08:00',
    '2027-08-15T21:30:00+08:00',
  ];

  // Helper to create & respond on a cross-user dinner session (Alice + Bob + optional Guest) with secret canary PSP values
  async function createAndPopulateSession(title: string, opts?: { withGuest?: boolean; expiresInHours?: number }) {
    const proposed = await vmDb!.withOwner(alice, () =>
      peerService.proposeDinnerCoordination(alice, {
        title,
        city: 'Shanghai',
        durationMinutes: 120,
        budgetMinorMin: 15_000,
        budgetMinorMax: 30_000,
        currency: 'CNY',
        candidateWindows: [
          { start: '2027-08-15T18:30:00+08:00', end: '2027-08-15T21:30:00+08:00', timeZone: 'Asia/Shanghai' },
          { start: '2027-08-16T12:00:00+08:00', end: '2027-08-16T14:30:00+08:00', timeZone: 'Asia/Shanghai' },
        ],
        peerHandles: ['ml_bob'],
        guestLabels: opts?.withGuest ? ['Charlie Secret Guest'] : [],
        hostFreeWindows: [
          { start: '2027-08-15T18:30:00+08:00', end: '2027-08-15T21:30:00+08:00', timeZone: 'Asia/Shanghai' },
          { start: '2027-08-16T12:00:00+08:00', end: '2027-08-16T14:30:00+08:00', timeZone: 'Asia/Shanghai' },
        ],
        hostDietaryPrefs: {
          preferredCuisines: ['Cantonese', 'Japanese'],
          allergies: ['SUPER_SECRET_ALLERGY_SHELLFISH_991'],
          notes: 'PRIVATE_CUISINE_NOTE_KOBE_882',
          maxBudgetMinor: 29_500,
        },
        hostApproxArea: {
          city: 'Shanghai',
          district: 'SECRET_HOME_DISTRICT_XUHUI_773',
          lat: 31.19,
          lng: 121.44,
        },
        venueCandidates: venues,
        expiresInHours: opts?.expiresInHours ?? 72,
      }),
    );

    const afterBob = await vmDb!.withOwner(bob, () =>
      peerService.submitCoordinationResponse(bob, {
        sessionId: proposed.session.id,
        status: 'responded',
        freeWindows: [
          { start: '2027-08-15T18:30:00+08:00', end: '2027-08-15T21:30:00+08:00', timeZone: 'Asia/Shanghai' },
          { start: '2027-08-16T12:00:00+08:00', end: '2027-08-16T14:30:00+08:00', timeZone: 'Asia/Shanghai' },
        ],
        dietaryPrefs: {
          preferredCuisines: ['Cantonese'],
          maxBudgetMinor: 30_000,
        },
        approxArea: {
          city: 'Shanghai',
          district: 'SECRET_WORK_DISTRICT_YANGPU_664',
          lat: 31.28,
          lng: 121.52,
        },
      }),
    );

    if (opts?.withGuest && proposed.guestInvites[0]) {
      const guestSession = await peerService.submitGuestCoordinationResponse(
        proposed.guestInvites[0].guestToken,
        {
          status: 'responded',
          freeWindows: [
            { start: '2027-08-15T18:30:00+08:00', end: '2027-08-15T21:30:00+08:00', timeZone: 'Asia/Shanghai' },
          ],
          dietaryPrefs: { preferredCuisines: ['Japanese', 'Cantonese'] },
          approxArea: { city: 'Shanghai', district: 'SECRET_GUEST_DISTRICT_555', lat: 31.22, lng: 121.45 },
        },
      );
      return { sessionId: proposed.session.id, guestToken: proposed.guestInvites[0].guestToken, view: guestSession };
    }

    return { sessionId: proposed.session.id, guestToken: undefined, view: afterBob };
  }

  async function readSessionRaw(sessionId: string): Promise<{ revision: number; properties: CoordinationSessionObject }> {
    const { rows } = await adminDb.query<{ revision: number; properties: CoordinationSessionObject }>(
      `SELECT revision, properties
         FROM ${adminDb.schema}.objects
        WHERE owner = $1 AND type = $2 AND id = $3`,
      [`org:${coordOrgId(sessionId)}`, coordinationSessionType, sessionId],
    );
    assert.ok(rows[0], `Session ${sessionId} not found in objects table`);
    return { revision: Number(rows[0].revision), properties: rows[0].properties };
  }

  // 7. SESSION 1: Auto-compute on all responses -> live ctx.compute.invoke -> Adversarial PSP Audit -> consensus_rank_1 + retry idempotency
  const healthBeforeS1 = await fetchJsonHealth(`${computeProc.baseUrl}${PEER_DINNER_HEALTH_ROUTE}`);
  const reqCountBeforeS1 = Number(healthBeforeS1.body.requestCount ?? 0);

  const s1 = await createAndPopulateSession('Session 1 Rank-1 Consensus', { withGuest: true });
  const s1Raw = await readSessionRaw(s1.sessionId);
  assert.equal(s1Raw.properties.status, 'proposed');
  assert.ok(s1Raw.properties.lastComputeInvocationId, 'Session 1 must stamp lastComputeInvocationId from live ML inference');
  assert.equal(s1Raw.properties.lastModelArtifactDigest, peerV1.artifactDigest);
  assert.equal(s1Raw.properties.lastModelName, DEFAULT_PEER_DINNER_MODEL_NAME);
  assert.equal(s1Raw.properties.lastModelVersion, '1.0.0');
  assert.equal(s1Raw.properties.lastModelBindingId, peerBootstrap.binding!.binding.id);
  assert.equal(
    'lastRankedCandidatesJson' in s1Raw.properties,
    false,
    'P1-2: CoordinationSession must NOT persist lastRankedCandidatesJson feature vectors',
  );

  const healthAfterS1 = await fetchJsonHealth(`${computeProc.baseUrl}${PEER_DINNER_HEALTH_ROUTE}`);
  assert.ok(
    Number(healthAfterS1.body.requestCount) > reqCountBeforeS1,
    'Live apps/compute-ml peer-dinner-ranker requestCount must increment on Peer A2A compute',
  );

  // P1-1: Verify rankCoordinationDinnerProposals is excluded from peerCoordinationAccountResources & consumer /mcp,
  // succeeds ONLY for authorized platform operators in org:peer_dinner_ml, and rejects consumer/read-only/session-participant callers with 403!
  assert.equal(
    peerCoordinationAccountResources.has(`Eigos/function/${peerCoordinationFunctionNames.rankDinnerProposals}`),
    false,
    'P1-1: peerCoordinationAccountResources must exclude rankCoordinationDinnerProposals',
  );
  await syncAccountGrants(adminDb, published);
  await syncPeerCoordinationAccountGrants(adminDb, published);
  const accounts = new Accounts(adminDb, 'open');
  const consumerOwner = digest([config.OAUTH_ISSUER!, identity.tenant, 'peer-ml-consumer-beta-76']);
  await accounts.provision(consumerOwner, digest(['peer-ml-consumer-76@example.test']));
  await accounts.approve(consumerOwner);
  const consumerAgentToken = await accounts.issueAgentToken(consumerOwner);
  assert.ok(consumerAgentToken, 'Expected real consumer agent token for /mcp verification');

  const mcpClient = new Client({ name: 'test-76-consumer-mcp', version: '1.0.0' });
  const mcpTransport = new StreamableHTTPClientTransport(new URL(`${gatewayUrl}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${consumerAgentToken}` } },
  });
  await mcpClient.connect(mcpTransport);
  try {
    const listedTools = await mcpClient.listTools();
    const toolNames = new Set(listedTools.tools.map((tool) => tool.name));
    assert.equal(
      toolNames.has(`function_${peerCoordinationFunctionNames.rankDinnerProposals}`),
      false,
      'P1-1: consumer /mcp tools/list must NEVER expose function_rankCoordinationDinnerProposals',
    );
    assert.ok(toolNames.has('action_UpsertPeerProfile'));
    for (const peerTool of [
      'peer_register_profile',
      'peer_create_invite',
      'peer_accept_invite',
      'peer_request_connection',
      'peer_respond_connection',
      'peer_discover_agents',
      'peer_propose_dinner',
      'peer_list_coordinations',
      'peer_respond_coordination',
      'peer_compute_proposals',
      'peer_confirm_coordination',
      'peer_cancel_coordination',
    ]) {
      assert.ok(toolNames.has(peerTool), `Expected consumer /mcp tool ${peerTool}`);
    }
  } finally {
    await mcpClient.close();
  }

  // Real memberAccess: true consumer account — EVEN when added as an active editor member of coord_<s1> —
  // attempting to call rankCoordinationDinnerProposals directly MUST get 403!
  const aliceS1OrgClient = new OntologyClient({
    baseUrl: gatewayUrl,
    token: aliceToken,
    ontology: 'Eigos',
    fetch: closeConnectionFetch,
  });
  await aliceS1OrgClient.setOrganizationMember({
    organizationId: coordOrgId(s1.sessionId),
    memberOwner: consumerOwner,
    role: 'editor',
  });
  const consumerHttpClient = new OntologyClient({
    baseUrl: gatewayUrl,
    token: consumerAgentToken,
    ontology: 'Eigos',
    fetch: closeConnectionFetch,
  });
  await assert.rejects(
    () =>
      consumerHttpClient.evaluate(
        peerCoordinationFunctionNames.rankDinnerProposals,
        { session: { type: coordinationSessionType, id: s1.sessionId } },
        { organization: coordOrgId(s1.sessionId) } as Record<string, unknown>,
      ),
    (err: unknown) => err instanceof OntologyHttpError && err.status === 403,
    'P1-1: Real memberAccess consumer participant of coord_<s1> MUST receive 403 calling rankCoordinationDinnerProposals directly',
  );

  // Authorized platform operator in org:peer_dinner_ml succeeds directly:
  const directRankRes = rankCoordinationDinnerProposalsResultSchema.parse(
    await opMlClient.evaluate(
      peerCoordinationFunctionNames.rankDinnerProposals,
      { session: { type: coordinationSessionType, id: s1.sessionId } },
      { organization: PEER_DINNER_ML_ORG_ID } as Record<string, unknown>,
    ),
  );
  assert.equal(directRankRes.computeProvenance.modelArtifactDigest, peerV1.artifactDigest);
  assert.equal(directRankRes.computeProvenance.servedModelArtifactDigest, peerV1.artifactDigest);
  assert.equal(directRankRes.proposals.length, 3);

  // Session participant Alice (outside org:peer_dinner_ml) MUST receive 403 Forbidden (no self-escalation!):
  const aliceCoordClient = new OntologyClient({
    baseUrl: gatewayUrl,
    token: aliceToken,
    ontology: 'Eigos',
    organization: coordOrgId(s1.sessionId),
    fetch: closeConnectionFetch,
  });
  await assert.rejects(
    () =>
      aliceCoordClient.evaluate(
        peerCoordinationFunctionNames.rankDinnerProposals,
        { session: { type: coordinationSessionType, id: s1.sessionId } },
        { organization: coordOrgId(s1.sessionId) } as Record<string, unknown>,
      ),
    (err: unknown) => err instanceof OntologyHttpError && err.status === 403,
    'P1-1: Session participant Alice in coord_<sessionId> MUST receive 403 calling rankCoordinationDinnerProposals directly',
  );

  // Read-only participant token (tasks:read + ontology:read only) MUST receive 403 Forbidden:
  const aliceReadOnlyToken = await identity.sign(
    {
      [config.OAUTH_TENANT_CLAIM]: identity.tenant,
      azp: 'existing-client',
      scope: 'tasks:read ontology:read',
    },
    aliceSub,
    config.PUBLIC_URL,
  );
  const aliceReadOnlyClient = new OntologyClient({
    baseUrl: gatewayUrl,
    token: aliceReadOnlyToken,
    ontology: 'Eigos',
    fetch: closeConnectionFetch,
  });
  await assert.rejects(
    () =>
      aliceReadOnlyClient.evaluate(
        peerCoordinationFunctionNames.rankDinnerProposals,
        { session: { type: coordinationSessionType, id: s1.sessionId } },
        { organization: coordOrgId(s1.sessionId) } as Record<string, unknown>,
      ),
    (err: unknown) => err instanceof OntologyHttpError && err.status === 403,
    'P1-1: Read-only participant (tasks:read) MUST receive 403 calling rankCoordinationDinnerProposals',
  );

  // Read-only viewer in org:peer_dinner_ml MUST also receive 403 Forbidden (verified with explicit org:peer_dinner_ml scope!):
  const mlViewerSub = 'peer-ml-readonly-viewer';
  const mlViewer = digest([config.OAUTH_ISSUER!, identity.tenant, mlViewerSub]);
  await setGrants(adminDb, mlViewer, userGrants);
  await opMlClient.setOrganizationMember({
    organizationId: PEER_DINNER_ML_ORG_ID,
    memberOwner: mlViewer,
    role: 'viewer',
  });
  const mlViewerToken = await signToken(mlViewerSub);
  const mlViewerClient = new OntologyClient({
    baseUrl: gatewayUrl,
    token: mlViewerToken,
    ontology: 'Eigos',
    fetch: closeConnectionFetch,
  });
  await assert.rejects(
    () =>
      mlViewerClient.evaluate(
        peerCoordinationFunctionNames.rankDinnerProposals,
        { session: { type: coordinationSessionType, id: s1.sessionId } },
        { organization: PEER_DINNER_ML_ORG_ID } as Record<string, unknown>,
      ),
    (err: unknown) => err instanceof OntologyHttpError && err.status === 403,
    'P1-1: Read-only viewer in org:peer_dinner_ml MUST receive 403 calling rankCoordinationDinnerProposals',
  );

  // Unrelated Owner C MUST receive 403 Forbidden:
  const outsiderBaseClient = new OntologyClient({
    baseUrl: gatewayUrl,
    token: outsiderToken,
    ontology: 'Eigos',
    fetch: closeConnectionFetch,
  });
  await assert.rejects(
    () =>
      outsiderBaseClient.evaluate(peerCoordinationFunctionNames.rankDinnerProposals, {
        session: { type: coordinationSessionType, id: s1.sessionId },
      }),
    (err: unknown) => err instanceof OntologyHttpError && err.status === 403,
    'Unrelated Owner C MUST receive 403 PermissionDenied calling rankCoordinationDinnerProposals on Session 1',
  );

  // ADVERSARIAL PSP AUDIT: inspect PostgreSQL 17 `compute_invocations.request_payload` + `result` + `execution_trace(kind='compute')` + `CoordinationSession`!
  const s1InvId = s1Raw.properties.lastComputeInvocationId!;
  const invRowRes = await adminDb.query<{
    id: string;
    owner: string;
    status: string;
    function_name: string;
    model_artifact_digest: string;
    model_name: string;
    model_version: string;
    model_binding_id: string;
    request_payload: Record<string, unknown>;
    result: Record<string, unknown>;
  }>(
    `SELECT id, owner, status, function_name, model_artifact_digest, model_name, model_version,
            model_binding_id, request_payload, result
       FROM ${adminDb.schema}.compute_invocations
      WHERE id = $1`,
    [s1InvId],
  );
  assert.equal(invRowRes.rows.length, 1);
  const invRow = invRowRes.rows[0]!;
  assert.equal(invRow.owner, `org:${PEER_DINNER_ML_ORG_ID}`);
  assert.equal(invRow.status, 'succeeded');
  assert.equal(invRow.function_name, peerCoordinationFunctionNames.rankDinnerProposals);
  assert.equal(invRow.model_artifact_digest, peerV1.artifactDigest);
  assert.equal(invRow.model_name, DEFAULT_PEER_DINNER_MODEL_NAME);
  assert.equal(invRow.model_version, '1.0.0');
  assert.equal(invRow.model_binding_id, peerBootstrap.binding?.binding.id);

  const rawReqPayloadStr = JSON.stringify(invRow.request_payload);
  const rawResultStr = JSON.stringify(invRow.result);
  const rawSessionPropsStr = JSON.stringify(s1Raw.properties);
  for (const canary of [...secretCanaries, 'Charlie Secret Guest', 'SECRET_GUEST_DISTRICT_555']) {
    assert.equal(
      rawReqPayloadStr.includes(canary),
      false,
      `PSP LEAK DETECTED: compute_invocations.request_payload contained '${canary}'`,
    );
    assert.equal(
      rawResultStr.includes(canary),
      false,
      `PSP LEAK DETECTED: compute_invocations.result contained '${canary}'`,
    );
  }
  // P1-2: Reading CoordinationSession as participant Alice via Objects.read / query_ontology MUST expose ZERO feature vectors or lastRankedCandidatesJson!
  const aliceSessionObj = await vmDb.withOwner(alice, async () => {
    const accessA = await Access.load(vmDb!, { owner: alice, scopes: ['ontology:read'] });
    return new Objects(vmDb!, published, accessA.forOrganization(coordOrgId(s1.sessionId))).read({
      type: coordinationSessionType,
      id: s1.sessionId,
    });
  });
  const aliceReadSessionStr = JSON.stringify(aliceSessionObj.properties);
  for (const forbiddenSessionField of [
    'lastRankedCandidatesJson',
    ...PEER_DINNER_FEATURE_NAMES,
  ]) {
    assert.equal(
      aliceReadSessionStr.includes(forbiddenSessionField),
      false,
      `P1-2 FEATURE LEAK DETECTED: participant-readable CoordinationSession contained '${forbiddenSessionField}'`,
    );
  }
  // Ensure CoordinationSession stored row itself leaks zero participant private districts/allergies/notes
  for (const pspOnly of [
    'PRIVATE_CUISINE_NOTE_KOBE_882',
    'SECRET_HOME_DISTRICT_XUHUI_773',
    'SECRET_WORK_DISTRICT_YANGPU_664',
    'SECRET_GUEST_DISTRICT_555',
    '31.19',
    '121.44',
    '31.28',
    '121.52',
  ]) {
    assert.equal(
      rawSessionPropsStr.includes(pspOnly),
      false,
      `PSP LEAK DETECTED: CoordinationSession row contained '${pspOnly}'`,
    );
  }

  // Verify exact 10 anonymized feature keys in stored request_payload
  const storedInput = (invRow.request_payload.input ?? invRow.request_payload) as {
    featureSpecDigest: string;
    sessionSummary: Record<string, unknown>;
    candidates: Array<{ candidateIndex: number; termsDigest: string; features: Record<string, number> }>;
  };
  assert.equal(storedInput.featureSpecDigest, PEER_DINNER_FEATURE_SPEC_DIGEST);
  assert.deepEqual(
    Object.keys(storedInput.sessionSummary).sort(),
    ['activeParticipantCount', 'candidateCount', 'durationMinutes', 'sessionId'],
  );
  assert.ok(storedInput.candidates.length >= 3);
  for (const cand of storedInput.candidates) {
    assert.deepEqual(Object.keys(cand).sort(), ['candidateIndex', 'features', 'termsDigest']);
    assert.deepEqual(Object.keys(cand.features).sort(), [...PEER_DINNER_FEATURE_NAMES].sort());
  }

  // Verify execution_trace(kind='compute') persisted with identical invocationId & modelArtifactDigest & x-mdn-served-model-digest match!
  const traceRows = await adminDb.query<{ event: Record<string, unknown> }>(
    `SELECT event FROM ${adminDb.schema}.execution_trace
      WHERE owner = $1 AND event->>'kind' = 'compute' AND event->>'invocationId' = $2`,
    [`org:${PEER_DINNER_ML_ORG_ID}`, s1InvId],
  );
  assert.equal(traceRows.rows.length, 1, 'execution_trace(kind=compute) must record invocation');
  assert.equal(traceRows.rows[0]!.event.modelArtifactDigest, peerV1.artifactDigest);
  assert.equal(traceRows.rows[0]!.event.servedModelArtifactDigest, peerV1.artifactDigest);
  assert.equal(traceRows.rows[0]!.event.servedDigestMismatch, false);
  assert.equal(traceRows.rows[0]!.event.functionName, peerCoordinationFunctionNames.rankDinnerProposals);

  // Verify toSessionView exposes NO internal ML provenance noise or other participants' PSP!
  const aliceView = await vmDb.withOwner(alice, () => peerService.getCoordinationSession(alice, s1.sessionId));
  assert.equal('lastComputeInvocationId' in aliceView, false);
  assert.equal('lastRankedCandidatesJson' in aliceView, false);
  const bobInAliceView = aliceView.participants.find((p) => p.displayLabel === '@ml_bob')!;
  assert.equal(bobInAliceView.freeWindows, undefined);
  assert.equal(bobInAliceView.dietaryPrefs, undefined);
  assert.equal(bobInAliceView.approxArea, undefined);

  // Confirm rank-1 proposal across all 3 participants -> records `consensus_rank_1`!
  const s1Rank1Digest = aliceView.proposals[0]!.termsDigest;
  await vmDb.withOwner(alice, () =>
    peerService.confirmCoordinationProposal(alice, { sessionId: s1.sessionId, termsDigest: s1Rank1Digest }),
  );
  await vmDb.withOwner(bob, () =>
    peerService.confirmCoordinationProposal(bob, { sessionId: s1.sessionId, termsDigest: s1Rank1Digest }),
  );
  const guestConfirmed = await peerService.confirmGuestCoordinationProposal(s1.guestToken!, {
    termsDigest: s1Rank1Digest,
  });
  assert.equal(guestConfirmed.status, 'confirmed');
  const s1ConfirmedRev = (await readSessionRaw(s1.sessionId)).revision;

  // Retry ConfirmCoordinationProposal idempotently -> ZERO spurious revision bump & ZERO duplicate outcome rows!
  await vmDb.withOwner(alice, () =>
    peerService.confirmCoordinationProposal(alice, { sessionId: s1.sessionId, termsDigest: s1Rank1Digest }),
  );
  assert.equal(
    (await readSessionRaw(s1.sessionId)).revision,
    s1ConfirmedRev,
    'Idempotent confirm retry must not bump session revision',
  );

  const s1InvWithOutcomes = await opMlClient.getComputeInvocation<
    ComputeInvocationRecord & { outcomes?: PredictionOutcomeRecord[] }
  >(s1InvId, { includeOutcomes: true });
  assert.equal(s1InvWithOutcomes.outcomes?.length, 1);
  assert.equal(s1InvWithOutcomes.outcomes![0]!.outcomeLabel, 'consensus_rank_1');
  assert.equal((s1InvWithOutcomes.outcomes![0]!.errorMetrics as Record<string, number>).top1Hit, 1);
  assert.equal((s1InvWithOutcomes.outcomes![0]!.errorMetrics as Record<string, number>).rankRegret, 0);

  // 8. SESSION 2: Proposal invalidation via RespondCoordination (`proposal_invalidated_by_response`),
  //    then recompute + confirm rank-2 (`consensus_lower_rank`) + anti-spoofing checks!
  const s2 = await createAndPopulateSession('Session 2 Invalidation & Rank-2 Consensus');
  const s2InitialRaw = await readSessionRaw(s2.sessionId);
  const s2FirstInvId = s2InitialRaw.properties.lastComputeInvocationId!;
  assert.ok(s2FirstInvId);

  const s2ViewBeforeInv = await vmDb.withOwner(alice, () => peerService.getCoordinationSession(alice, s2.sessionId));
  const aliceS2Client = new OntologyClient({
    baseUrl: gatewayUrl,
    token: aliceToken,
    ontology: 'Eigos',
    organization: coordOrgId(s2.sessionId),
    fetch: closeConnectionFetch,
  });

  // Cross-session spoof on ConfirmCoordinationProposal MUST fail closed (409)!
  await assert.rejects(
    () =>
      aliceS2Client.apply({
        action: peerCoordinationActions.confirmProposal,
        requestId: `spoof-confirm-s1-on-s2:${randomUUID()}`,
        input: {
          session: { type: coordinationSessionType, id: s2.sessionId },
          termsDigest: s2ViewBeforeInv.proposals[0]!.termsDigest,
          computeInvocationId: s1InvId,
        },
      }),
    (err: unknown) => err instanceof OntologyHttpError && err.status === 409,
    'Cross-session computeInvocationId spoof on ConfirmCoordinationProposal MUST fail closed with 409',
  );

  // Cross-session spoof on CancelCoordinationSession MUST fail closed (409)!
  await assert.rejects(
    () =>
      aliceS2Client.apply({
        action: peerCoordinationActions.cancelSession,
        requestId: `spoof-cancel-s1-on-s2:${randomUUID()}`,
        input: {
          session: { type: coordinationSessionType, id: s2.sessionId },
          computeInvocationId: s1InvId,
        },
      }),
    (err: unknown) => err instanceof OntologyHttpError && err.status === 409,
    'Cross-session computeInvocationId spoof on CancelCoordinationSession MUST fail closed with 409',
  );

  // Trigger RespondCoordination via live Gateway HTTP while `proposed` -> invalidates prior proposals (`proposed -> collecting`) and records `proposal_invalidated_by_response`!
  const bobS2Client = new OntologyClient({
    baseUrl: gatewayUrl,
    token: bobToken,
    ontology: 'Eigos',
    organization: coordOrgId(s2.sessionId),
    fetch: closeConnectionFetch,
  });
  await bobS2Client.apply({
    action: peerCoordinationActions.respondCoordination,
    requestId: `s2-invalidate:${randomUUID()}`,
    input: {
      session: { type: coordinationSessionType, id: s2.sessionId },
      status: 'responded',
      freeWindows: [
        { start: '2027-08-15T18:30:00+08:00', end: '2027-08-15T21:30:00+08:00', timeZone: 'Asia/Shanghai' },
      ],
      dietaryPrefs: { preferredCuisines: ['Japanese', 'Cantonese'], maxBudgetMinor: 29_000 },
      approxArea: { city: 'Shanghai', district: 'SECRET_BOB_UPDATED_DISTRICT_999', lat: 31.26, lng: 121.50 },
    },
  });

  const s2AfterInvalidateRaw = await readSessionRaw(s2.sessionId);
  assert.equal(s2AfterInvalidateRaw.properties.status, 'collecting');
  assert.equal(s2AfterInvalidateRaw.properties.lastComputeInvocationId, null);

  const s2FirstInvOutcomes = await opMlClient.getComputeInvocation<
    ComputeInvocationRecord & { outcomes?: PredictionOutcomeRecord[] }
  >(s2FirstInvId, { includeOutcomes: true });
  assert.equal(s2FirstInvOutcomes.outcomes?.length, 1);
  assert.equal(s2FirstInvOutcomes.outcomes![0]!.outcomeLabel, 'proposal_invalidated_by_response');
  assert.equal(
    JSON.stringify(s2FirstInvOutcomes.outcomes![0]!.actualValue).includes('SECRET_BOB_UPDATED_DISTRICT_999'),
    false,
  );

  // Recompute proposals via live Gateway HTTP (`ComputeCoordinationProposals` -> live Gateway `ctx.compute.invoke`), then confirm rank-2 (`consensus_lower_rank`)!
  await aliceS2Client.apply({
    action: peerCoordinationActions.computeProposals,
    requestId: `s2-recompute:${randomUUID()}`,
    input: { session: { type: coordinationSessionType, id: s2.sessionId } },
  });
  const s2Recomputed = await vmDb.withOwner(alice, () => peerService.getCoordinationSession(alice, s2.sessionId));
  assert.ok(s2Recomputed.proposals.length >= 2);
  const s2Rank2Digest = s2Recomputed.proposals[1]!.termsDigest;
  const s2SecondRaw = await readSessionRaw(s2.sessionId);
  const s2SecondInvId = s2SecondRaw.properties.lastComputeInvocationId!;
  assert.notEqual(s2SecondInvId, s2FirstInvId);

  await vmDb.withOwner(alice, () =>
    peerService.confirmCoordinationProposal(alice, { sessionId: s2.sessionId, termsDigest: s2Rank2Digest }),
  );
  await vmDb.withOwner(bob, () =>
    peerService.confirmCoordinationProposal(bob, { sessionId: s2.sessionId, termsDigest: s2Rank2Digest }),
  );

  const s2SecondOutcomes = await opMlClient.getComputeInvocation<
    ComputeInvocationRecord & { outcomes?: PredictionOutcomeRecord[] }
  >(s2SecondInvId, { includeOutcomes: true });
  assert.equal(s2SecondOutcomes.outcomes?.length, 1);
  assert.equal(s2SecondOutcomes.outcomes![0]!.outcomeLabel, 'consensus_lower_rank');
  assert.equal((s2SecondOutcomes.outcomes![0]!.errorMetrics as Record<string, number>).top1Hit, 0);
  assert.equal((s2SecondOutcomes.outcomes![0]!.errorMetrics as Record<string, number>).rankRegret, 1);

  // 9. SESSION 3: Cancellation -> `session_canceled` + retry idempotency
  const s3 = await createAndPopulateSession('Session 3 Canceled');
  const s3InvId = (await readSessionRaw(s3.sessionId)).properties.lastComputeInvocationId!;
  await vmDb.withOwner(alice, () => peerService.cancelCoordinationSession(alice, { sessionId: s3.sessionId }));
  const s3CanceledRev = (await readSessionRaw(s3.sessionId)).revision;
  await vmDb.withOwner(alice, () => peerService.cancelCoordinationSession(alice, { sessionId: s3.sessionId }));
  assert.equal((await readSessionRaw(s3.sessionId)).revision, s3CanceledRev, 'Cancel retry must not bump revision');

  const s3Outcomes = await opMlClient.getComputeInvocation<
    ComputeInvocationRecord & { outcomes?: PredictionOutcomeRecord[] }
  >(s3InvId, { includeOutcomes: true });
  assert.equal(s3Outcomes.outcomes?.length, 1);
  assert.equal(s3Outcomes.outcomes![0]!.outcomeLabel, 'session_canceled');

  // 10. SESSION 4: Expiration -> `session_expired` + retry idempotency
  const s4Id = randomUUID();
  const s4OrgId = coordOrgId(s4Id);
  const aliceBaseClient = new OntologyClient({
    baseUrl: gatewayUrl,
    token: aliceToken,
    ontology: 'Eigos',
    fetch: closeConnectionFetch,
  });
  await aliceBaseClient.createOrganization({
    id: s4OrgId,
    displayName: 'Session 4 Short TTL',
    members: [
      { memberOwner: bob, role: 'editor' },
      { memberOwner: PEER_SOLVER_ACTOR, role: 'editor' },
      { memberOwner: PEER_GUEST_ACTOR, role: 'editor' },
    ],
  });
  const aliceS4Client = new OntologyClient({
    baseUrl: gatewayUrl,
    token: aliceToken,
    ontology: 'Eigos',
    organization: s4OrgId,
    fetch: closeConnectionFetch,
  });
  const s4ExpiresAt = new Date(Date.now() + 18_000);
  await aliceS4Client.apply({
    action: peerCoordinationActions.proposeDinner,
    requestId: `s4-propose:${s4Id}`,
    input: {
      sessionId: s4Id,
      title: 'Session 4 Expired',
      city: 'Shanghai',
      durationMinutes: 120,
      currency: 'CNY',
      candidateWindows: [
        { start: '2027-08-15T18:30:00+08:00', end: '2027-08-15T21:30:00+08:00', timeZone: 'Asia/Shanghai' },
      ],
      peerHandles: ['ml_bob'],
      guestLabels: [],
      venueCandidates: venues,
      expiresInHours: 1,
      expiresAt: s4ExpiresAt.toISOString(),
    },
  });
  await aliceS4Client.apply({
    action: peerCoordinationActions.computeProposals,
    requestId: `s4-compute:${s4Id}`,
    input: { session: { type: coordinationSessionType, id: s4Id } },
  });
  const s4InvId = (await readSessionRaw(s4Id)).properties.lastComputeInvocationId!;
  assert.ok(s4InvId, 'Session 4 must record ML invocation before expiry');
  await new Promise((resolve) => setTimeout(resolve, Math.max(250, s4ExpiresAt.getTime() - Date.now() + 250)));
  await aliceS4Client.apply({
    action: peerCoordinationActions.expireSession,
    requestId: `s4-expire-1:${s4Id}`,
    input: { session: { type: coordinationSessionType, id: s4Id } },
  });
  const s4ExpiredRev = (await readSessionRaw(s4Id)).revision;
  await aliceS4Client.apply({
    action: peerCoordinationActions.expireSession,
    requestId: `s4-expire-2:${s4Id}`,
    input: { session: { type: coordinationSessionType, id: s4Id } },
  });
  assert.equal((await readSessionRaw(s4Id)).revision, s4ExpiredRev, 'Expire retry must not bump revision');

  const s4Outcomes = await opMlClient.getComputeInvocation<
    ComputeInvocationRecord & { outcomes?: PredictionOutcomeRecord[] }
  >(s4InvId, { includeOutcomes: true });
  assert.equal(s4Outcomes.outcomes?.length, 1);
  assert.equal(s4Outcomes.outcomes![0]!.outcomeLabel, 'session_expired');

  // P1-3: Calling CancelCoordinationSession AFTER ExpireCoordinationSession MUST NOT overwrite terminal expired status or emit a duplicate contradictory session_canceled outcome!
  await assert.rejects(
    () =>
      aliceS4Client.apply({
        action: peerCoordinationActions.cancelSession,
        requestId: `s4-cancel-after-expire:${s4Id}`,
        input: { session: { type: coordinationSessionType, id: s4Id } },
      }),
    (err: unknown) => err instanceof OntologyHttpError && err.status === 409,
    'P1-3: Canceling an already-expired terminal session MUST fail closed with 409 Conflict',
  );
  assert.equal((await readSessionRaw(s4Id)).properties.status, 'expired');
  const s4OutcomesAfterCancelAttempt = await opMlClient.getComputeInvocation<
    ComputeInvocationRecord & { outcomes?: PredictionOutcomeRecord[] }
  >(s4InvId, { includeOutcomes: true });
  assert.equal(
    s4OutcomesAfterCancelAttempt.outcomes?.length,
    1,
    'P1-3: Cancel after expire must NEVER write a second contradictory session_canceled outcome row',
  );
  assert.equal(s4OutcomesAfterCancelAttempt.outcomes![0]!.outcomeLabel, 'session_expired');

  // Nit-4: Background Automate expiry WITH ML active emits `session_expired` accurately under NOBYPASSRLS!
  let mlAutoFns: Functions;
  mlAutoFns = new Functions(
    peerA2AFunctions(vmDb, {
      allowLoopbackHttp: true,
      getFunctions: () => mlAutoFns,
    }),
    peerCoordinationDefinition.functionTypes,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { db: vmDb, computeRegistry: peerComputeRegistry },
  );
  const mlAutoActions = new Actions(vmDb, mlAutoFns);
  const mlAutoMeta = new Metadata(vmDb);
  const mlAutoAutomation = new Automation(vmDb, mlAutoMeta, mlAutoActions);
  const sAutoId = randomUUID();
  const sAutoOrgId = coordOrgId(sAutoId);
  let sAutoExpiresAt = new Date(Date.now() + 8_000);
  await vmDb.withOwner(alice, async () => {
    const accessA = await Access.load(vmDb!, { owner: alice, scopes: ['ontology:read', 'ontology:write'] });
    await new Organizations(vmDb!).create(accessA, {
      id: sAutoOrgId,
      displayName: 'Automate ML Expiry Session',
      members: [
        { memberOwner: bob, role: 'editor' },
        { memberOwner: PEER_SOLVER_ACTOR, role: 'editor' },
        { memberOwner: PEER_GUEST_ACTOR, role: 'editor' },
      ],
    });
    await accessA.refresh();
    await ensureCoordinationSessionExpiryRules(vmDb!, mlAutoMeta, mlAutoActions, accessA, sAutoOrgId, {
      dwellSeconds: 42,
    });
    sAutoExpiresAt = new Date(Date.now() + 40_000);
    await mlAutoActions.apply(
      accessA.forOrganization(sAutoOrgId),
      published,
      peerCoordinationActions.proposeDinner,
      {
        sessionId: sAutoId,
        title: 'Automate ML Expiry Dinner',
        city: 'Shanghai',
        durationMinutes: 120,
        currency: 'CNY',
        candidateWindows: [
          { start: '2027-08-15T18:30:00+08:00', end: '2027-08-15T21:30:00+08:00', timeZone: 'Asia/Shanghai' },
        ],
        peerHandles: ['ml_bob'],
        guestLabels: [],
        venueCandidates: venues,
        expiresInHours: 1,
        expiresAt: sAutoExpiresAt.toISOString(),
      },
      `sauto-propose:${sAutoId}`,
    );
    await mlAutoActions.apply(
      accessA.forOrganization(sAutoOrgId),
      published,
      peerCoordinationActions.computeProposals,
      { session: { type: coordinationSessionType, id: sAutoId } },
      `sauto-compute:${sAutoId}`,
    );
  });
  const sAutoInvId = (await readSessionRaw(sAutoId)).properties.lastComputeInvocationId!;
  assert.ok(sAutoInvId, 'Automate ML expiry session must have active ML computeInvocationId');
  const enabledRuleCountRes = await adminDb.query<{ cnt: string }>(
    `SELECT count(*)::text AS cnt FROM ${adminDb.schema}.object_rules WHERE enabled = true AND body ? 'process'`,
  );
  const maxScanAttempts = Math.max(16, Number(enabledRuleCountRes.rows[0]?.cnt ?? 0) + 4);
  let sAutoRunRows: Array<{ available_at: Date }> = [];
  for (let i = 0; i < maxScanAttempts; i++) {
    await mlAutoAutomation.scanProcessRules(true);
    const res = await adminDb.query<{ available_at: Date }>(
      `SELECT available_at FROM ${adminDb.schema}.workflow_runs
        WHERE owner = $1 AND process_trigger->'process'->>'to' = 'proposed'
        ORDER BY created_at DESC LIMIT 1`,
      [`org:${sAutoOrgId}`],
    );
    if (res.rows.length > 0) {
      sAutoRunRows = res.rows;
      break;
    }
  }
  assert.equal(sAutoRunRows.length, 1, 'Automate must arm a proposed expiry run for ML-ranked session');
  const sAutoWaitMs = Math.max(
    400,
    sAutoRunRows[0]!.available_at.getTime() - Date.now() + 400,
    sAutoExpiresAt.getTime() - Date.now() + 400,
  );
  await new Promise((resolve) => setTimeout(resolve, sAutoWaitMs));
  let sAutoExpired = false;
  for (let i = 0; i < 12; i++) {
    await mlAutoAutomation.runOne();
    if ((await readSessionRaw(sAutoId)).properties.status === 'expired') {
      sAutoExpired = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  assert.equal(sAutoExpired, true, 'Automate background expiry WITH ML active must expire the session');
  const sAutoOutcomes = await opMlClient.getComputeInvocation<
    ComputeInvocationRecord & { outcomes?: PredictionOutcomeRecord[] }
  >(sAutoInvId, { includeOutcomes: true });
  assert.equal(sAutoOutcomes.outcomes?.length, 1);
  assert.equal(
    sAutoOutcomes.outcomes![0]!.outcomeLabel,
    'session_expired',
    'Automate background expiry WITH ML active must accurately record session_expired outcome',
  );

  // P2-1: Standalone `new PeerA2AService(vmDb)` WITHOUT computeRegistry/getFunctions must gracefully fall back to offline ranking even while eigos-peer-dinner-ranker is active in DB!
  const standalonePeerService = new PeerA2AService(vmDb, { allowLoopbackHttp: true });
  const standaloneProposed = await vmDb.withOwner(alice, () =>
    standalonePeerService.proposeDinnerCoordination(alice, {
      title: 'Standalone Fallback Dinner',
      city: 'Shanghai',
      durationMinutes: 120,
      currency: 'CNY',
      candidateWindows: [
        { start: '2027-08-15T18:30:00+08:00', end: '2027-08-15T21:30:00+08:00', timeZone: 'Asia/Shanghai' },
      ],
      peerHandles: ['ml_bob'],
      guestLabels: [],
      venueCandidates: venues,
      expiresInHours: 24,
    }),
  );
  const standaloneComputed = await vmDb.withOwner(alice, () =>
    standalonePeerService.computeProposals(alice, { sessionId: standaloneProposed.session.id }),
  );
  assert.equal(standaloneComputed.status, 'proposed');
  assert.equal(standaloneComputed.proposals.length, 3);
  const standaloneRaw = await readSessionRaw(standaloneProposed.session.id);
  assert.equal(
    standaloneRaw.properties.lastComputeInvocationId,
    null,
    'P2-1: Standalone PeerA2AService without computeRegistry must cleanly fall back to deterministic offline ranking',
  );

  // 11. Multi-model Coexistence + Cross-Function Anti-Spoofing (invoke MultiLegTrip ranker on SAME compute-ml process!)
  const opBaseClient = new OntologyClient({
    baseUrl: gatewayUrl,
    token: opToken,
    ontology: 'Eigos',
    fetch: closeConnectionFetch,
  });
  const tripId = `trip-coexist-${randomUUID().slice(0, 8)}`;
  await opBaseClient.apply({
    action: multiLegTripActions.create,
    requestId: `create-coexist-trip:${tripId}`,
    input: buildMultiLegTripInput(tripId),
  });
  const multilegRanked = rankMultiLegTripReplansResultSchema.parse(
    await opBaseClient.evaluate(multiLegTripFunctionNames.rankReplans, {
      trip: { type: multiLegTripType, id: tripId },
      legId: 'flight-1',
      newStartAt: '2027-08-14T16:45:00+09:00',
      newEndAt: '2027-08-14T18:00:00+09:00',
      reason: 'Weather delay coexistence check',
    }),
  );
  assert.equal(multilegRanked.computeProvenance.modelArtifactDigest, multilegV1.artifactDigest);

  // Supplying MultiLegTrip's computeInvocationId into Peer A2A ConfirmCoordinationProposal MUST fail closed (409)!
  const sCross = await createAndPopulateSession('Session Cross-Function Spoof Check');
  const sCrossView = await vmDb.withOwner(alice, () => peerService.getCoordinationSession(alice, sCross.sessionId));
  const aliceCrossClient = new OntologyClient({
    baseUrl: gatewayUrl,
    token: aliceToken,
    ontology: 'Eigos',
    organization: coordOrgId(sCross.sessionId),
    fetch: closeConnectionFetch,
  });
  await assert.rejects(
    () =>
      aliceCrossClient.apply({
        action: peerCoordinationActions.confirmProposal,
        requestId: `cross-fn-spoof:${randomUUID()}`,
        input: {
          session: { type: coordinationSessionType, id: sCross.sessionId },
          termsDigest: sCrossView.proposals[0]!.termsDigest,
          computeInvocationId: multilegRanked.computeProvenance.invocationId,
        },
      }),
    (err: unknown) => err instanceof OntologyHttpError && err.status === 409,
    'Cross-function computeInvocationId spoof MUST fail closed with 409',
  );

  // 12. Real CLI `scripts/ml/train-peer-dinner-ranker.ts --from-outcomes pg` reading real PG17 outcomes!
  const cliV11Path = join(artifactDir, 'peer-dinner-ranker-cli-v1.1.0.json');
  const cliOut = execFileSync(
    process.execPath,
    [
      '--import',
      'tsx',
      'scripts/ml/train-peer-dinner-ranker.ts',
      '--out',
      cliV11Path,
      '--version',
      '1.1.0',
      '--seed',
      '42',
      '--scenarios',
      '60',
      '--from-outcomes',
      'pg',
      '--database-url',
      vmUrl,
      '--schema',
      schema,
      '--baseline-artifact',
      peerV1Path,
      '--trained-at',
      '2026-12-13T01:00:00.000Z',
    ],
    { cwd: process.cwd(), encoding: 'utf8' },
  );
  const cliSummary = JSON.parse(cliOut.trim()) as {
    modelVersion: string;
    artifactDigest: string;
    outcomeSamplesIncluded: number;
    outcomeScenariosAdded: number;
    weightDeltaL2: number;
    metrics: { ndcgAt3: number; top1Accuracy: number; scenarioCount: number };
  };
  assert.equal(cliSummary.modelVersion, '1.1.0');
  assert.notEqual(cliSummary.artifactDigest, peerV1.artifactDigest);
  assert.equal(
    cliSummary.outcomeScenariosAdded,
    6,
    `Expected all 6 real outcome scenarios (rank1, invalidated, lower_rank, canceled, manual expired, automate expired), got ${cliSummary.outcomeScenariosAdded}`,
  );
  assert.ok(cliSummary.outcomeSamplesIncluded > 0);
  assert.ok(cliSummary.weightDeltaL2 > 0, `Expected measurable weightDeltaL2 > 0, got ${cliSummary.weightDeltaL2}`);
  assert.ok(
    cliSummary.metrics.ndcgAt3 > 0.5 && cliSummary.metrics.top1Accuracy > 0.3,
    `Expected strong 5-fold grouped CV metrics above random baseline (1/6=0.167), got ndcgAt3=${cliSummary.metrics.ndcgAt3}, top1Accuracy=${cliSummary.metrics.top1Accuracy}`,
  );

  // 13. Full Closed-Loop Retrain (`v1.1.0`) + Verified Hot-Reload + Live v1.1.0 Stamp + Atomic Rollback (`v1.0.0`)!
  const retrainRes = await runRetrainPeerDinnerMlLoop({
    gatewayUrl,
    token: opToken,
    artifactDir,
    modelVersion: '1.1.0',
    seed: 42,
    l2Lambda: 0.1,
    scenarioCount: 60,
    cvFolds: 5,
    baselineArtifactPath: peerV1Path,
    trainedAt: '2026-12-13T01:00:00.000Z',
    fetch: closeConnectionFetch,
  });
  assert.equal(
    retrainRes.artifact.artifactDigest,
    cliSummary.artifactDigest,
    'CLI and API retrain must produce identical deterministic v1.1.0 digest',
  );
  assert.ok((retrainRes.weightDeltaL2 ?? 0) > 0);
  assert.equal(retrainRes.binding.binding.artifactDigest, retrainRes.artifact.artifactDigest);
  assert.equal(retrainRes.binding.binding.reloadReceipt?.verifiedDigest, retrainRes.artifact.artifactDigest);

  // Verify MultiLeg model slot was 100% untouched by Peer Dinner reload!
  const healthAfterPromote = await fetchJsonHealth(`${computeProc.baseUrl}${HEALTH_ROUTE}`);
  const modelsAfterPromote = healthAfterPromote.body.models as Record<string, Record<string, unknown>>;
  assert.equal(modelsAfterPromote[MODEL_KEY_MULTILEG]?.activeArtifactDigest, multilegV1.artifactDigest);
  assert.equal(modelsAfterPromote[MODEL_KEY_PEER_DINNER]?.activeArtifactDigest, retrainRes.artifact.artifactDigest);

  // Next Peer A2A session automatically stamps v1.1.0 digest!
  const s5 = await createAndPopulateSession('Session 5 Post-Retrain v1.1.0');
  const s5Raw = await readSessionRaw(s5.sessionId);
  assert.equal(s5Raw.properties.lastModelArtifactDigest, retrainRes.artifact.artifactDigest);
  assert.equal(s5Raw.properties.lastModelVersion, '1.1.0');

  // Atomic rollback back to v1.0.0 via `runRollbackPeerDinnerMlLoop`!
  const rollbackRes = await runRollbackPeerDinnerMlLoop({
    gatewayUrl,
    token: opToken,
    reason: 'E2E verified rollback to v1.0.0',
    fetch: closeConnectionFetch,
  });
  assert.equal(rollbackRes.binding.artifactDigest, peerV1.artifactDigest);
  assert.equal(rollbackRes.binding.reloadReceipt?.verifiedDigest, peerV1.artifactDigest);

  // Next Peer A2A session automatically stamps v1.0.0 digest again, while MultiLeg still serves v1.0.0 cleanly!
  const s6 = await createAndPopulateSession('Session 6 Post-Rollback v1.0.0');
  const s6Raw = await readSessionRaw(s6.sessionId);
  assert.equal(s6Raw.properties.lastModelArtifactDigest, peerV1.artifactDigest);
  assert.equal(s6Raw.properties.lastModelVersion, '1.0.0');

  const multilegRankedAfterRollback = rankMultiLegTripReplansResultSchema.parse(
    await opBaseClient.evaluate(multiLegTripFunctionNames.rankReplans, {
      trip: { type: multiLegTripType, id: tripId },
      legId: 'flight-1',
      newStartAt: '2027-08-14T16:50:00+09:00',
      newEndAt: '2027-08-14T18:05:00+09:00',
      reason: 'Post-rollback coexistence check',
    }),
  );
  assert.equal(multilegRankedAfterRollback.computeProvenance.modelArtifactDigest, multilegV1.artifactDigest);
});

test('PR #374 Round-2 New P2-1 regression: concurrent ComputeCoordinationProposals and RespondCoordination transitions never disarm Automate background expiry', async (t) => {
  const schema = 'eigos_p21_race_' + randomUUID().replaceAll('-', '').slice(0, 12);
  const vmRole = 'eigos_p21_' + randomUUID().replaceAll('-', '').slice(0, 10);
  const vmPassword = 'synthetic-vm-password-p21';
  const adminDb = new Database(baseDbUrl, schema);
  let restricted: Database | undefined;

  t.after(async () => {
    if (restricted) await restricted.close().catch(() => {});
    await adminDb.query(`REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA "${schema}" FROM "${vmRole}"`).catch(() => {});
    await adminDb.query(`REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA "${schema}" FROM "${vmRole}"`).catch(() => {});
    await adminDb.query(`REVOKE USAGE ON SCHEMA "${schema}" FROM "${vmRole}"`).catch(() => {});
    await adminDb.query(`DROP ROLE IF EXISTS "${vmRole}"`).catch(() => {});
    await adminDb.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
    await adminDb.close().catch(() => {});
  });

  await adminDb.query(`CREATE SCHEMA "${schema}"`);
  await adminDb.initialize();
  await initializeAutomation(adminDb);
  await ensureAccountProviderCredentialsTable(adminDb);
  await ensurePeerA2ATables(adminDb);

  const installation = await eigosInstallation();
  const adminMeta = new Metadata(adminDb, installation.model.document.id);
  const adminBindings = installation.assemble(adminDb);
  await setGrants(adminDb, 'deployment', [{ resource: 'Eigos', permission: 'manage_definition' }]);
  const deployAccess = await Access.load(adminDb, { owner: 'deployment', scopes: [] });
  const published = await adminMeta.publish(businessDefinition, adminBindings, deployAccess);
  await installOwnerIsolation(adminDb);

  const alice = 'p21-race-alice';
  const bob = 'p21-race-bob';
  const peerGrants = [
    ...businessGrants(published),
    { resource: 'Eigos', permission: 'view_definition' as const },
  ];
  await setGrants(adminDb, alice, peerGrants);
  await setGrants(adminDb, bob, peerGrants);

  await adminDb.query(
    `CREATE ROLE "${vmRole}" LOGIN PASSWORD '${vmPassword}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`,
  );
  await adminDb.transaction((client) => grantVmRuntime(adminDb, vmRole, client));

  const vmUrlObj = new URL(baseDbUrl);
  vmUrlObj.username = vmRole;
  vmUrlObj.password = vmPassword;
  restricted = new Database(vmUrlObj.href, schema, adminDb.runtimeId, vmUrlObj.href, true);
  await assertOwnerIsolation(restricted);

  const metadata = new Metadata(restricted);
  let discoveryCallCount = 0;
  // Staggered async venue discovery forces Compute #1 to commit `collecting -> proposed` while Compute #2
  // is still in-flight BEFORE calling `syncCoordinationSessionExpiryRuleForTransition('proposed')`!
  const staggeredFunctions = new Functions(
    peerA2AFunctions(restricted, {
      venueDiscovery: {
        async discoverVenues() {
          discoveryCallCount += 1;
          const myCall = discoveryCallCount;
          await new Promise((resolve) => setTimeout(resolve, myCall === 1 ? 80 : 350));
          return makeVenueCandidates();
        },
      },
    }),
    peerCoordinationDefinition.functionTypes,
  );
  const actions = new Actions(restricted, staggeredFunctions);
  const automation = new Automation(restricted, metadata, actions);

  const sessionId = randomUUID();
  const orgId = coordOrgId(sessionId);

  // Set up accepted bilateral connection between Alice & Bob
  const pairId = pairOrgId(alice, bob);
  await restricted.withOwner(alice, async () => {
    const accessA = await Access.load(restricted!, { owner: alice, scopes: ['ontology:read', 'ontology:write'] });
    await actions.apply(
      accessA,
      published,
      peerCoordinationActions.upsertProfile,
      { handle: 'p21_alice', displayName: 'Alice Race' },
      `p21-prof-a:${sessionId}`,
    );
  });
  await restricted.withOwner(bob, async () => {
    const accessB = await Access.load(restricted!, { owner: bob, scopes: ['ontology:read', 'ontology:write'] });
    await actions.apply(
      accessB,
      published,
      peerCoordinationActions.upsertProfile,
      { handle: 'p21_bob', displayName: 'Bob Race' },
      `p21-prof-b:${sessionId}`,
    );
  });
  await restricted.withOwner(alice, async () => {
    const accessA = await Access.load(restricted!, { owner: alice, scopes: ['ontology:read', 'ontology:write'] });
    await new Organizations(restricted!).create(accessA, {
      id: pairId,
      displayName: 'P2-1 Race Pair',
      members: [{ memberOwner: bob, role: 'admin' }],
    });
    await accessA.refresh();
    const connRef = await actions.apply(
      accessA.forOrganization(pairId),
      published,
      peerCoordinationActions.requestConnection,
      { handle: 'p21_bob' },
      `p21-conn-req:${sessionId}`,
    );
    await restricted!.withOwner(bob, async () => {
      const accessB = await Access.load(restricted!, { owner: bob, scopes: ['ontology:read', 'ontology:write'] });
      await actions.apply(
        accessB.forOrganization(pairId),
        published,
        peerCoordinationActions.respondConnection,
        { connection: connRef, action: 'accept' },
        `p21-conn-acc:${sessionId}`,
      );
    });
  });

  // Create coordination org and install Automate expiry rules BEFORE starting the wall-clock TTL budget
  let proposedAtMs = Date.now();
  await restricted.withOwner(alice, async () => {
    const accessA = await Access.load(restricted!, { owner: alice, scopes: ['ontology:read', 'ontology:write'] });
    await new Organizations(restricted!).create(accessA, {
      id: orgId,
      displayName: 'P2-1 Concurrency Race Dinner',
      members: [
        { memberOwner: bob, role: 'editor' },
        { memberOwner: PEER_SOLVER_ACTOR, role: 'editor' },
        { memberOwner: PEER_GUEST_ACTOR, role: 'editor' },
      ],
    });
    await accessA.refresh();
    await ensureCoordinationSessionExpiryRules(restricted!, metadata, actions, accessA, orgId, {
      dwellSeconds: 50,
    });
    proposedAtMs = Date.now();
    const expiresAt = new Date(proposedAtMs + 48_000);
    const guestId = randomUUID();
    await actions.apply(
      accessA.forOrganization(orgId),
      published,
      peerCoordinationActions.proposeDinner,
      {
        sessionId,
        title: 'P2-1 Concurrency Race Dinner',
        city: 'Shanghai',
        durationMinutes: 120,
        currency: 'CNY',
        candidateWindows: [
          { start: '2027-08-20T18:30:00+08:00', end: '2027-08-20T21:30:00+08:00', timeZone: 'Asia/Shanghai' },
        ],
        peerHandles: ['p21_bob'],
        guestLabels: ['Race Guest'],
        guestParticipantIds: [guestId],
        expiresInHours: 1,
        expiresAt: expiresAt.toISOString(),
      },
      `p21-propose:${sessionId}`,
    );
    await restricted!.query(
      `INSERT INTO ${restricted!.schema}.peer_auth_tokens (id, token_type, token_hash, session_id, org_id, participant_id, owner_account_id, expires_at)
       VALUES ($1, 'guest', $2, $3, $4, $5, $6, $7)`,
      [randomUUID(), hashPeerSecretToken('p21-race-guest-token-1234567890'), sessionId, orgId, guestId, alice, new Date(Date.now() + 3600_000)],
    );
  });

  // Ensure desiredDwell shrinks relative to initial rule dwell without burning extra TTL on slow runners!
  const waitBeforePartA = Math.max(0, 1_200 - (Date.now() - proposedAtMs));
  if (waitBeforePartA > 0) await new Promise((resolve) => setTimeout(resolve, waitBeforePartA));

  // PART A: Race 2 concurrent ComputeCoordinationProposals (`collecting -> proposed`)!
  const [comp1, comp2] = await Promise.allSettled([
    restricted.withOwner(alice, async () => {
      const accessA = await Access.load(restricted!, { owner: alice, scopes: ['ontology:read', 'ontology:write'] });
      return actions.apply(
        accessA.forOrganization(orgId),
        published,
        peerCoordinationActions.computeProposals,
        { session: { type: coordinationSessionType, id: sessionId } },
        `p21-race-compute-1:${sessionId}`,
      );
    }),
    restricted.withOwner(bob, async () => {
      const accessB = await Access.load(restricted!, { owner: bob, scopes: ['ontology:read', 'ontology:write'] });
      return actions.apply(
        accessB.forOrganization(orgId),
        published,
        peerCoordinationActions.computeProposals,
        { session: { type: coordinationSessionType, id: sessionId } },
        `p21-race-compute-2:${sessionId}`,
      );
    }),
  ]);
  const compFulfilled = [comp1, comp2].filter((r) => r.status === 'fulfilled').length;
  const compRejected = [comp1, comp2].filter((r) => r.status === 'rejected').length;
  const compDiagnostics = [comp1, comp2]
    .map((r, idx) => `comp${idx + 1}=${r.status}${r.status === 'rejected' ? `(${String(r.reason)})` : ''}`)
    .join(', ');
  assert.equal(compFulfilled, 1, `Exactly one concurrent ComputeCoordinationProposals must succeed (${compDiagnostics})`);
  assert.equal(compRejected, 1, `The stale concurrent ComputeCoordinationProposals must reject with Conflict (${compDiagnostics})`);

  const proposedRuleNow = await restricted.query<{ revision: number }>(
    `SELECT revision FROM ${restricted.schema}.object_rules WHERE owner = $1 AND name = $2`,
    [`org:${orgId}`, COORDINATION_SESSION_EXPIRY_RULE_NAMES.proposed],
  );
  let proposedRuns: Array<{ id: string; state: string; rule_rev: string }> = [];
  for (let i = 0; i < 16; i++) {
    await automation.scanProcessRules(true);
    const res = await restricted.query<{ id: string; state: string; rule_rev: string }>(
      `SELECT id, state, process_trigger->>'revision' AS rule_rev
         FROM ${restricted.schema}.workflow_runs
        WHERE owner = $1
          AND process_trigger->'process'->>'to' = 'proposed'
          AND process_trigger->>'revision' = $2
        ORDER BY created_at DESC LIMIT 1`,
      [`org:${orgId}`, String(proposedRuleNow.rows[0]!.revision)],
    );
    if (res.rows.length > 0) {
      proposedRuns = res.rows;
      break;
    }
  }
  assert.equal(
    proposedRuns.length,
    1,
    'Proposed expiry workflow run at CURRENT rule revision MUST remain armed after concurrent compute race',
  );

  // Ensure desiredDwell shrinks further before PART B without burning extra TTL on slow runners!
  const waitBeforePartB = Math.max(0, 2_500 - (Date.now() - proposedAtMs));
  if (waitBeforePartB > 0) await new Promise((resolve) => setTimeout(resolve, waitBeforePartB));

  const [resp1, resp2] = await Promise.allSettled([
    restricted.withOwner(alice, async () => {
      const accessA = await Access.load(restricted!, { owner: alice, scopes: ['ontology:read', 'ontology:write'] });
      return actions.apply(
        accessA.forOrganization(orgId),
        published,
        peerCoordinationActions.respondCoordination,
        {
          session: { type: coordinationSessionType, id: sessionId },
          status: 'responded',
          freeWindows: [
            { start: '2027-08-20T18:30:00+08:00', end: '2027-08-20T21:30:00+08:00', timeZone: 'Asia/Shanghai' },
          ],
        },
        `p21-race-resp-a:${sessionId}`,
      );
    }),
    restricted.withOwner(bob, async () => {
      const accessB = await Access.load(restricted!, { owner: bob, scopes: ['ontology:read', 'ontology:write'] });
      return actions.apply(
        accessB.forOrganization(orgId),
        published,
        peerCoordinationActions.respondCoordination,
        {
          session: { type: coordinationSessionType, id: sessionId },
          status: 'responded',
          freeWindows: [
            { start: '2027-08-20T18:30:00+08:00', end: '2027-08-20T21:30:00+08:00', timeZone: 'Asia/Shanghai' },
          ],
        },
        `p21-race-resp-b:${sessionId}`,
      );
    }),
  ]);
  assert.equal(
    resp1.status,
    'fulfilled',
    `Alice concurrent RespondCoordination must succeed${resp1.status === 'rejected' ? `: ${String(resp1.reason)}` : ''}`,
  );
  assert.equal(
    resp2.status,
    'fulfilled',
    `Bob concurrent RespondCoordination must succeed${resp2.status === 'rejected' ? `: ${String(resp2.reason)}` : ''}`,
  );

  const collectingRuleNow = await restricted.query<{ revision: number }>(
    `SELECT revision FROM ${restricted.schema}.object_rules WHERE owner = $1 AND name = $2`,
    [`org:${orgId}`, COORDINATION_SESSION_EXPIRY_RULE_NAMES.collecting],
  );
  let collectingRuns: Array<{ id: string; available_at: Date; rule_rev: string }> = [];
  for (let i = 0; i < 16; i++) {
    await automation.scanProcessRules(true);
    const res = await restricted.query<{ id: string; available_at: Date; rule_rev: string }>(
      `SELECT id, available_at, process_trigger->>'revision' AS rule_rev
         FROM ${restricted.schema}.workflow_runs
        WHERE owner = $1
          AND process_trigger->'process'->>'to' = 'collecting'
          AND process_trigger->>'revision' = $2
        ORDER BY created_at DESC LIMIT 1`,
      [`org:${orgId}`, String(collectingRuleNow.rows[0]!.revision)],
    );
    if (res.rows.length > 0) {
      collectingRuns = res.rows;
      break;
    }
  }
  assert.equal(
    collectingRuns.length,
    1,
    'Collecting expiry workflow run at CURRENT rule revision MUST remain armed after concurrent respond race',
  );

  // Wait past expiresAt and prove Automate actually auto-expires the session cleanly under restricted NOBYPASSRLS!
  const waitMs = Math.max(300, collectingRuns[0]!.available_at.getTime() - Date.now() + 400);
  await new Promise((resolve) => setTimeout(resolve, waitMs));
  let expired = false;
  for (let i = 0; i < 12; i++) {
    await automation.runOne();
    const status = await restricted.withOwner(alice, async () => {
      const accessA = await Access.load(restricted!, { owner: alice, scopes: ['ontology:read', 'ontology:write'] });
      const obj = await new Objects(restricted!, published, accessA.forOrganization(orgId)).read({
        type: coordinationSessionType,
        id: sessionId,
      });
      return obj.properties.status;
    });
    if (status === 'expired') {
      expired = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  assert.equal(
    expired,
    true,
    'Automate background auto-expiry MUST still fire and expire the session after concurrent transitions',
  );
});

test('PR #375 P2 regressions: CV folds group by sessionId while ranking metrics stay invocation-level, and result schema supports full 25-participant sessions', () => {
  // -------------------------------------------------------------------------
  // Thread 1 (PRRT_kwDOVIlxxc7Dfxz0): session-level CV folds + invocation-level ranking metrics
  // -------------------------------------------------------------------------
  const makeFeatureVec = (idx: number) => ({
    overlap_participant_ratio: Math.max(0.2, 1 - idx * 0.08),
    mean_commute_km: 2.5 + idx * 0.7,
    max_commute_km: 4.0 + idx * 1.1,
    commute_fairness_std: 0.6 + idx * 0.25,
    dietary_match_ratio: Math.max(0.1, 1 - idx * 0.07),
    allergy_conflict_count: 0,
    budget_fit_score: Math.max(0.2, 0.95 - idx * 0.06),
    venue_rating_norm: Math.max(0.5, 0.96 - idx * 0.04),
    venue_review_volume_log: Math.max(1.0, 3.2 - idx * 0.15),
    time_slot_prime_score: idx % 2 === 0 ? 1.0 : 0.7,
  });

  const makeOutcomeCandidates = (tag: string, count: number) =>
    Array.from({ length: count }, (_, idx) => ({
      candidateIndex: idx,
      termsDigest: digest(['pr375-cv-cand', tag, idx]),
      features: makeFeatureVec(idx),
      rank: idx + 1,
    }));

  const sharedSessionId = 'sess-reranked-001';
  const boot = generateBootstrapPeerDinnerDataset(42, 20);
  const invalidatedCandidates = makeOutcomeCandidates('inv1', 4);
  const rerankedCandidates = makeOutcomeCandidates('inv2', 4);

  const mergedWithBoot = mergePeerDinnerOutcomesIntoTrainingSamples(boot.samples, [
    {
      outcomeId: 'out-inv1',
      idempotencyKey: 'idem-inv1',
      invocationId: 'inv-invalidated-001',
      sessionId: sharedSessionId,
      outcomeType: 'proposal_invalidated_by_response',
      candidates: invalidatedCandidates,
    },
    {
      outcomeId: 'out-inv2',
      idempotencyKey: 'idem-inv2',
      invocationId: 'inv-consensus-002',
      sessionId: sharedSessionId,
      outcomeType: 'consensus_lower_rank',
      chosenTermsDigest: rerankedCandidates[1]!.termsDigest,
      chosenCandidateIndex: 1,
      candidates: rerankedCandidates,
    },
  ]);

  const inv1Samples = mergedWithBoot.samples.filter((s) => s.scenarioId === 'outcome-inv-inv-invalidated-001');
  const inv2Samples = mergedWithBoot.samples.filter((s) => s.scenarioId === 'outcome-inv-inv-consensus-002');
  assert.equal(inv1Samples.length, 1);
  assert.equal(inv2Samples.length, 4);

  const expectedSessionGroup = `outcome-session-${sharedSessionId}`;
  for (const s of [...inv1Samples, ...inv2Samples]) {
    assert.equal(s.cvGroupId, expectedSessionGroup);
    assert.equal(resolvePeerDinnerCvGroupId(s), expectedSessionGroup);
  }
  assert.notEqual(
    inv1Samples[0]!.scenarioId,
    inv2Samples[0]!.scenarioId,
    'Distinct invocations of the same session must keep distinct invocation-level scenarioIds',
  );
  // Bootstrap samples without explicit cvGroupId fall back to scenarioId
  assert.equal(boot.samples[0]!.cvGroupId, undefined);
  assert.equal(resolvePeerDinnerCvGroupId(boot.samples[0]!), boot.samples[0]!.scenarioId);

  // Across many seeds, both invocations of sharedSessionId MUST land in the exact same CV fold,
  // whereas stripping cvGroupId (grouping only by invocation-level scenarioId) would split them!
  let splitCountWithoutSessionGrouping = 0;
  for (let seed = 1; seed <= 25; seed++) {
    const foldAssignment = assignPeerDinnerCvFolds(mergedWithBoot.samples, 5, seed);
    assert.equal(
      foldAssignment.groupFolds.size,
      boot.scenarioCount + 1,
      'Two invocations from one session must form a single session-level CV group',
    );
    const sharedFoldSet = new Set<number>();
    for (let i = 0; i < mergedWithBoot.samples.length; i++) {
      const sample = mergedWithBoot.samples[i]!;
      if (sample.cvGroupId === expectedSessionGroup) {
        sharedFoldSet.add(foldAssignment.sampleFolds[i]!);
      }
    }
    assert.equal(
      sharedFoldSet.size,
      1,
      `Seed ${seed}: both invocations of ${sharedSessionId} must be assigned to the exact same CV fold`,
    );

    const legacyScenarioOnlySamples = mergedWithBoot.samples.map(({ cvGroupId: _omit, ...rest }) => rest);
    const legacyFolds = assignPeerDinnerCvFolds(legacyScenarioOnlySamples, 5, seed);
    if (
      legacyFolds.groupFolds.get('outcome-inv-inv-invalidated-001') !==
      legacyFolds.groupFolds.get('outcome-inv-inv-consensus-002')
    ) {
      splitCountWithoutSessionGrouping += 1;
    }
  }
  assert.ok(
    splitCountWithoutSessionGrouping > 0,
    'Sanity check: scenarioId-only folding splits the two invocations across train/val folds on multiple seeds',
  );

  const trainedWithSharedSession = trainPeerDinnerRankerModel(mergedWithBoot.samples, {
    cvFolds: 5,
    seed: 42,
    trainedAt: '2026-12-14T00:00:00.000Z',
  });
  assert.equal(
    trainedWithSharedSession.metrics.scenarioCount,
    boot.scenarioCount + 2,
    'Ranking metrics must still track both invocations of the same session as separate scenarios',
  );

  // Direct black-box proof on trainPeerDinnerRankerModel:
  // (a) Two distinct invocations belonging to ONE session cannot satisfy >= 2 CV groups!
  const sessACands1 = makeOutcomeCandidates('sessA-inv1', 10);
  const sessACands2 = makeOutcomeCandidates('sessA-inv2', 10);
  const sessBCands1 = makeOutcomeCandidates('sessB-inv1', 10);
  const singleSessionTwoInvocations = mergePeerDinnerOutcomesIntoTrainingSamples([], [
    {
      outcomeId: 'out-a1',
      idempotencyKey: 'idem-a1',
      invocationId: 'inv-a1',
      sessionId: 'sess-alpha',
      outcomeType: 'consensus_rank_1',
      chosenTermsDigest: sessACands1[0]!.termsDigest,
      chosenCandidateIndex: 0,
      candidates: sessACands1,
    },
    {
      outcomeId: 'out-a2',
      idempotencyKey: 'idem-a2',
      invocationId: 'inv-a2',
      sessionId: 'sess-alpha',
      outcomeType: 'consensus_lower_rank',
      chosenTermsDigest: sessACands2[1]!.termsDigest,
      chosenCandidateIndex: 1,
      candidates: sessACands2,
    },
  ]);
  assert.equal(singleSessionTwoInvocations.samples.length, 20);
  assert.throws(
    () => trainPeerDinnerRankerModel(singleSessionTwoInvocations.samples, { cvFolds: 5, seed: 42 }),
    (err: unknown) => err instanceof InvalidInput && /at least 2 distinct CV groups/i.test(err.message),
    'Two invocations of a single session must NOT form 2 CV folds',
  );

  // (b) Two sessions with three total consensus invocations -> 2 CV folds (by sessionId), 3 scored ranking scenarios (by invocationId)!
  const twoSessionsThreeInvocations = mergePeerDinnerOutcomesIntoTrainingSamples([], [
    {
      outcomeId: 'out-a1',
      idempotencyKey: 'idem-a1',
      invocationId: 'inv-a1',
      sessionId: 'sess-alpha',
      outcomeType: 'consensus_rank_1',
      chosenTermsDigest: sessACands1[0]!.termsDigest,
      chosenCandidateIndex: 0,
      candidates: sessACands1,
    },
    {
      outcomeId: 'out-a2',
      idempotencyKey: 'idem-a2',
      invocationId: 'inv-a2',
      sessionId: 'sess-alpha',
      outcomeType: 'consensus_lower_rank',
      chosenTermsDigest: sessACands2[1]!.termsDigest,
      chosenCandidateIndex: 1,
      candidates: sessACands2,
    },
    {
      outcomeId: 'out-b1',
      idempotencyKey: 'idem-b1',
      invocationId: 'inv-b1',
      sessionId: 'sess-beta',
      outcomeType: 'consensus_rank_1',
      chosenTermsDigest: sessBCands1[0]!.termsDigest,
      chosenCandidateIndex: 0,
      candidates: sessBCands1,
    },
  ]);
  const twoSessionArtifact = trainPeerDinnerRankerModel(twoSessionsThreeInvocations.samples, {
    cvFolds: 5,
    seed: 42,
    trainedAt: '2026-12-14T00:00:00.000Z',
  });
  assert.equal(
    twoSessionArtifact.metrics.folds,
    2,
    'Effective CV folds must match the 2 distinct sessions (cvGroupId), not the 3 invocations',
  );
  assert.equal(twoSessionArtifact.hyperparameters.cvFolds, 2);
  assert.equal(
    twoSessionArtifact.metrics.scenarioCount,
    3,
    'All 3 distinct invocations across the 2 sessions must remain separate ranking scenarios for OOF metrics',
  );

  // -------------------------------------------------------------------------
  // Thread 2 (PRRT_kwDOVIlxxc7Dfxz5): full 25-participant session (24 missingParticipants) parses cleanly
  // -------------------------------------------------------------------------
  const sessionId = randomUUID();
  const topTermsDigest = digest(['pr375-25-person-proposal', sessionId]);
  const missing24 = [
    ...Array.from({ length: 12 }, (_, i) => `@peer_${String(i + 1).padStart(2, '0')}`),
    ...Array.from({ length: 12 }, (_, i) => `External Guest ${String(i + 1).padStart(2, '0')}`),
  ];
  assert.equal(missing24.length, 24);

  const commute25 = Array.from({ length: 25 }, (_, i) => ({
    participantLabel: i === 0 ? 'Host Alice' : missing24[i - 1]!,
    approxKm: 3.2,
    approxDriveMinutes: 14,
  }));

  const makeRankResultPayload = (
    missingParticipants: string[],
    commuteParticipants: typeof commute25,
  ) => ({
    session: { type: coordinationSessionType, id: sessionId },
    sessionId,
    revision: 1,
    topCandidateIndex: 0,
    topTermsDigest,
    proposals: [
      {
        proposalIndex: 0,
        termsDigest: topTermsDigest,
        start: '2027-08-15T18:30:00+08:00',
        end: '2027-08-15T20:30:00+08:00',
        timeZone: 'Asia/Shanghai',
        venue: {
          id: 'venue-25-person',
          name: 'Grand Banquet Hall',
          city: 'Shanghai',
          cuisines: ['Cantonese'],
          rating: 4.8,
          reviewCount: 1500,
        },
        estimatedPerPersonMinor: 25_000,
        currency: 'CNY',
        matchedCuisines: ['Cantonese'],
        respectedExclusions: [],
        attendanceCount: 1,
        totalParticipants: 25,
        missingParticipants,
        commuteSummary: {
          averageKm: 3.2,
          maxKm: 3.2,
          participantCount: commuteParticipants.length,
          participants: commuteParticipants,
        },
      },
    ],
    rankedCandidates: [
      {
        rank: 1,
        candidateIndex: 0,
        termsDigest: topTermsDigest,
        logit: 0.9,
        calibratedLogit: 0.85,
        predictedConsensusProbability: 0.7,
        fairnessRiskScore: 0.15,
        contributors: [
          {
            feature: 'overlap_participant_ratio' as const,
            rawValue: 0.04,
            contribution: -0.2,
            direction: 'negative' as const,
          },
        ],
        features: makeFeatureVec(0),
      },
    ],
    computeProvenance: {
      invocationId: randomUUID(),
      endpointId: randomUUID(),
      endpointRid: 'ri.mdn.compute-endpoint.peer-dinner',
      endpointName: DEFAULT_PEER_DINNER_ENDPOINT_NAME,
      modelArtifactDigest: digest(['pr375-model-artifact']),
      servedModelArtifactDigest: digest(['pr375-model-artifact']),
      modelName: DEFAULT_PEER_DINNER_MODEL_NAME,
      modelVersion: '1.0.0',
      modelBindingId: randomUUID(),
      featureSpecDigest: PEER_DINNER_FEATURE_SPEC_DIGEST,
      latencyMs: 4.2,
    },
  });

  const parsed24Missing = rankCoordinationDinnerProposalsResultSchema.parse(
    makeRankResultPayload(missing24, []),
  );
  assert.equal(parsed24Missing.proposals[0]!.attendanceCount, 1);
  assert.equal(parsed24Missing.proposals[0]!.totalParticipants, 25);
  assert.equal(parsed24Missing.proposals[0]!.missingParticipants.length, 24);

  const parsed25Commute = rankCoordinationDinnerProposalsResultSchema.parse(
    makeRankResultPayload(missing24, commute25),
  );
  assert.equal(parsed25Commute.proposals[0]!.commuteSummary.participants.length, 25);

  // Exceeding the 25-participant session maximum (26) must still be rejected cleanly
  assert.equal(
    rankCoordinationDinnerProposalsResultSchema.safeParse(
      makeRankResultPayload([...missing24, 'Extra 25', 'Extra 26'], []),
    ).success,
    false,
  );
  assert.equal(
    rankCoordinationDinnerProposalsResultSchema.safeParse(
      makeRankResultPayload(missing24, [
        ...commute25,
        { participantLabel: 'Extra 26', approxKm: 1.0, approxDriveMinutes: 10 },
      ]),
    ).success,
    false,
  );
});
