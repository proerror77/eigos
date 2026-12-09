import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  DEFAULT_REPLAN_MODEL_NAME,
  convertFoundryOutcomesToReplanSamples,
  generateBootstrapReplanDataset,
  mergeOutcomesIntoTrainingSamples,
  trainReplanRankerModel,
  verifyArtifactIntegrity,
} from '../../packages/capabilities/scheduling/multi-leg-replan-model.js';

interface CliArgs {
  outPath: string;
  modelName: string;
  modelVersion: string;
  seed: number;
  l2Lambda: number;
  fromOutcomesPath?: string;
  outcomeWeight: number;
  scenarioCount: number;
  cvFolds: number;
  trainedAt?: string;
}

function parseArgs(argv: readonly string[]): CliArgs {
  let outPath = '';
  let modelName = DEFAULT_REPLAN_MODEL_NAME;
  let modelVersion = '1.0.0';
  let seed = 42;
  let l2Lambda = 0.1;
  let fromOutcomesPath: string | undefined;
  let outcomeWeight = 3.0;
  let scenarioCount = 96;
  let cvFolds = 5;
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
        if (!next) throw new Error('--from-outcomes requires a JSON file path');
        fromOutcomesPath = next;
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
      case '--trained-at':
        if (!next) throw new Error('--trained-at requires an ISO timestamp');
        trainedAt = next;
        i += 1;
        break;
      case '--help':
      case '-h':
        console.log(
          'Usage: npx tsx scripts/ml/train-replan-ranker.ts --out <artifact.json> [--version 1.0.0] [--seed 42] [--l2 0.1] [--from-outcomes <outcomes.json>] [--outcome-weight 3.0]',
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
    fromOutcomesPath: fromOutcomesPath ? resolve(fromOutcomesPath) : undefined,
    outcomeWeight,
    scenarioCount,
    cvFolds,
    trainedAt,
  };
}

function loadOutcomeRecords(filePath: string): unknown[] {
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

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const bootstrap = generateBootstrapReplanDataset(args.seed, args.scenarioCount);

  let trainingSamples = bootstrap.samples;
  let outcomeScenariosAdded = 0;
  let deduplicatedOutcomes = 0;

  if (args.fromOutcomesPath) {
    const rawOutcomes = loadOutcomeRecords(args.fromOutcomesPath);
    const { samples: converted } = convertFoundryOutcomesToReplanSamples(rawOutcomes);
    const merged = mergeOutcomesIntoTrainingSamples(bootstrap.samples, converted, args.outcomeWeight);
    trainingSamples = merged.samples;
    outcomeScenariosAdded = merged.outcomeScenariosAdded;
    deduplicatedOutcomes = merged.deduplicatedCount;
  }

  const artifact = trainReplanRankerModel(trainingSamples, {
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
  const diskVerified = verifyArtifactIntegrity(
    JSON.parse(readFileSync(args.outPath, 'utf8')),
    artifact.artifactDigest,
  );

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
      outPath: args.outPath,
    }),
  );
}

main();
