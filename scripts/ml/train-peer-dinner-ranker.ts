import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_PEER_DINNER_ENDPOINT_NAME,
  DEFAULT_PEER_DINNER_MODEL_NAME,
  computePeerDinnerWeightDeltaL2,
  convertFoundryOutcomesToPeerDinnerSamples,
  generateBootstrapPeerDinnerDataset,
  mergePeerDinnerOutcomesIntoTrainingSamples,
  trainPeerDinnerRankerModel,
  verifyPeerDinnerArtifactIntegrity,
} from '../../packages/capabilities/peer-a2a/dinner-ranker-model.js';
import { PEER_DINNER_ML_ORG_ID, PEER_SOLVER_ACTOR } from '../../packages/ontology/peer-a2a.js';
import { Database } from '../../packages/runtime/database.js';
import { orgScopeOwner } from '../../packages/runtime/organizations.js';

interface CliArgs {
  outPath: string;
  modelName: string;
  modelVersion: string;
  seed: number;
  l2Lambda: number;
  fromOutcomes?: string;
  databaseUrl?: string;
  schema: string;
  ontology: string;
  endpointName: string;
  organization: string;
  actorOwner: string;
  outcomeWeight: number;
  scenarioCount: number;
  cvFolds: number;
  baselineArtifactPath?: string;
  trainedAt?: string;
}

function parseArgs(argv: readonly string[]): CliArgs {
  let outPath = '';
  let modelName = DEFAULT_PEER_DINNER_MODEL_NAME;
  let modelVersion = '1.0.0';
  let seed = 42;
  let l2Lambda = 0.1;
  let fromOutcomes: string | undefined;
  let databaseUrl = process.env.DATABASE_URL?.trim() || process.env.EIGOS_TEST_DATABASE_URL?.trim() || undefined;
  let schema = process.env.EIGOS_DB_SCHEMA?.trim() || 'eigos';
  let ontology = 'Eigos';
  let endpointName = DEFAULT_PEER_DINNER_ENDPOINT_NAME;
  let organization = PEER_DINNER_ML_ORG_ID;
  let actorOwner = PEER_SOLVER_ACTOR;
  let outcomeWeight = 3.0;
  let scenarioCount = 96;
  let cvFolds = 5;
  let baselineArtifactPath: string | undefined;
  let trainedAt: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const next = argv[i + 1];
    switch (arg) {
      case '--out':
        if (!next) throw new Error('--out requires a file path');
        outPath = next;
        i += 1;
        break;
      case '--version':
        if (!next) throw new Error('--version requires a value');
        modelVersion = next;
        i += 1;
        break;
      case '--model-name':
        if (!next) throw new Error('--model-name requires a value');
        modelName = next;
        i += 1;
        break;
      case '--seed':
        if (!next) throw new Error('--seed requires an integer');
        seed = Number(next);
        if (!Number.isInteger(seed)) throw new Error(`Invalid --seed: ${next}`);
        i += 1;
        break;
      case '--l2':
        if (!next) throw new Error('--l2 requires a positive number');
        l2Lambda = Number(next);
        if (!Number.isFinite(l2Lambda) || l2Lambda <= 0) throw new Error(`Invalid --l2: ${next}`);
        i += 1;
        break;
      case '--from-outcomes':
        if (next && !next.startsWith('--')) {
          fromOutcomes = next;
          i += 1;
        } else {
          // Bare `--from-outcomes` reads directly from PostgreSQL ml_prediction_outcomes + compute_invocations
          fromOutcomes = 'pg';
        }
        break;
      case '--database-url':
        if (!next) throw new Error('--database-url requires a PostgreSQL URL');
        databaseUrl = next;
        i += 1;
        break;
      case '--schema':
        if (!next) throw new Error('--schema requires a schema identifier');
        schema = next;
        i += 1;
        break;
      case '--ontology':
        if (!next) throw new Error('--ontology requires a name');
        ontology = next;
        i += 1;
        break;
      case '--endpoint-name':
        if (!next) throw new Error('--endpoint-name requires a name');
        endpointName = next;
        i += 1;
        break;
      case '--organization':
        if (!next) throw new Error('--organization requires an organization ID');
        organization = next;
        i += 1;
        break;
      case '--actor-owner':
        if (!next) throw new Error('--actor-owner requires an actor owner string');
        actorOwner = next;
        i += 1;
        break;
      case '--outcome-weight':
        if (!next) throw new Error('--outcome-weight requires a positive number');
        outcomeWeight = Number(next);
        if (!Number.isFinite(outcomeWeight) || outcomeWeight <= 0) {
          throw new Error(`Invalid --outcome-weight: ${next}`);
        }
        i += 1;
        break;
      case '--scenarios':
        if (!next) throw new Error('--scenarios requires an integer');
        scenarioCount = Number(next);
        if (!Number.isInteger(scenarioCount) || scenarioCount < 10) {
          throw new Error(`Invalid --scenarios: ${next}`);
        }
        i += 1;
        break;
      case '--cv-folds':
        if (!next) throw new Error('--cv-folds requires an integer >= 2');
        cvFolds = Number(next);
        if (!Number.isInteger(cvFolds) || cvFolds < 2) throw new Error(`Invalid --cv-folds: ${next}`);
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
      case '--help':
      case '-h':
        console.log(
          [
            'Usage: npx tsx scripts/ml/train-peer-dinner-ranker.ts --out <artifact.json> [options]',
            '  --version <ver>             Artifact version (default: 1.0.0)',
            '  --model-name <name>         Model name (default: eigos-peer-dinner-ranker)',
            '  --seed <int>                Deterministic seed (default: 42)',
            '  --l2 <num>                  L2 lambda (default: 0.1)',
            '  --scenarios <int>           Bootstrap scenario count (default: 96)',
            '  --cv-folds <int>            Grouped CV folds (default: 5)',
            '  --from-outcomes [path|pg]   Incremental retrain from JSON file or directly from PG ml_prediction_outcomes + compute_invocations',
            '  --database-url <url>        PostgreSQL URL when using --from-outcomes pg',
            '  --schema <name>             PostgreSQL schema (default: eigos)',
            '  --organization <id>         ML Organization ID (default: peer_dinner_ml)',
            '  --endpoint-name <name>      Endpoint name filter for PG outcomes (default: eigos-peer-dinner-ranker)',
            '  --outcome-weight <num>      Real outcome sample weight (default: 3.0)',
            '  --baseline-artifact <file>  Optional prior artifact path for weightDeltaL2 reporting',
            '  --trained-at <iso>          Optional ISO-8601 trainedAt timestamp',
          ].join('\n'),
        );
        process.exit(0);
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!outPath) {
    throw new Error('Missing required --out <file> argument');
  }

  return {
    outPath: resolve(outPath),
    modelName,
    modelVersion,
    seed,
    l2Lambda,
    fromOutcomes,
    databaseUrl,
    schema,
    ontology,
    endpointName,
    organization,
    actorOwner,
    outcomeWeight,
    scenarioCount,
    cvFolds,
    baselineArtifactPath: baselineArtifactPath ? resolve(baselineArtifactPath) : undefined,
    trainedAt,
  };
}

function loadOutcomeRecordsFromFile(filePath: string): unknown[] {
  const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === 'object') {
    const rec = parsed as { outcomes?: unknown; items?: unknown };
    if (Array.isArray(rec.outcomes)) return rec.outcomes;
    if (Array.isArray(rec.items)) return rec.items;
  }
  throw new Error(
    `Outcomes file ${filePath} must be a JSON array or an object with an 'outcomes' or 'items' array`,
  );
}

/**
 * Loads real prediction outcomes joined with `compute_invocations` directly from PostgreSQL 17
 * inside the governed `org:peer_dinner_ml` scope (respecting RLS via `withOwner`).
 */
export async function loadPeerDinnerOutcomesFromPg(options: {
  databaseUrl: string;
  schema: string;
  ontology?: string;
  organization?: string;
  endpointName?: string;
  actorOwner?: string;
}): Promise<Record<string, unknown>[]> {
  const db = new Database(options.databaseUrl, options.schema, 'train-peer-dinner-ranker', options.databaseUrl, true);
  try {
    const scopeOwner = orgScopeOwner(options.organization ?? PEER_DINNER_ML_ORG_ID);
    const actor = options.actorOwner ?? PEER_SOLVER_ACTOR;
    const ontology = options.ontology ?? 'Eigos';
    const endpointName = options.endpointName ?? DEFAULT_PEER_DINNER_ENDPOINT_NAME;
    return await db.withOwner(actor, async () => {
      const { rows } = await db.query<{
        id: string;
        invocation_id: string;
        idempotency_key: string | null;
        outcome_label: string | null;
        predicted_result: unknown;
        invocation_result: unknown;
        actual_value: unknown;
        linked_object_id: string | null;
        observed_at: Date;
      }>(
        `SELECT o.id,
                o.invocation_id,
                o.idempotency_key,
                o.outcome_label,
                o.predicted_result,
                ci.result AS invocation_result,
                o.actual_value,
                o.linked_object_id,
                o.observed_at
           FROM ${db.schema}.ml_prediction_outcomes o
           JOIN ${db.schema}.compute_invocations ci
             ON ci.id = o.invocation_id
            AND ci.owner = o.owner
            AND ci.ontology = o.ontology
          WHERE o.owner = $1
            AND o.ontology = $2
            AND o.endpoint_name = $3
            AND ci.status = 'succeeded'
          ORDER BY o.observed_at ASC, o.id ASC`,
        [scopeOwner, ontology, endpointName],
      );
      return rows.map((row) => ({
        id: String(row.id),
        invocationId: String(row.invocation_id),
        ...(row.idempotency_key ? { idempotencyKey: String(row.idempotency_key) } : {}),
        outcomeLabel: row.outcome_label,
        predictedResult: row.predicted_result ?? row.invocation_result,
        actualValue: row.actual_value,
        linkedObjectId: row.linked_object_id,
        observedAt: row.observed_at instanceof Date ? row.observed_at.toISOString() : String(row.observed_at),
      }));
    });
  } finally {
    await db.close();
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const bootstrap = generateBootstrapPeerDinnerDataset(args.seed, args.scenarioCount);

  let trainingSamples = bootstrap.samples;
  let outcomeScenariosAdded = 0;
  let deduplicatedOutcomes = 0;

  if (args.fromOutcomes) {
    let rawOutcomes: unknown[];
    if (args.fromOutcomes === 'pg') {
      if (!args.databaseUrl) {
        throw new Error('--from-outcomes pg requires --database-url (or DATABASE_URL / EIGOS_TEST_DATABASE_URL)');
      }
      rawOutcomes = await loadPeerDinnerOutcomesFromPg({
        databaseUrl: args.databaseUrl,
        schema: args.schema,
        ontology: args.ontology,
        organization: args.organization,
        endpointName: args.endpointName,
        actorOwner: args.actorOwner,
      });
    } else {
      rawOutcomes = loadOutcomeRecordsFromFile(resolve(args.fromOutcomes));
    }

    const { samples: converted } = convertFoundryOutcomesToPeerDinnerSamples(rawOutcomes);
    const merged = mergePeerDinnerOutcomesIntoTrainingSamples(
      bootstrap.samples,
      converted,
      args.outcomeWeight,
    );
    trainingSamples = merged.samples;
    outcomeScenariosAdded = merged.outcomeScenariosAdded;
    deduplicatedOutcomes = merged.deduplicatedCount;
  }

  const artifact = trainPeerDinnerRankerModel(trainingSamples, {
    modelName: args.modelName,
    modelVersion: args.modelVersion,
    l2Lambda: args.l2Lambda,
    cvFolds: args.cvFolds,
    seed: args.seed,
    outcomeWeight: args.outcomeWeight,
    trainedAt: args.trainedAt,
  });

  // Atomic write via temp file in target directory + rename
  const parentDir = dirname(args.outPath);
  mkdirSync(parentDir, { recursive: true });
  const tmpPath = `${args.outPath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, JSON.stringify(artifact, null, 2) + '\n', { encoding: 'utf8', mode: 0o644 });
  renameSync(tmpPath, args.outPath);

  // Read back and verify written artifact integrity on disk
  const diskVerified = verifyPeerDinnerArtifactIntegrity(
    JSON.parse(readFileSync(args.outPath, 'utf8')),
    artifact.artifactDigest,
  );

  let weightDeltaL2: number | null = null;
  if (args.baselineArtifactPath) {
    const baseline = verifyPeerDinnerArtifactIntegrity(
      JSON.parse(readFileSync(args.baselineArtifactPath, 'utf8')),
    );
    weightDeltaL2 = computePeerDinnerWeightDeltaL2(baseline, diskVerified);
  }

  console.log(
    JSON.stringify({
      modelName: diskVerified.modelName,
      modelVersion: diskVerified.modelVersion,
      artifactDigest: diskVerified.artifactDigest,
      featureSpecDigest: diskVerified.featureSpecDigest,
      datasetDigest: diskVerified.datasetDigest,
      metrics: diskVerified.metrics,
      hyperparameters: diskVerified.hyperparameters,
      trainingSamples: diskVerified.trainingSamples,
      outcomeSamplesIncluded: diskVerified.outcomeSamplesIncluded,
      outcomeScenariosAdded,
      deduplicatedOutcomes,
      ...(weightDeltaL2 !== null ? { weightDeltaL2 } : {}),
      outPath: args.outPath,
    }),
  );
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  main().catch((err) => {
    console.error(
      JSON.stringify({
        event: 'train_peer_dinner_ranker_failed',
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    process.exit(1);
  });
}
