import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  PEER_DINNER_HEALTH_ROUTE,
  PEER_DINNER_PREDICT_ROUTE,
  PEER_DINNER_RELOAD_ROUTE,
} from '../../apps/compute-ml/server.js';
import {
  DEFAULT_PEER_DINNER_ENDPOINT_NAME,
  DEFAULT_PEER_DINNER_MODEL_NAME,
  computePeerDinnerWeightDeltaL2,
  convertFoundryOutcomesToPeerDinnerSamples,
  generateBootstrapPeerDinnerDataset,
  mergePeerDinnerOutcomesIntoTrainingSamples,
  trainPeerDinnerRankerModel,
  verifyPeerDinnerArtifactIntegrity,
  type PeerDinnerRankerArtifact,
} from '../../packages/capabilities/peer-a2a/dinner-ranker-model.js';
import {
  PEER_DINNER_ML_ORG_ID,
  PEER_SOLVER_ACTOR,
  peerCoordinationFunctionNames,
} from '../../packages/ontology/peer-a2a.js';
import type {
  ComputeEndpointRecord,
  ComputeInvocationRecord,
  EndpointModelBindingTransitionResult,
  ModelArtifactRecord,
  PredictionOutcomeRecord,
  TrainingRunRecord,
} from '../../packages/runtime/compute-registry.js';
import { OntologyClient, OntologyHttpError } from '../../packages/sdk/client.js';

export const DEFAULT_COMPUTE_BASE_URL = 'https://compute.eigos.mandonothing.com';
export const DEFAULT_SECRET_REF = 'eigos_ml_compute_token';
export const DEFAULT_ARTIFACT_DIR = '/var/lib/eigos/ml-artifacts';

export interface BootstrapPeerDinnerLoopOptions {
  gatewayUrl: string;
  token: string;
  ontology?: string;
  organization?: string;
  artifactDir: string;
  artifactOutPath?: string;
  artifactUri?: string;
  endpointBaseUrl?: string;
  endpointUrl?: string;
  reloadUrl?: string;
  healthUrl?: string;
  endpointName?: string;
  endpointVersion?: string;
  secretRef?: string | null;
  modelName?: string;
  modelVersion?: string;
  seed?: number;
  l2Lambda?: number;
  scenarioCount?: number;
  cvFolds?: number;
  trainedAt?: string;
  apolloDeliveryId?: string;
  skipBind?: boolean;
  reason?: string;
  fetch?: typeof fetch;
}

export interface BootstrapPeerDinnerLoopResult {
  organizationId: string;
  artifactPath: string;
  artifactUri: string;
  artifact: PeerDinnerRankerArtifact;
  endpoint: ComputeEndpointRecord;
  trainingRun: TrainingRunRecord;
  registeredArtifact: ModelArtifactRecord;
  binding: EndpointModelBindingTransitionResult | null;
}

export interface RetrainPeerDinnerLoopOptions {
  gatewayUrl: string;
  token: string;
  ontology?: string;
  organization?: string;
  artifactDir: string;
  artifactOutPath?: string;
  artifactUri?: string;
  endpointName?: string;
  endpointVersion?: string;
  modelName?: string;
  modelVersion?: string;
  seed?: number;
  l2Lambda?: number;
  scenarioCount?: number;
  cvFolds?: number;
  outcomeWeight?: number;
  minOutcomes?: number;
  sinceObservedAt?: string;
  untilObservedAt?: string;
  baselineArtifactPath?: string;
  trainedAt?: string;
  apolloDeliveryId?: string;
  reason?: string;
  fetch?: typeof fetch;
}

export interface RetrainPeerDinnerLoopResult {
  organizationId: string;
  artifactPath: string;
  artifactUri: string;
  artifact: PeerDinnerRankerArtifact;
  outcomesFetched: number;
  distinctInvocationsVerified: number;
  outcomesUsed: number;
  deduplicatedOutcomes: number;
  outcomeSamplesAdded: number;
  weightDeltaL2: number | null;
  trainingRun: TrainingRunRecord;
  registeredArtifact: ModelArtifactRecord;
  binding: EndpointModelBindingTransitionResult;
}

export interface RollbackPeerDinnerLoopOptions {
  gatewayUrl: string;
  token: string;
  ontology?: string;
  organization?: string;
  endpointName?: string;
  endpointVersion?: string;
  targetArtifactDigest?: string;
  modelName?: string;
  modelVersion?: string;
  apolloDeliveryId?: string;
  reason?: string;
  fetch?: typeof fetch;
}

function writeArtifactAtomically(
  outPath: string,
  artifact: PeerDinnerRankerArtifact,
): PeerDinnerRankerArtifact {
  const absPath = resolve(outPath);
  mkdirSync(dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, JSON.stringify(artifact, null, 2) + '\n', { encoding: 'utf8', mode: 0o644 });
  renameSync(tmpPath, absPath);
  return verifyPeerDinnerArtifactIntegrity(JSON.parse(readFileSync(absPath, 'utf8')), artifact.artifactDigest);
}

function createCloseConnectionFetch(baseFetch: typeof fetch = globalThis.fetch): typeof fetch {
  return (input, init) => {
    const headers = new Headers(init?.headers);
    if (!headers.has('connection')) {
      headers.set('connection', 'close');
    }
    return baseFetch(input, { ...init, headers });
  };
}

function resolvePeerDinnerEndpointUrls(
  options: Pick<BootstrapPeerDinnerLoopOptions, 'endpointBaseUrl' | 'endpointUrl' | 'reloadUrl' | 'healthUrl'>,
): {
  endpointUrl: string;
  reloadUrl: string;
  healthUrl: string;
} {
  const base = (options.endpointBaseUrl ?? DEFAULT_COMPUTE_BASE_URL).replace(/\/+$/, '');
  return {
    endpointUrl: options.endpointUrl ?? `${base}${PEER_DINNER_PREDICT_ROUTE}`,
    reloadUrl: options.reloadUrl ?? `${base}${PEER_DINNER_RELOAD_ROUTE}`,
    healthUrl: options.healthUrl ?? `${base}${PEER_DINNER_HEALTH_ROUTE}`,
  };
}

async function ensurePeerDinnerMlOrganization(
  baseClient: OntologyClient,
  organizationId: string,
): Promise<void> {
  try {
    await baseClient.createOrganization({
      id: organizationId,
      displayName: 'EIGOS Peer A2A Dinner ML Registry',
      description:
        'Operator-scoped Foundry Organization holding the shared cross-user eigos-peer-dinner-ranker ML lifecycle (strictly anonymized features, zero PSP).',
      members: [{ memberOwner: PEER_SOLVER_ACTOR, role: 'editor' }],
    });
  } catch (error) {
    if (!(error instanceof OntologyHttpError && error.status === 409)) {
      throw error;
    }
    await baseClient.setOrganizationMember({
      organizationId,
      memberOwner: PEER_SOLVER_ACTOR,
      role: 'editor',
    });
  }
}

/**
 * End-to-end bootstrap for EIGOS Cross-User Peer A2A Dinner ML compute loop:
 * provisions `org:peer_dinner_ml` (with `PEER_SOLVER_ACTOR` editor membership), trains immutable `v1.0.0`
 * artifact offline, registers `eigos-peer-dinner-ranker` ComputeEndpoint (`requireVerifiedReload: true`,
 * `boundFunctions: ['rankCoordinationDinnerProposals']`), records TrainingRun + ModelArtifact, and binds
 * via verified `reloadUrl` + `healthUrl`.
 */
export async function runBootstrapPeerDinnerMlLoop(
  options: BootstrapPeerDinnerLoopOptions,
): Promise<BootstrapPeerDinnerLoopResult> {
  const ontology = options.ontology ?? 'Eigos';
  const organizationId = options.organization ?? PEER_DINNER_ML_ORG_ID;
  const endpointName = options.endpointName ?? DEFAULT_PEER_DINNER_ENDPOINT_NAME;
  const endpointVersion = options.endpointVersion ?? '1.0.0';
  const modelName = options.modelName ?? DEFAULT_PEER_DINNER_MODEL_NAME;
  const modelVersion = options.modelVersion ?? '1.0.0';
  const seed = options.seed ?? 42;
  const l2Lambda = options.l2Lambda ?? 0.1;
  const scenarioCount = options.scenarioCount ?? 96;
  const cvFolds = options.cvFolds ?? 5;
  const artifactOutPath = resolve(
    options.artifactOutPath ?? join(options.artifactDir, `peer-dinner-ranker-v${modelVersion}.json`),
  );

  // 1. Offline deterministic training + atomic write + SHA-256 verification
  const bootstrap = generateBootstrapPeerDinnerDataset(seed, scenarioCount);
  const trained = trainPeerDinnerRankerModel(bootstrap.samples, {
    modelName,
    modelVersion,
    l2Lambda,
    cvFolds,
    seed,
    trainedAt: options.trainedAt,
  });
  const artifact = writeArtifactAtomically(artifactOutPath, trained);
  const artifactUri = options.artifactUri ?? pathToFileURL(artifactOutPath).href;

  // 2. Provision org:peer_dinner_ml and register ComputeEndpoint, TrainingRun, ModelArtifact & binding
  const closeFetch = createCloseConnectionFetch(options.fetch);
  const baseClient = new OntologyClient({
    baseUrl: options.gatewayUrl,
    token: options.token,
    ontology,
    fetch: closeFetch,
  });
  await ensurePeerDinnerMlOrganization(baseClient, organizationId);

  const client = new OntologyClient({
    baseUrl: options.gatewayUrl,
    token: options.token,
    ontology,
    organization: organizationId,
    fetch: closeFetch,
  });

  const urls = resolvePeerDinnerEndpointUrls(options);
  const secretRef = options.secretRef === null ? undefined : (options.secretRef ?? DEFAULT_SECRET_REF);

  const endpoint = await client.registerComputeEndpoint<ComputeEndpointRecord>({
    name: endpointName,
    version: endpointVersion,
    kind: 'ml_model',
    executionMode: 'sync',
    endpointUrl: urls.endpointUrl,
    reloadUrl: urls.reloadUrl,
    healthUrl: urls.healthUrl,
    requireVerifiedReload: true,
    ...(secretRef ? { secretRef } : {}),
    boundFunctions: [peerCoordinationFunctionNames.rankDinnerProposals],
  });

  const startedRun = await client.registerTrainingRun<TrainingRunRecord>({
    modelName: artifact.modelName,
    targetVersion: artifact.modelVersion,
    datasetSnapshotDigest: artifact.datasetDigest,
    featureSpecDigest: artifact.featureSpecDigest,
    hyperparameters: artifact.hyperparameters,
    computeEndpointName: endpointName,
    status: 'running',
    metadata: {
      pipeline: 'bootstrap-peer-dinner-ml-loop',
      trainingSamples: artifact.trainingSamples,
      outcomeSamplesIncluded: artifact.outcomeSamplesIncluded,
    },
  });

  const trainingRun = await client.completeTrainingRun<TrainingRunRecord>({
    trainingRunId: startedRun.id,
    status: 'succeeded',
    metrics: artifact.metrics,
    computeEndpointName: endpointName,
  });

  const registeredArtifact = await client.registerModelArtifact<ModelArtifactRecord>({
    artifactDigest: artifact.artifactDigest,
    modelName: artifact.modelName,
    modelVersion: artifact.modelVersion,
    artifactKind: 'weights_bundle',
    artifactUri,
    trainingRunId: trainingRun.id,
    evalSummary: artifact.metrics,
    metadata: {
      schemaVersion: artifact.schemaVersion,
      algorithm: artifact.algorithm,
      featureSpecDigest: artifact.featureSpecDigest,
      datasetDigest: artifact.datasetDigest,
      trainingSamples: artifact.trainingSamples,
      outcomeSamplesIncluded: artifact.outcomeSamplesIncluded,
      temperature: artifact.temperature,
    },
  });

  let binding: EndpointModelBindingTransitionResult | null = null;
  if (!options.skipBind) {
    binding = await client.bindEndpointModel<EndpointModelBindingTransitionResult>({
      endpointId: endpoint.id,
      artifactDigest: registeredArtifact.artifactDigest,
      transition: 'bind',
      verifyReload: true,
      ...(options.apolloDeliveryId ? { apolloDeliveryId: options.apolloDeliveryId } : {}),
      reason: options.reason ?? `Bootstrap verified binding for ${modelName}@${modelVersion}`,
    });
  }

  return {
    organizationId,
    artifactPath: artifactOutPath,
    artifactUri,
    artifact,
    endpoint,
    trainingRun,
    registeredArtifact,
    binding,
  };
}

/**
 * End-to-end closed-loop retraining for EIGOS Peer A2A Dinner ML loop:
 * pulls real anonymized outcomes via `list_compute_outcomes` + `get_compute_invocation(..., { includeOutcomes: true })`
 * in `org:peer_dinner_ml`, retrains immutable `v1.1.0` with invocation-grouped 5-fold CV, registers
 * TrainingRun + ModelArtifact, and promotes via verified `bind_endpoint_model` (`reloadUrl` + `healthUrl`).
 */
export async function runRetrainPeerDinnerMlLoop(
  options: RetrainPeerDinnerLoopOptions,
): Promise<RetrainPeerDinnerLoopResult> {
  const ontology = options.ontology ?? 'Eigos';
  const organizationId = options.organization ?? PEER_DINNER_ML_ORG_ID;
  const endpointName = options.endpointName ?? DEFAULT_PEER_DINNER_ENDPOINT_NAME;
  const endpointVersion = options.endpointVersion ?? '1.0.0';
  const modelName = options.modelName ?? DEFAULT_PEER_DINNER_MODEL_NAME;
  const modelVersion = options.modelVersion ?? '1.1.0';
  const seed = options.seed ?? 42;
  const l2Lambda = options.l2Lambda ?? 0.1;
  const scenarioCount = options.scenarioCount ?? 96;
  const cvFolds = options.cvFolds ?? 5;
  const outcomeWeight = options.outcomeWeight ?? 3.0;
  const minOutcomes = options.minOutcomes ?? 1;
  const artifactOutPath = resolve(
    options.artifactOutPath ?? join(options.artifactDir, `peer-dinner-ranker-v${modelVersion}.json`),
  );

  const client = new OntologyClient({
    baseUrl: options.gatewayUrl,
    token: options.token,
    ontology,
    organization: organizationId,
    fetch: createCloseConnectionFetch(options.fetch),
  });

  // 1. Page through all real prediction outcomes in org:peer_dinner_ml
  const fetchedOutcomes: PredictionOutcomeRecord[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listComputeOutcomes<PredictionOutcomeRecord>({
      endpointName,
      ...(options.sinceObservedAt ? { sinceObservedAt: options.sinceObservedAt } : {}),
      ...(options.untilObservedAt ? { untilObservedAt: options.untilObservedAt } : {}),
      ...(cursor ? { cursor } : {}),
      limit: 200,
    });
    fetchedOutcomes.push(...page.items);
    cursor = page.cursor;
  } while (cursor);

  // 2. Independently join & verify every distinct invocation via get_compute_invocation(..., { includeOutcomes: true })
  const invocationIds = [...new Set(fetchedOutcomes.map((o) => o.invocationId))];
  const verifiedInvocations = new Map<string, ComputeInvocationRecord>();
  for (const invocationId of invocationIds) {
    const inv = await client.getComputeInvocation<ComputeInvocationRecord>(invocationId, {
      includeOutcomes: true,
    });
    verifiedInvocations.set(invocationId, inv);
  }

  const enrichedOutcomes = fetchedOutcomes.map((outcome) => {
    if (outcome.predictedResult != null) return outcome;
    const inv = verifiedInvocations.get(outcome.invocationId);
    return inv?.result != null ? { ...outcome, predictedResult: inv.result } : outcome;
  });

  const { samples: outcomeSamples } = convertFoundryOutcomesToPeerDinnerSamples(enrichedOutcomes);

  // 3. Merge real outcomes (grouped by invocationId) into bootstrap dataset and enforce minOutcomes post-dedup
  const bootstrap = generateBootstrapPeerDinnerDataset(seed, scenarioCount);
  const merged = mergePeerDinnerOutcomesIntoTrainingSamples(
    bootstrap.samples,
    outcomeSamples,
    outcomeWeight,
  );
  if (merged.outcomeScenariosAdded < minOutcomes) {
    throw new Error(
      `Retrain requires at least ${minOutcomes} distinct outcome scenario(s) from '${endpointName}', found ${merged.outcomeScenariosAdded} (${merged.deduplicatedCount} deduplicated)`,
    );
  }
  const trained = trainPeerDinnerRankerModel(merged.samples, {
    modelName,
    modelVersion,
    l2Lambda,
    cvFolds,
    seed,
    outcomeWeight,
    trainedAt: options.trainedAt,
  });
  const artifact = writeArtifactAtomically(artifactOutPath, trained);
  const artifactUri = options.artifactUri ?? pathToFileURL(artifactOutPath).href;

  let weightDeltaL2: number | null = null;
  if (options.baselineArtifactPath) {
    const baseline = verifyPeerDinnerArtifactIntegrity(
      JSON.parse(readFileSync(resolve(options.baselineArtifactPath), 'utf8')),
    );
    weightDeltaL2 = computePeerDinnerWeightDeltaL2(baseline, artifact);
  }

  // 4. Register TrainingRun + immutable ModelArtifact + verified live bind_endpoint_model cutover
  const startedRun = await client.registerTrainingRun<TrainingRunRecord>({
    modelName: artifact.modelName,
    targetVersion: artifact.modelVersion,
    datasetSnapshotDigest: artifact.datasetDigest,
    featureSpecDigest: artifact.featureSpecDigest,
    hyperparameters: artifact.hyperparameters,
    computeEndpointName: endpointName,
    status: 'running',
    metadata: {
      pipeline: 'peer-dinner-retrain-from-outcomes',
      outcomesFetched: fetchedOutcomes.length,
      outcomesUsed: outcomeSamples.length,
      deduplicatedOutcomes: merged.deduplicatedCount,
      outcomeSamplesAdded: merged.outcomeSamplesAdded,
      ...(weightDeltaL2 !== null ? { weightDeltaL2 } : {}),
    },
  });

  const trainingRun = await client.completeTrainingRun<TrainingRunRecord>({
    trainingRunId: startedRun.id,
    status: 'succeeded',
    metrics: {
      ...artifact.metrics,
      ...(weightDeltaL2 !== null ? { weightDeltaL2 } : {}),
    },
    computeEndpointName: endpointName,
  });

  const registeredArtifact = await client.registerModelArtifact<ModelArtifactRecord>({
    artifactDigest: artifact.artifactDigest,
    modelName: artifact.modelName,
    modelVersion: artifact.modelVersion,
    artifactKind: 'weights_bundle',
    artifactUri,
    trainingRunId: trainingRun.id,
    evalSummary: artifact.metrics,
    metadata: {
      schemaVersion: artifact.schemaVersion,
      algorithm: artifact.algorithm,
      featureSpecDigest: artifact.featureSpecDigest,
      datasetDigest: artifact.datasetDigest,
      trainingSamples: artifact.trainingSamples,
      outcomeSamplesIncluded: artifact.outcomeSamplesIncluded,
      temperature: artifact.temperature,
      ...(weightDeltaL2 !== null ? { weightDeltaL2 } : {}),
    },
  });

  const binding = await client.bindEndpointModel<EndpointModelBindingTransitionResult>({
    endpointName,
    endpointVersion,
    artifactDigest: registeredArtifact.artifactDigest,
    transition: 'promote',
    verifyReload: true,
    ...(options.apolloDeliveryId ? { apolloDeliveryId: options.apolloDeliveryId } : {}),
    reason:
      options.reason ??
      `Closed-loop Peer A2A dinner retrain promotion ${modelName}@${modelVersion} (${outcomeSamples.length} real outcomes)`,
  });

  return {
    organizationId,
    artifactPath: artifactOutPath,
    artifactUri,
    artifact,
    outcomesFetched: fetchedOutcomes.length,
    distinctInvocationsVerified: verifiedInvocations.size,
    outcomesUsed: outcomeSamples.length,
    deduplicatedOutcomes: merged.deduplicatedCount,
    outcomeSamplesAdded: merged.outcomeSamplesAdded,
    weightDeltaL2,
    trainingRun,
    registeredArtifact,
    binding,
  };
}

/**
 * Atomically rolls back `eigos-peer-dinner-ranker` to a prior bound immutable ModelArtifact digest
 * with live `reloadUrl` + `healthUrl` verification.
 */
export async function runRollbackPeerDinnerMlLoop(
  options: RollbackPeerDinnerLoopOptions,
): Promise<EndpointModelBindingTransitionResult> {
  const ontology = options.ontology ?? 'Eigos';
  const organizationId = options.organization ?? PEER_DINNER_ML_ORG_ID;
  const endpointName = options.endpointName ?? DEFAULT_PEER_DINNER_ENDPOINT_NAME;
  const endpointVersion = options.endpointVersion ?? '1.0.0';

  const client = new OntologyClient({
    baseUrl: options.gatewayUrl,
    token: options.token,
    ontology,
    organization: organizationId,
    fetch: createCloseConnectionFetch(options.fetch),
  });

  return client.rollbackEndpointModel<EndpointModelBindingTransitionResult>({
    endpointName,
    endpointVersion,
    ...(options.targetArtifactDigest ? { targetArtifactDigest: options.targetArtifactDigest } : {}),
    ...(options.modelName ? { modelName: options.modelName } : {}),
    ...(options.modelVersion ? { modelVersion: options.modelVersion } : {}),
    verifyReload: true,
    ...(options.apolloDeliveryId ? { apolloDeliveryId: options.apolloDeliveryId } : {}),
    reason: options.reason ?? `Verified rollback for ${endpointName}@${endpointVersion}`,
  });
}

function parseFlagNumber(flag: string, raw: string | undefined, integer = false): number {
  if (!raw) throw new Error(`${flag} requires a numeric value`);
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || (integer && !Number.isInteger(parsed))) {
    throw new Error(`Invalid ${flag}: ${raw}`);
  }
  return parsed;
}

function printUsage(): void {
  console.log(
    [
      'Usage: npx tsx scripts/ml/bootstrap-peer-dinner-ml-loop.ts [bootstrap|retrain|rollback|--retrain|--rollback] [options]',
      '',
      'Common options:',
      '  --gateway <url>             EIGOS Gateway URL (or EIGOS_GATEWAY_URL)',
      '  --token <bearer>            Operator Bearer token (or EIGOS_OPERATOR_TOKEN / EIGOS_TOKEN)',
      '  --ontology <name>           Ontology ID (default: Eigos)',
      '  --organization <id>         Foundry Organization ID (default: peer_dinner_ml)',
      '  --artifact-dir <dir>        Immutable artifact directory (default: /var/lib/eigos/ml-artifacts)',
      '  --artifact-out <file>       Explicit output artifact JSON path',
      '  --artifact-uri <uri>        Explicit artifactUri recorded in ModelArtifact',
      '  --endpoint-name <name>      ComputeEndpoint name (default: eigos-peer-dinner-ranker)',
      '  --endpoint-version <ver>    ComputeEndpoint version (default: 1.0.0)',
      '  --model-name <name>         Model name (default: eigos-peer-dinner-ranker)',
      '  --version <ver>             Model version (default: 1.0.0 for bootstrap, 1.1.0 for retrain)',
      '  --seed <int>                Deterministic seed (default: 42)',
      '  --l2 <num>                  L2 regularization lambda (default: 0.1)',
      '  --scenarios <int>           Bootstrap scenario count (default: 96)',
      '  --cv-folds <int>            Grouped CV folds (default: 5)',
      '  --trained-at <iso>          Explicit ISO-8601 trainedAt timestamp',
      '  --apollo-delivery-id <id>   Optional Apollo delivery correlation ID',
      '  --reason <text>             Audit reason recorded on binding transition',
      '',
      'Bootstrap-only options:',
      '  --endpoint-base-url <url>   Compute base URL (default: https://compute.eigos.mandonothing.com)',
      '  --endpoint-url <url>        Explicit predict URL override',
      '  --reload-url <url>          Explicit reload URL override',
      '  --health-url <url>          Explicit health URL override',
      '  --secret-ref <ref>          Vault secretRef name (default: eigos_ml_compute_token)',
      '  --no-secret-ref             Register endpoint without secretRef',
      '  --skip-bind                 Register endpoint + artifact without live bind_endpoint_model',
      '',
      'Retrain-only options:',
      '  --outcome-weight <num>      Real outcome sample weight (default: 3.0)',
      '  --min-outcomes <int>        Minimum required outcomes (default: 1)',
      '  --since <iso>               Only include outcomes observed at/after ISO timestamp',
      '  --until <iso>               Only include outcomes observed at/before ISO timestamp',
      '  --baseline-artifact <file>  Optional prior artifact path for weightDeltaL2 reporting',
      '',
      'Rollback-only options:',
      '  --target-digest <sha256>    Optional target artifact SHA-256 digest to roll back to',
    ].join('\n'),
  );
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    printUsage();
    process.exit(0);
  }

  let subcommand: 'bootstrap' | 'retrain' | 'rollback' = 'bootstrap';
  let startIndex = 0;
  if (argv[0] === 'bootstrap' || argv[0] === 'retrain' || argv[0] === 'rollback') {
    subcommand = argv[0];
    startIndex = 1;
  }

  let gatewayUrl = process.env.EIGOS_GATEWAY_URL?.trim() ?? '';
  let token = process.env.EIGOS_OPERATOR_TOKEN?.trim() || process.env.EIGOS_TOKEN?.trim() || '';
  let ontology = 'Eigos';
  let organization = PEER_DINNER_ML_ORG_ID;
  let artifactDir = process.env.EIGOS_ML_ARTIFACT_DIR?.trim() || DEFAULT_ARTIFACT_DIR;
  let artifactOutPath: string | undefined;
  let artifactUri: string | undefined;
  let endpointBaseUrl: string | undefined;
  let endpointUrl: string | undefined;
  let reloadUrl: string | undefined;
  let healthUrl: string | undefined;
  let endpointName = DEFAULT_PEER_DINNER_ENDPOINT_NAME;
  let endpointVersion = '1.0.0';
  let secretRef: string | null | undefined;
  let modelName = DEFAULT_PEER_DINNER_MODEL_NAME;
  let explicitVersion: string | undefined;
  let targetArtifactDigest: string | undefined;
  let seed = 42;
  let l2Lambda = 0.1;
  let scenarioCount = 96;
  let cvFolds = 5;
  let outcomeWeight = 3.0;
  let minOutcomes = 1;
  let sinceObservedAt: string | undefined;
  let untilObservedAt: string | undefined;
  let baselineArtifactPath: string | undefined;
  let trainedAt: string | undefined;
  let apolloDeliveryId: string | undefined;
  let reason: string | undefined;
  let skipBind = false;

  for (let i = startIndex; i < argv.length; i++) {
    const arg = argv[i]!;
    const next = argv[i + 1];
    switch (arg) {
      case '--retrain':
        subcommand = 'retrain';
        break;
      case '--rollback':
        subcommand = 'rollback';
        break;
      case '--gateway':
        if (!next) throw new Error('--gateway requires a URL');
        gatewayUrl = next;
        i += 1;
        break;
      case '--token':
        if (!next) throw new Error('--token requires a Bearer token');
        token = next;
        i += 1;
        break;
      case '--ontology':
        if (!next) throw new Error('--ontology requires a name');
        ontology = next;
        i += 1;
        break;
      case '--organization':
        if (!next) throw new Error('--organization requires an ID');
        organization = next;
        i += 1;
        break;
      case '--artifact-dir':
        if (!next) throw new Error('--artifact-dir requires a directory path');
        artifactDir = next;
        i += 1;
        break;
      case '--artifact-out':
        if (!next) throw new Error('--artifact-out requires a file path');
        artifactOutPath = next;
        i += 1;
        break;
      case '--artifact-uri':
        if (!next) throw new Error('--artifact-uri requires a URI');
        artifactUri = next;
        i += 1;
        break;
      case '--endpoint-base-url':
        if (!next) throw new Error('--endpoint-base-url requires a URL');
        endpointBaseUrl = next;
        i += 1;
        break;
      case '--endpoint-url':
        if (!next) throw new Error('--endpoint-url requires a URL');
        endpointUrl = next;
        i += 1;
        break;
      case '--reload-url':
        if (!next) throw new Error('--reload-url requires a URL');
        reloadUrl = next;
        i += 1;
        break;
      case '--health-url':
        if (!next) throw new Error('--health-url requires a URL');
        healthUrl = next;
        i += 1;
        break;
      case '--endpoint-name':
        if (!next) throw new Error('--endpoint-name requires a value');
        endpointName = next;
        i += 1;
        break;
      case '--endpoint-version':
        if (!next) throw new Error('--endpoint-version requires a value');
        endpointVersion = next;
        i += 1;
        break;
      case '--secret-ref':
        if (!next) throw new Error('--secret-ref requires a value');
        secretRef = next;
        i += 1;
        break;
      case '--no-secret-ref':
        secretRef = null;
        break;
      case '--model-name':
        if (!next) throw new Error('--model-name requires a value');
        modelName = next;
        i += 1;
        break;
      case '--version':
        if (!next) throw new Error('--version requires a value');
        explicitVersion = next;
        i += 1;
        break;
      case '--target-digest':
        if (!next) throw new Error('--target-digest requires a SHA-256 digest');
        targetArtifactDigest = next;
        i += 1;
        break;
      case '--seed':
        seed = parseFlagNumber('--seed', next, true);
        i += 1;
        break;
      case '--l2':
        l2Lambda = parseFlagNumber('--l2', next);
        i += 1;
        break;
      case '--scenarios':
        scenarioCount = parseFlagNumber('--scenarios', next, true);
        i += 1;
        break;
      case '--cv-folds':
        cvFolds = parseFlagNumber('--cv-folds', next, true);
        i += 1;
        break;
      case '--outcome-weight':
        outcomeWeight = parseFlagNumber('--outcome-weight', next);
        i += 1;
        break;
      case '--min-outcomes':
        minOutcomes = parseFlagNumber('--min-outcomes', next, true);
        i += 1;
        break;
      case '--since':
        if (!next) throw new Error('--since requires an ISO timestamp');
        sinceObservedAt = next;
        i += 1;
        break;
      case '--until':
        if (!next) throw new Error('--until requires an ISO timestamp');
        untilObservedAt = next;
        i += 1;
        break;
      case '--baseline-artifact':
        if (!next) throw new Error('--baseline-artifact requires a file path');
        baselineArtifactPath = next;
        i += 1;
        break;
      case '--trained-at':
        if (!next) throw new Error('--trained-at requires an ISO timestamp');
        trainedAt = next;
        i += 1;
        break;
      case '--apollo-delivery-id':
        if (!next) throw new Error('--apollo-delivery-id requires a value');
        apolloDeliveryId = next;
        i += 1;
        break;
      case '--reason':
        if (!next) throw new Error('--reason requires text');
        reason = next;
        i += 1;
        break;
      case '--skip-bind':
        skipBind = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!gatewayUrl) throw new Error('Missing --gateway <url> (or EIGOS_GATEWAY_URL)');
  if (!token) throw new Error('Missing --token <bearer> (or EIGOS_OPERATOR_TOKEN / EIGOS_TOKEN)');

  if (subcommand === 'bootstrap') {
    const modelVersion = explicitVersion ?? '1.0.0';
    const res = await runBootstrapPeerDinnerMlLoop({
      gatewayUrl,
      token,
      ontology,
      organization: organization,
      artifactDir,
      artifactOutPath,
      artifactUri,
      endpointBaseUrl,
      endpointUrl,
      reloadUrl,
      healthUrl,
      endpointName,
      endpointVersion,
      secretRef,
      modelName,
      modelVersion,
      seed,
      l2Lambda,
      scenarioCount,
      cvFolds,
      trainedAt,
      apolloDeliveryId,
      skipBind,
      reason,
    });
    console.log(
      JSON.stringify({
        command: 'bootstrap',
        organizationId: res.organizationId,
        artifactPath: res.artifactPath,
        artifactUri: res.artifactUri,
        modelName: res.artifact.modelName,
        modelVersion: res.artifact.modelVersion,
        artifactDigest: res.artifact.artifactDigest,
        featureSpecDigest: res.artifact.featureSpecDigest,
        metrics: res.artifact.metrics,
        endpointId: res.endpoint.id,
        endpointRid: res.endpoint.rid,
        trainingRunId: res.trainingRun.id,
        modelArtifactId: res.registeredArtifact.id,
        bindingId: res.binding?.binding.id ?? null,
        reloadReceipt: res.binding?.binding.reloadReceipt ?? null,
      }),
    );
  } else if (subcommand === 'retrain') {
    const modelVersion = explicitVersion ?? '1.1.0';
    const res = await runRetrainPeerDinnerMlLoop({
      gatewayUrl,
      token,
      ontology,
      organization,
      artifactDir,
      artifactOutPath,
      artifactUri,
      endpointName,
      endpointVersion,
      modelName,
      modelVersion,
      seed,
      l2Lambda,
      scenarioCount,
      cvFolds,
      outcomeWeight,
      minOutcomes,
      sinceObservedAt,
      untilObservedAt,
      baselineArtifactPath,
      trainedAt,
      apolloDeliveryId,
      reason,
    });
    console.log(
      JSON.stringify({
        command: 'retrain',
        organizationId: res.organizationId,
        artifactPath: res.artifactPath,
        artifactUri: res.artifactUri,
        modelName: res.artifact.modelName,
        modelVersion: res.artifact.modelVersion,
        artifactDigest: res.artifact.artifactDigest,
        featureSpecDigest: res.artifact.featureSpecDigest,
        metrics: res.artifact.metrics,
        outcomesFetched: res.outcomesFetched,
        distinctInvocationsVerified: res.distinctInvocationsVerified,
        outcomesUsed: res.outcomesUsed,
        deduplicatedOutcomes: res.deduplicatedOutcomes,
        outcomeSamplesAdded: res.outcomeSamplesAdded,
        weightDeltaL2: res.weightDeltaL2,
        trainingRunId: res.trainingRun.id,
        modelArtifactId: res.registeredArtifact.id,
        bindingId: res.binding.binding.id,
        previousBindingId: res.binding.previousBinding?.id ?? null,
        reloadReceipt: res.binding.binding.reloadReceipt,
      }),
    );
  } else {
    const res = await runRollbackPeerDinnerMlLoop({
      gatewayUrl,
      token,
      ontology,
      organization,
      endpointName,
      endpointVersion,
      targetArtifactDigest,
      ...(explicitVersion ? { modelName, modelVersion: explicitVersion } : {}),
      apolloDeliveryId,
      reason,
    });
    console.log(
      JSON.stringify({
        command: 'rollback',
        organizationId: organization,
        bindingId: res.binding.id,
        artifactDigest: res.binding.artifactDigest,
        modelName: res.binding.modelName,
        modelVersion: res.binding.modelVersion,
        previousBindingId: res.previousBinding?.id ?? null,
        reloadReceipt: res.binding.reloadReceipt,
      }),
    );
  }
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  main().catch((err) => {
    console.error(
      JSON.stringify({
        event: 'peer_dinner_ml_loop_failed',
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    process.exit(1);
  });
}
