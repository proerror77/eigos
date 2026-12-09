import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { InvalidInput, digest } from '../packages/core/identity.js';
import { tripReplanProposalSchema } from '../packages/ontology/multi-leg-trip.js';
import {
  REPLAN_FEATURE_NAMES,
  REPLAN_FEATURE_SPEC_DIGEST,
  generateMultiLegReplanCandidates,
  type ReplanDisruptionInput,
  type ReplanTripInput,
} from '../packages/capabilities/scheduling/multi-leg-replan-candidates.js';
import {
  ArtifactIntegrityError,
  DEFAULT_REPLAN_MODEL_NAME,
  generateBootstrapReplanDataset,
  mergeOutcomesIntoTrainingSamples,
  replanRankerArtifactSchema,
  replanScoreResponseSchema,
  scoreReplanCandidates,
  trainReplanRankerModel,
  verifyArtifactIntegrity,
  type ReplanOutcomeSample,
  type ReplanRankerArtifact,
} from '../packages/capabilities/scheduling/multi-leg-replan-model.js';

function sampleTokyoOsakaTrip(id = 'trip-ml-tokyo-osaka-01'): ReplanTripInput {
  const peerDinnerDigest = digest({
    session: 'coord-osaka-omakase-71',
    venue: 'Sushi Harasho',
    start: '2027-05-10T19:30:00+09:00',
  });
  return {
    id,
    title: 'Tokyo -> Osaka -> Tokyo Executive Trip',
    homeTimeZone: 'Asia/Tokyo',
    startDate: '2027-05-10',
    endDate: '2027-05-12',
    legs: [
      {
        legId: 'transfer-0',
        kind: 'transfer',
        title: 'DiDi Transfer Marunouchi -> Haneda Airport',
        city: 'Tokyo',
        originCity: 'Tokyo',
        destinationCity: 'Tokyo',
        startAt: '2027-05-10T14:00:00+09:00',
        endAt: '2027-05-10T14:40:00+09:00',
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
        startAt: '2027-05-10T16:00:00+09:00',
        endAt: '2027-05-10T17:15:00+09:00',
        minBufferAfterMinutes: 45,
        bookingStatus: 'booked',
        externalRef: {
          provider: 'Fliggy',
          flightNumber: 'NH985',
          departureAirport: 'HND',
          arrivalAirport: 'ITM',
          bookingReference: 'ANA-NH985-71',
        },
      },
      {
        legId: 'transfer-1',
        kind: 'transfer',
        title: 'DiDi Transfer ITM Airport -> Conrad Osaka',
        city: 'Osaka',
        originCity: 'Osaka',
        destinationCity: 'Osaka',
        startAt: '2027-05-10T18:00:00+09:00',
        endAt: '2027-05-10T18:45:00+09:00',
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
        startAt: '2027-05-10T15:00:00+09:00',
        endAt: '2027-05-12T11:00:00+09:00',
        bookingStatus: 'booked',
        externalRef: {
          provider: 'Fliggy',
          hotelName: 'Conrad Osaka',
          latestCheckInAt: '2027-05-10T20:15:00+09:00',
        },
      },
      {
        legId: 'dinner-osaka-a2a',
        kind: 'dinner',
        title: 'Peer A2A Omakase Dinner at Sushi Harasho',
        city: 'Osaka',
        startAt: '2027-05-10T19:15:00+09:00',
        endAt: '2027-05-10T21:00:00+09:00',
        minBufferAfterMinutes: 15,
        bookingStatus: 'booked',
        externalRef: {
          provider: 'PeerA2A',
          venueName: 'Sushi Harasho',
          coordinationSessionId: 'coord-osaka-omakase-71',
          termsDigest: peerDinnerDigest,
        },
      },
      {
        legId: 'activity-night-walk',
        kind: 'activity',
        title: 'Nakanoshima Riverside Gallery Walk',
        city: 'Osaka',
        startAt: '2027-05-10T21:15:00+09:00',
        endAt: '2027-05-10T22:15:00+09:00',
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
        startAt: '2027-05-12T14:00:00+09:00',
        endAt: '2027-05-12T15:15:00+09:00',
        minBufferAfterMinutes: 45,
        bookingStatus: 'booked',
      },
    ],
  };
}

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
          // Wait for full JSON line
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

function runExpectStartupFailure(envOverrides: Record<string, string>): { status: number | null; stderr: string } {
  try {
    execFileSync(process.execPath, ['--import', 'tsx', 'apps/compute-ml/main.ts'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        EIGOS_ML_COMPUTE_HOST: '127.0.0.1',
        EIGOS_ML_COMPUTE_PORT: '0',
        ...envOverrides,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10_000,
    });
    return { status: 0, stderr: '' };
  } catch (err) {
    const e = err as { status?: number | null; stderr?: Buffer | string };
    return {
      status: e.status ?? 1,
      stderr: typeof e.stderr === 'string' ? e.stderr : (e.stderr?.toString('utf8') ?? ''),
    };
  }
}

test('Stage 1 generates distinct constraint-checked candidates & 12 valid finite features across delay, severe delay, and cancellation', () => {
  const trip = sampleTokyoOsakaTrip();
  assert.match(REPLAN_FEATURE_SPEC_DIGEST, /^[a-f0-9]{64}$/);
  assert.equal(REPLAN_FEATURE_NAMES.length, 12);

  // 1. Short/moderate delay (+35m): buffer compression protects locked Peer A2A dinner
  const shortDisruption: ReplanDisruptionInput = {
    legId: 'flight-1',
    newStartAt: '2027-05-10T16:35:00+09:00',
    newEndAt: '2027-05-10T17:50:00+09:00',
    reason: 'Haneda runway congestion +35m',
    estimatedRebookCostCny: 980,
    didiEstimateCny: 180,
  };
  const shortCandidates = generateMultiLegReplanCandidates(trip, shortDisruption);
  assert.ok(shortCandidates.length >= 3, `Expected >=3 distinct candidates, got ${shortCandidates.length}`);
  assert.equal(new Set(shortCandidates.map((c) => c.termsDigest)).size, shortCandidates.length);

  for (const cand of shortCandidates) {
    tripReplanProposalSchema.parse(cand.proposal);
    assert.match(cand.termsDigest, /^[a-f0-9]{64}$/);
    for (const name of REPLAN_FEATURE_NAMES) {
      assert.equal(typeof cand.features[name], 'number');
      assert.ok(Number.isFinite(cand.features[name]), `Feature ${name} must be finite`);
    }
  }

  const cascade = shortCandidates.find((c) => c.strategyKind === 'cascade_shift_preserve_bookings');
  const compress = shortCandidates.find((c) => c.strategyKind === 'buffer_compress_protect_anchor');
  assert.ok(cascade, 'Expected cascade_shift_preserve_bookings candidate');
  assert.ok(compress, 'Expected buffer_compress_protect_anchor candidate');
  assert.equal(cascade.features.a2a_dinner_impacted, 1, 'Cascade +35m pushes Peer A2A dinner');
  assert.equal(compress.features.a2a_dinner_impacted, 0, 'Safe buffer compression protects Peer A2A dinner');
  assert.ok(
    compress.features.min_post_flight_slack_ratio < cascade.features.min_post_flight_slack_ratio,
    'Buffer compression reflects tighter post-flight slack honestly',
  );
  assert.equal(compress.analysis.errorCount, 0);

  // Determinism check
  const shortRepeat = generateMultiLegReplanCandidates(trip, shortDisruption);
  assert.deepEqual(
    shortCandidates.map((c) => [c.strategyKind, c.termsDigest, c.features]),
    shortRepeat.map((c) => [c.strategyKind, c.termsDigest, c.features]),
  );

  // 2. Severe delay (+180m): generates all 5 distinct strategies including hybrid_rebook_and_shift
  const severeDisruption: ReplanDisruptionInput = {
    legId: 'flight-1',
    newStartAt: '2027-05-10T19:00:00+09:00',
    newEndAt: '2027-05-10T20:15:00+09:00',
    reason: 'Typhoon ground stop +180m',
    estimatedRebookCostCny: 920,
    didiEstimateCny: 180,
    alternativeFlights: [
      {
        flightNumber: 'JL127',
        startAt: '2027-05-10T16:30:00+09:00',
        endAt: '2027-05-10T17:45:00+09:00',
        incrementalCostCny: 880,
      },
      {
        flightNumber: 'NH033',
        startAt: '2027-05-10T17:20:00+09:00',
        endAt: '2027-05-10T18:35:00+09:00',
        incrementalCostCny: 490,
      },
    ],
  };
  const severeCandidates = generateMultiLegReplanCandidates(trip, severeDisruption);
  assert.equal(severeCandidates.length, 5, 'Expected all 5 distinct strategies for severe delay with flexible leg');
  assert.equal(new Set(severeCandidates.map((c) => c.termsDigest)).size, 5);
  assert.ok(severeCandidates.some((c) => c.strategyKind === 'defer_flexible_leg'));
  assert.ok(severeCandidates.some((c) => c.strategyKind === 'rebook_flight_handoff'));
  assert.ok(severeCandidates.some((c) => c.strategyKind === 'hybrid_rebook_and_shift'));

  // 3. Cancellation: cascade has city continuity hard error; rebook & hybrid recover to zero hard errors
  const cancelDisruption: ReplanDisruptionInput = {
    legId: 'flight-1',
    canceled: true,
    reason: 'Aircraft maintenance cancellation',
    estimatedRebookCostCny: 760,
    alternativeFlights: [
      {
        flightNumber: 'JL127',
        startAt: '2027-05-10T16:40:00+09:00',
        endAt: '2027-05-10T17:55:00+09:00',
        incrementalCostCny: 780,
      },
      {
        flightNumber: 'NH033',
        startAt: '2027-05-10T17:45:00+09:00',
        endAt: '2027-05-10T19:00:00+09:00',
        incrementalCostCny: 420,
      },
    ],
  };
  const cancelCandidates = generateMultiLegReplanCandidates(trip, cancelDisruption);
  const cancelBaseline = cancelCandidates.find((c) => c.strategyKind === 'cascade_shift_preserve_bookings');
  const cancelRebook = cancelCandidates.find((c) => c.strategyKind === 'rebook_flight_handoff');
  const cancelHybrid = cancelCandidates.find((c) => c.strategyKind === 'hybrid_rebook_and_shift');
  assert.ok(cancelBaseline && cancelRebook && cancelHybrid);
  assert.ok(cancelBaseline.analysis.errorCount >= 1, 'Canceled flight breaks Tokyo->Osaka city continuity');
  assert.equal(cancelBaseline.features.is_cancellation_recovery, 0);
  assert.equal(cancelRebook.analysis.errorCount, 0);
  assert.equal(cancelRebook.features.is_cancellation_recovery, 1);
  assert.equal(cancelHybrid.analysis.errorCount, 0);
  assert.equal(cancelHybrid.features.is_cancellation_recovery, 1);
});

test('Offline L2 logistic trainer achieves strong deterministic 5-fold group CV quality and rejects malformed outcomes', () => {
  const dataset = generateBootstrapReplanDataset(42, 96);
  assert.ok(dataset.scenarioCount >= 75, `Expected >=75 scenarios, got ${dataset.scenarioCount}`);
  assert.ok(dataset.samples.length >= 300, `Expected >=300 candidate rows, got ${dataset.samples.length}`);

  const artifactA = trainReplanRankerModel(dataset.samples, {
    modelVersion: '1.0.0',
    l2Lambda: 0.1,
    seed: 42,
    trainedAt: '2026-12-09T00:00:00.000Z',
  });
  const artifactB = trainReplanRankerModel(dataset.samples, {
    modelVersion: '1.0.0',
    l2Lambda: 0.1,
    seed: 42,
    trainedAt: '2026-12-09T00:00:00.000Z',
  });

  assert.equal(artifactA.artifactDigest, artifactB.artifactDigest, 'Training must be 100% deterministic');
  assert.deepEqual(artifactA.weights, artifactB.weights);
  assert.equal(artifactA.featureSpecDigest, REPLAN_FEATURE_SPEC_DIGEST);
  assert.equal(artifactA.metrics.folds, 5);
  assert.ok(
    artifactA.metrics.ndcgAt3 >= 0.8,
    `Expected OOF ndcgAt3 >= 0.80, got ${artifactA.metrics.ndcgAt3}`,
  );
  assert.ok(
    artifactA.metrics.top1Accuracy >= 0.65,
    `Expected OOF top1Accuracy >= 0.65, got ${artifactA.metrics.top1Accuracy}`,
  );
  assert.ok(
    artifactA.metrics.brierScore < 0.25,
    `Expected OOF brierScore < 0.25, got ${artifactA.metrics.brierScore}`,
  );
  assert.ok(artifactA.temperature > 0.25 && artifactA.temperature < 5.0);

  // Verify 1-byte tamper detection in verifyArtifactIntegrity
  const tampered = structuredClone(artifactA);
  tampered.weights[0] = Number((tampered.weights[0]! + 0.0001).toFixed(8));
  assert.throws(
    () => verifyArtifactIntegrity(tampered),
    (err: unknown) => err instanceof ArtifactIntegrityError && err.code === 'artifact_digest_mismatch',
  );

  // Verify malformed outcomes (missing feature vector) are rejected cleanly
  assert.throws(() =>
    mergeOutcomesIntoTrainingSamples(dataset.samples, [
      {
        tripId: 'trip-bad',
        outcomeType: 'adopted_rank_1',
        candidates: [{ strategyKind: 'cascade_shift_preserve_bookings' }],
      },
    ]),
  );

  // P1 #3 regression: adopted_rank_1 with mismatched chosenTermsDigest or chosenStrategyKind MUST fail closed (never fabricate rank 1)
  const sampleTrip = sampleTokyoOsakaTrip('trip-p1-3-regression');
  const sampleCands = generateMultiLegReplanCandidates(sampleTrip, {
    legId: 'flight-1',
    newStartAt: '2027-05-10T18:10:00+09:00',
    newEndAt: '2027-05-10T19:25:00+09:00',
    reason: 'ATC weather delay +130m',
  }).map((c, idx) => ({
    strategyKind: c.strategyKind,
    termsDigest: c.termsDigest,
    features: c.features,
    rank: idx + 1,
  }));

  assert.throws(
    () =>
      mergeOutcomesIntoTrainingSamples([], [
        {
          tripId: 'trip-mismatch-digest',
          outcomeType: 'adopted_rank_1',
          chosenTermsDigest: '0'.repeat(64),
          candidates: sampleCands,
        },
      ]),
    (err: unknown) => err instanceof InvalidInput,
    'adopted_rank_1 with non-matching chosenTermsDigest must throw InvalidInput instead of fabricating rank 1',
  );

  assert.throws(
    () =>
      mergeOutcomesIntoTrainingSamples([], [
        {
          tripId: 'trip-mismatch-strategy',
          outcomeType: 'adopted_rank_1',
          chosenStrategyKind: 'hybrid_rebook_and_shift',
          candidates: sampleCands.filter((c) => c.strategyKind !== 'hybrid_rebook_and_shift'),
        },
      ]),
    (err: unknown) => err instanceof InvalidInput,
    'adopted_rank_1 with non-matching chosenStrategyKind must throw InvalidInput instead of fabricating rank 1',
  );

  // Legacy adopted_rank_1 with neither chosenTermsDigest nor chosenStrategyKind still falls back to rank 1
  const legacyRes = mergeOutcomesIntoTrainingSamples([], [
    {
      tripId: 'trip-legacy-rank1',
      outcomeType: 'adopted_rank_1',
      candidates: sampleCands,
    },
  ]);
  assert.equal(legacyRes.outcomeSamplesAdded, sampleCands.length);
  assert.equal(legacyRes.samples[0]!.label, 1);

  // P1 #3 regression: two distinct outcomes sharing the same invocationId MUST share one scenarioId CV group
  const sharedInvocationId = 'inv-shared-cv-group-001';
  const groupedRes = mergeOutcomesIntoTrainingSamples([], [
    {
      outcomeId: 'out-group-1',
      idempotencyKey: 'idem-group-1',
      invocationId: sharedInvocationId,
      tripId: 'trip-cv-group',
      outcomeType: 'adopted_lower_rank',
      chosenStrategyKind: sampleCands[1]!.strategyKind,
      chosenTermsDigest: sampleCands[1]!.termsDigest,
      candidates: sampleCands,
    },
    {
      outcomeId: 'out-group-2',
      idempotencyKey: 'idem-group-2',
      invocationId: sharedInvocationId,
      tripId: 'trip-cv-group',
      outcomeType: 'overridden_via_upsert',
      candidates: sampleCands,
    },
  ]);
  assert.equal(groupedRes.outcomeScenariosAdded, 2);
  const distinctScenarioIds = new Set(groupedRes.samples.map((s) => s.scenarioId));
  assert.equal(distinctScenarioIds.size, 1, 'Outcomes sharing invocationId must map to one CV scenarioId group');
  assert.equal([...distinctScenarioIds][0], `outcome-inv-${sharedInvocationId}`);
});

test('Real compute HTTP process enforces auth, integrity, Foundry PR B headers/reloadUrl, path allowlist, and outcome retraining v1.0.0 -> v1.1.0', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'eigos-ml-compute-test-'));
  const artifactDir = join(workDir, 'artifacts');
  const outsideDir = join(workDir, 'outside');
  const authToken = 'test-eigos-ml-compute-bearer-token-9f8e7d6c5b4a';

  t.after(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  // 1. Run real offline training CLI to generate immutable v1.0.0 artifact
  const v10Path = join(artifactDir, 'replan-ranker-v1.0.0.json');
  const trainV10Stdout = execFileSync(
    process.execPath,
    [
      '--import',
      'tsx',
      'scripts/ml/train-replan-ranker.ts',
      '--out',
      v10Path,
      '--version',
      '1.0.0',
      '--seed',
      '42',
      '--l2',
      '0.1',
    ],
    { cwd: process.cwd(), encoding: 'utf8' },
  );
  const v10Summary = JSON.parse(trainV10Stdout.trim()) as {
    modelName: string;
    modelVersion: string;
    artifactDigest: string;
    featureSpecDigest: string;
    metrics: ReplanRankerArtifact['metrics'];
  };
  assert.equal(v10Summary.modelName, DEFAULT_REPLAN_MODEL_NAME);
  assert.equal(v10Summary.modelVersion, '1.0.0');
  assert.match(v10Summary.artifactDigest, /^[a-f0-9]{64}$/);
  assert.ok(v10Summary.metrics.ndcgAt3 >= 0.8);
  assert.ok(v10Summary.metrics.top1Accuracy >= 0.65);
  assert.ok(v10Summary.metrics.brierScore < 0.25);

  const v10Artifact = replanRankerArtifactSchema.parse(JSON.parse(readFileSync(v10Path, 'utf8')));

  // 2. Write a 1-byte tampered copy of v1.0.0 and verify startup fails closed
  const tamperedPath = join(artifactDir, 'replan-ranker-tampered.json');
  const originalRaw = readFileSync(v10Path, 'utf8');
  const biasMatch = /"bias":\s*(-?\d+\.\d+)/.exec(originalRaw);
  assert.ok(biasMatch, 'Expected bias field in serialized artifact');
  const origBiasToken = biasMatch[0];
  const lastDigit = origBiasToken.slice(-1);
  const flippedDigit = lastDigit === '9' ? '8' : String(Number(lastDigit) + 1);
  const tamperedRaw = originalRaw.replace(origBiasToken, origBiasToken.slice(0, -1) + flippedDigit);
  assert.equal(Buffer.byteLength(tamperedRaw), Buffer.byteLength(originalRaw));
  writeFileSync(tamperedPath, tamperedRaw, 'utf8');

  const tamperedStart = runExpectStartupFailure({
    EIGOS_ML_ARTIFACT_DIR: artifactDir,
    EIGOS_ML_ARTIFACT_PATH: tamperedPath,
    EIGOS_ML_COMPUTE_TOKEN: authToken,
  });
  assert.notEqual(tamperedStart.status, 0, 'Server must refuse to start on 1-byte tampered artifact');

  const wrongExpectedDigestStart = runExpectStartupFailure({
    EIGOS_ML_ARTIFACT_DIR: artifactDir,
    EIGOS_ML_ARTIFACT_PATH: v10Path,
    EIGOS_ML_ARTIFACT_DIGEST: '0'.repeat(64),
    EIGOS_ML_COMPUTE_TOKEN: authToken,
  });
  assert.notEqual(wrongExpectedDigestStart.status, 0, 'Server must refuse to start on expected digest mismatch');

  // 3. Start real live compute HTTP process with verified v1.0.0 artifact
  const proc = await spawnComputeServer({
    EIGOS_ML_ARTIFACT_DIR: artifactDir,
    EIGOS_ML_ARTIFACT_PATH: v10Path,
    EIGOS_ML_ARTIFACT_DIGEST: v10Summary.artifactDigest,
    EIGOS_ML_COMPUTE_TOKEN: authToken,
  });
  t.after(async () => {
    await proc.stop();
  });

  // 4. GET /healthz asserts body + x-mdn-active-model-digest header
  const healthV10Res = await fetch(`${proc.baseUrl}/healthz`);
  assert.equal(healthV10Res.status, 200);
  assert.equal(healthV10Res.headers.get('x-mdn-active-model-digest'), v10Summary.artifactDigest);
  const healthV10 = (await healthV10Res.json()) as Record<string, unknown>;
  assert.equal(healthV10.status, 'ok');
  assert.equal(healthV10.ok, true);
  assert.equal(healthV10.healthy, true);
  assert.equal(healthV10.modelVersion, '1.0.0');
  assert.equal(healthV10.artifactDigest, v10Summary.artifactDigest);
  assert.equal(healthV10.modelArtifactDigest, v10Summary.artifactDigest);
  assert.equal(healthV10.activeArtifactDigest, v10Summary.artifactDigest);
  assert.equal(healthV10.active_artifact_digest, v10Summary.artifactDigest);
  assert.equal(healthV10.active_model_digest, v10Summary.artifactDigest);
  assert.equal(healthV10.active_candidate_digest, v10Summary.artifactDigest);
  assert.equal(healthV10.featureSpecDigest, REPLAN_FEATURE_SPEC_DIGEST);

  // 5. Auth fail-closed (401) on missing and wrong Bearer token
  const unauthPredict = await fetch(`${proc.baseUrl}/v1/models/multileg-replan-ranker/predict`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(unauthPredict.status, 401);

  const badTokenPredict = await fetch(`${proc.baseUrl}/v1/models/multileg-replan-ranker/predict`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer wrong-token-value',
    },
    body: JSON.stringify({}),
  });
  assert.equal(badTokenPredict.status, 401);

  const unauthReload = await fetch(`${proc.baseUrl}/v1/models/multileg-replan-ranker/reload`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ artifactPath: v10Path }),
  });
  assert.equal(unauthReload.status, 401);

  // 6. POST /predict with raw { trip, disruption } payload
  const trip = sampleTokyoOsakaTrip();
  const disruption: ReplanDisruptionInput = {
    legId: 'flight-1',
    newStartAt: '2027-05-10T18:10:00+09:00',
    newEndAt: '2027-05-10T19:25:00+09:00',
    reason: 'Severe weather delay +130m',
    estimatedRebookCostCny: 690,
    didiEstimateCny: 160,
    alternativeFlights: [
      {
        flightNumber: 'JL127',
        startAt: '2027-05-10T16:35:00+09:00',
        endAt: '2027-05-10T17:50:00+09:00',
        incrementalCostCny: 720,
      },
      {
        flightNumber: 'NH033',
        startAt: '2027-05-10T17:15:00+09:00',
        endAt: '2027-05-10T18:30:00+09:00',
        incrementalCostCny: 420,
      },
    ],
  };

  const predictRawRes = await fetch(`${proc.baseUrl}/v1/models/multileg-replan-ranker/predict`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${authToken}`,
      'x-mdn-model-artifact-digest': v10Summary.artifactDigest,
    },
    body: JSON.stringify({ trip, disruption }),
  });
  assert.equal(predictRawRes.status, 200);
  assert.equal(predictRawRes.headers.get('x-mdn-served-model-digest'), v10Summary.artifactDigest);
  assert.equal(predictRawRes.headers.get('x-eigos-model-artifact-digest'), v10Summary.artifactDigest);
  assert.equal(predictRawRes.headers.get('x-eigos-model-version'), '1.0.0');

  const predictRawBody = replanScoreResponseSchema.parse(await predictRawRes.json());
  assert.equal(predictRawBody.modelArtifactDigest, v10Summary.artifactDigest);
  assert.ok(predictRawBody.rankedCandidates.length >= 4);
  assert.equal(predictRawBody.rankedCandidates[0]!.rank, 1);
  assert.equal(predictRawBody.rankedCandidates[0]!.features.hard_error_count, 0);
  assert.equal(predictRawBody.topStrategyKind, predictRawBody.rankedCandidates[0]!.strategyKind);
  assert.equal(predictRawBody.rankedCandidates[0]!.contributors.length, 4);

  // 7. POST /predict with Foundry ComputeRegistry envelope & pre-generated candidates (cancellation recovery)
  const cancelCandidates = generateMultiLegReplanCandidates(trip, {
    legId: 'flight-1',
    canceled: true,
    reason: 'Aircraft swap cancellation',
    estimatedRebookCostCny: 620,
  });
  const invocationId = 'inv-foundry-test-71-001';
  const predictEnvelopeRes = await fetch(`${proc.baseUrl}/v1/models/multileg-replan-ranker/predict`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${authToken}`,
      'x-mdn-ontology': 'Eigos',
      'x-mdn-compute-invocation-id': invocationId,
      'x-mdn-model-artifact-digest': v10Summary.artifactDigest,
    },
    body: JSON.stringify({
      invocationId,
      ontology: 'Eigos',
      ontologyRelease: 'rel-test-71',
      endpointRid: 'ri.foundry.main.compute-endpoint.eigos-multileg-replan-ranker',
      functionName: 'rankMultiLegReplanCandidates',
      executionMode: 'sync',
      input: {
        candidates: cancelCandidates.map((c) => ({
          strategyKind: c.strategyKind,
          strategyLabel: c.strategyLabel,
          termsDigest: c.termsDigest,
          features: c.features,
          estimatedIncrementalCostCny: c.estimatedIncrementalCostCny,
        })),
      },
    }),
  });
  assert.equal(predictEnvelopeRes.status, 200);
  assert.equal(predictEnvelopeRes.headers.get('x-mdn-served-model-digest'), v10Summary.artifactDigest);
  const envelopeBody = replanScoreResponseSchema.parse(await predictEnvelopeRes.json());
  assert.equal(envelopeBody.invocationId, invocationId);
  assert.equal(
    envelopeBody.rankedCandidates[0]!.features.hard_error_count,
    0,
    'Cancellation recovery must rank feasible rebook ahead of infeasible canceled baseline',
  );
  assert.equal(envelopeBody.rankedCandidates[0]!.features.is_cancellation_recovery, 1);

  // 8. Fail closed 409 when x-mdn-model-artifact-digest header OR body modelArtifactDigest mismatches active model
  const driftRes = await fetch(`${proc.baseUrl}/v1/models/multileg-replan-ranker/predict`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${authToken}`,
      'x-mdn-model-artifact-digest': 'f'.repeat(64),
    },
    body: JSON.stringify({ trip, disruption }),
  });
  assert.equal(driftRes.status, 409);
  const driftBody = (await driftRes.json()) as { error: string };
  assert.equal(driftBody.error, 'model_artifact_digest_mismatch');

  const bodyDriftRes = await fetch(`${proc.baseUrl}/v1/models/multileg-replan-ranker/predict`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${authToken}`,
    },
    body: JSON.stringify({
      modelArtifactDigest: 'e'.repeat(64),
      input: { trip, disruption },
    }),
  });
  assert.equal(bodyDriftRes.status, 409);
  const bodyDriftJson = (await bodyDriftRes.json()) as { error: string };
  assert.equal(bodyDriftJson.error, 'model_artifact_digest_mismatch');

  // 9. Oversized payload > 512KB -> 413 (both full body and upfront Content-Length rejection)
  const oversizeRes = await fetch(`${proc.baseUrl}/v1/models/multileg-replan-ranker/predict`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${authToken}`,
    },
    body: JSON.stringify({ padding: 'x'.repeat(530 * 1024) }),
  });
  assert.equal(oversizeRes.status, 413);

  // Nit #7 regression: upfront Content-Length > 512KB rejects with 413 immediately, and malformed Host header never returns 500
  const upfrontOversize = await new Promise<{ statusCode: number; body: string }>((resolveReq, rejectReq) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: proc.port,
        path: '/v1/models/multileg-replan-ranker/predict',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${authToken}`,
          'content-length': String(1024 * 1024),
          connection: 'close',
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          req.destroy();
          resolveReq({ statusCode: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
        });
      },
    );
    req.on('error', (err) => {
      // Ignore EPIPE/ECONNRESET if server closed socket after already sending 413
      if ((err as NodeJS.ErrnoException).code === 'EPIPE' || (err as NodeJS.ErrnoException).code === 'ECONNRESET') {
        return;
      }
      rejectReq(err);
    });
    req.write('{}');
  });
  assert.equal(upfrontOversize.statusCode, 413);
  assert.equal((JSON.parse(upfrontOversize.body) as { error: string }).error, 'payload_too_large');

  const malformedHostHealth = await new Promise<{ statusCode: number; body: string }>((resolveReq, rejectReq) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: proc.port,
        path: '/healthz',
        method: 'GET',
        headers: {
          host: 'bad host name:notaport',
          connection: 'close',
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolveReq({ statusCode: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', rejectReq);
    req.end();
  });
  assert.equal(malformedHostHealth.statusCode, 200, `Malformed Host header must not trigger 500: ${malformedHostHealth.body}`);
  assert.equal((JSON.parse(malformedHostHealth.body) as { ok: boolean }).ok, true);

  // 10. Reload with 1-byte tampered artifact -> 409, and v1.0.0 remains active
  const reloadTamperedRes = await fetch(`${proc.baseUrl}/v1/models/multileg-replan-ranker/reload`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${authToken}`,
    },
    body: JSON.stringify({
      artifactPath: tamperedPath,
      artifactDigest: v10Summary.artifactDigest,
    }),
  });
  assert.equal(reloadTamperedRes.status, 409);

  // 11. Reload path-traversal escape & symlink escape outside EIGOS_ML_ARTIFACT_DIR -> 403
  execFileSync('mkdir', ['-p', outsideDir]);
  const outsideArtifactPath = join(outsideDir, 'escaped-v1.0.0.json');
  writeFileSync(outsideArtifactPath, originalRaw, 'utf8');
  const symlinkEscapePath = join(artifactDir, 'symlink-escape.json');
  symlinkSync(outsideArtifactPath, symlinkEscapePath);

  const traversalRes = await fetch(`${proc.baseUrl}/v1/models/multileg-replan-ranker/reload`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${authToken}`,
    },
    body: JSON.stringify({ artifactPath: '../outside/escaped-v1.0.0.json' }),
  });
  assert.equal(traversalRes.status, 403);

  const symlinkRes = await fetch(`${proc.baseUrl}/v1/models/multileg-replan-ranker/reload`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${authToken}`,
    },
    body: JSON.stringify({ artifactUri: pathToFileURL(symlinkEscapePath).href }),
  });
  assert.equal(symlinkRes.status, 403);

  const remoteUriRes = await fetch(`${proc.baseUrl}/v1/models/multileg-replan-ranker/reload`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${authToken}`,
    },
    body: JSON.stringify({ artifactUri: 'https://untrusted.example/model.json' }),
  });
  assert.equal(remoteUriRes.status, 400);

  // Confirm prior v1.0.0 artifact stayed completely untouched after failed reloads
  const healthStillV10 = (await (await fetch(`${proc.baseUrl}/healthz`)).json()) as Record<string, unknown>;
  assert.equal(healthStillV10.activeArtifactDigest, v10Summary.artifactDigest);

  // 12. Real closed-loop outcome retraining via CLI (--from-outcomes) -> v1.1.0
  const baseCandidatesForOutcomes = generateMultiLegReplanCandidates(trip, disruption);
  const scoredV10 = scoreReplanCandidates(v10Artifact, baseCandidatesForOutcomes);
  const rank2Candidate = scoredV10[1]!;
  const outcomes: ReplanOutcomeSample[] = [];
  for (let i = 0; i < 6; i++) {
    outcomes.push({
      outcomeId: `out-lower-${i}`,
      idempotencyKey: `idem-outcome-lower-${i}`,
      invocationId: `inv-prod-${i}`,
      tripId: `trip-live-${i}`,
      scenarioId: `live-outcome-lower-${i}`,
      outcomeType: i % 3 === 0 ? 'overridden_via_upsert' : 'adopted_lower_rank',
      chosenStrategyKind: rank2Candidate.strategyKind,
      chosenTermsDigest: rank2Candidate.termsDigest,
      candidates: scoredV10.map((c) => ({
        strategyKind: c.strategyKind,
        termsDigest: c.termsDigest,
        features: c.features,
        rank: c.rank,
      })),
      recordedAt: '2026-12-09T08:00:00.000Z',
    });
  }
  // Add adopted_rank_1 outcomes + a duplicate idempotencyKey to verify replay deduplication
  for (let i = 0; i < 4; i++) {
    outcomes.push({
      outcomeId: `out-rank1-${i}`,
      idempotencyKey: `idem-outcome-rank1-${i}`,
      tripId: `trip-live-rank1-${i}`,
      scenarioId: `live-outcome-rank1-${i}`,
      outcomeType: 'adopted_rank_1',
      chosenStrategyKind: scoredV10[0]!.strategyKind,
      chosenTermsDigest: scoredV10[0]!.termsDigest,
      candidates: scoredV10.map((c) => ({
        strategyKind: c.strategyKind,
        termsDigest: c.termsDigest,
        features: c.features,
        rank: c.rank,
      })),
      recordedAt: '2026-12-09T08:05:00.000Z',
    });
  }
  outcomes.push({ ...outcomes[0]! }); // Duplicate idempotencyKey

  const outcomesPath = join(workDir, 'outcomes.json');
  writeFileSync(outcomesPath, JSON.stringify({ outcomes }, null, 2), 'utf8');

  const v11Path = join(artifactDir, 'replan-ranker-v1.1.0.json');
  const trainV11Stdout = execFileSync(
    process.execPath,
    [
      '--import',
      'tsx',
      'scripts/ml/train-replan-ranker.ts',
      '--from-outcomes',
      outcomesPath,
      '--out',
      v11Path,
      '--version',
      '1.1.0',
      '--seed',
      '42',
      '--l2',
      '0.1',
      '--outcome-weight',
      '3.0',
    ],
    { cwd: process.cwd(), encoding: 'utf8' },
  );
  const v11Summary = JSON.parse(trainV11Stdout.trim()) as {
    modelVersion: string;
    artifactDigest: string;
    outcomeSamplesIncluded: number;
    deduplicatedOutcomes: number;
    metrics: ReplanRankerArtifact['metrics'];
  };
  assert.equal(v11Summary.modelVersion, '1.1.0');
  assert.equal(v11Summary.deduplicatedOutcomes, 1);
  assert.ok(v11Summary.outcomeSamplesIncluded > 0);
  assert.notEqual(v11Summary.artifactDigest, v10Summary.artifactDigest);
  assert.ok(v11Summary.metrics.ndcgAt3 >= 0.8, `Expected v1.1.0 ndcgAt3 >= 0.80, got ${v11Summary.metrics.ndcgAt3}`);
  assert.ok(v11Summary.metrics.brierScore < 0.25, `Expected v1.1.0 brierScore < 0.25, got ${v11Summary.metrics.brierScore}`);

  const v11Artifact = replanRankerArtifactSchema.parse(JSON.parse(readFileSync(v11Path, 'utf8')));
  const weightDeltaL2 = Math.sqrt(
    v11Artifact.weights.reduce((acc, w, idx) => {
      const diff = w - v10Artifact.weights[idx]!;
      return acc + diff * diff;
    }, 0),
  );
  assert.ok(weightDeltaL2 > 0.01, `Expected retrained v1.1.0 weights to shift genuinely; deltaL2=${weightDeltaL2}`);

  // 13. Full MDN-Foundry v0.20.0 PR B reloadUrl cutover to v1.1.0
  const reloadIdempotencyKey = 'reload-bind-eigos-v1.1.0-001';
  const bundleDigest = digest({ candidateBundle: 'eigos-replan-v1.1.0', artifactDigest: v11Summary.artifactDigest });
  const reloadV11Res = await fetch(`${proc.baseUrl}/v1/models/multileg-replan-ranker/reload`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${authToken}`,
    },
    body: JSON.stringify({
      endpointRid: 'ri.foundry.main.compute-endpoint.eigos-multileg-replan-ranker',
      endpointId: 'ep-eigos-multileg-replan-ranker',
      endpointName: 'eigos-multileg-replan-ranker',
      endpointVersion: '1.0.0',
      modelArtifactRid: 'ri.foundry.main.model-artifact.eigos-replan-v1-1-0',
      artifactDigest: v11Summary.artifactDigest,
      modelName: DEFAULT_REPLAN_MODEL_NAME,
      modelVersion: '1.1.0',
      artifactUri: pathToFileURL(v11Path).href,
      bundleDigest,
      apolloDeliveryId: 'apollo-delivery-tokyo-20261209-01',
      transition: 'promote',
      idempotencyKey: reloadIdempotencyKey,
      expectedBindingId: null,
      expectedBindingSequence: 1,
      transitionLeaseId: 'lease-tokyo-v1-1-0',
    }),
  });
  assert.equal(reloadV11Res.status, 200);
  assert.equal(reloadV11Res.headers.get('x-mdn-active-model-digest'), v11Summary.artifactDigest);
  const reloadV11Body = (await reloadV11Res.json()) as Record<string, unknown>;
  assert.equal(reloadV11Body.ok, true);
  assert.equal(reloadV11Body.healthy, true);
  assert.equal(reloadV11Body.status, 'reloaded');
  assert.equal(reloadV11Body.activeArtifactDigest, v11Summary.artifactDigest);
  assert.equal(reloadV11Body.active_artifact_digest, v11Summary.artifactDigest);
  assert.equal(reloadV11Body.active_model_digest, v11Summary.artifactDigest);
  assert.equal(reloadV11Body.loaded_model_digest, v11Summary.artifactDigest);
  assert.equal(reloadV11Body.artifactDigest, v11Summary.artifactDigest);
  assert.equal(reloadV11Body.modelName, DEFAULT_REPLAN_MODEL_NAME);
  assert.equal(reloadV11Body.modelVersion, '1.1.0');
  assert.equal(reloadV11Body.transition, 'promote');
  assert.equal(reloadV11Body.idempotencyKey, reloadIdempotencyKey);

  // 14. Verify GET /healthz and POST /predict immediately reflect v1.1.0 digest + PR B headers
  const healthV11Res = await fetch(`${proc.baseUrl}/healthz`);
  assert.equal(healthV11Res.status, 200);
  assert.equal(healthV11Res.headers.get('x-mdn-active-model-digest'), v11Summary.artifactDigest);
  const healthV11 = (await healthV11Res.json()) as Record<string, unknown>;
  assert.equal(healthV11.modelVersion, '1.1.0');
  assert.equal(healthV11.activeArtifactDigest, v11Summary.artifactDigest);
  assert.equal(healthV11.active_model_digest, v11Summary.artifactDigest);
  assert.equal(healthV11.active_candidate_digest, v11Summary.artifactDigest);

  const predictV11Res = await fetch(`${proc.baseUrl}/v1/models/multileg-replan-ranker/predict`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${authToken}`,
      'x-mdn-model-artifact-digest': v11Summary.artifactDigest,
    },
    body: JSON.stringify({ trip, disruption }),
  });
  assert.equal(predictV11Res.status, 200);
  assert.equal(predictV11Res.headers.get('x-mdn-served-model-digest'), v11Summary.artifactDigest);
  const predictV11Body = replanScoreResponseSchema.parse(await predictV11Res.json());
  assert.equal(predictV11Body.modelVersion, '1.1.0');
  assert.equal(predictV11Body.modelArtifactDigest, v11Summary.artifactDigest);

  // Old v1.0.0 digest pin now fails closed with 409
  const stalePinRes = await fetch(`${proc.baseUrl}/v1/models/multileg-replan-ranker/predict`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${authToken}`,
      'x-mdn-model-artifact-digest': v10Summary.artifactDigest,
    },
    body: JSON.stringify({ trip, disruption }),
  });
  assert.equal(stalePinRes.status, 409);

  // 15. Verify relative filename resolution in artifactUri inside EIGOS_ML_ARTIFACT_DIR (rollback + re-promote)
  const rollbackRes = await fetch(`${proc.baseUrl}/v1/models/multileg-replan-ranker/reload`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${authToken}`,
    },
    body: JSON.stringify({
      artifactUri: 'replan-ranker-v1.0.0.json',
      artifactDigest: v10Summary.artifactDigest,
      modelVersion: '1.0.0',
      transition: 'rollback_endpoint_model',
      idempotencyKey: 'rollback-v1-0-0-relative-uri',
    }),
  });
  assert.equal(rollbackRes.status, 200);
  assert.equal(rollbackRes.headers.get('x-mdn-active-model-digest'), v10Summary.artifactDigest);
  const rollbackBody = (await rollbackRes.json()) as Record<string, unknown>;
  assert.equal(rollbackBody.activeArtifactDigest, v10Summary.artifactDigest);
  assert.equal(rollbackBody.transition, 'rollback_endpoint_model');
});
