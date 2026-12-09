import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { Conflict, InvalidInput, digest } from '../../core/identity.js';
import {
  replanContributorSchema,
  replanFeatureVectorSchema,
  tripReplanProposalSchema,
  type ReplanContributor,
  type TripLegInput,
} from '../../ontology/multi-leg-trip.js';
import { isoTimestamp, sha256Digest, trimmedText } from '../../ontology/primitives.js';
import {
  REPLAN_FEATURE_NAMES,
  REPLAN_FEATURE_SPEC_DIGEST,
  generateMultiLegReplanCandidates,
  replanCandidateAnalysisSchema,
  replanDisruptionInputSchema,
  replanHandoffActionSchema,
  replanStrategyKindSchema,
  replanTripInputSchema,
  type MultiLegReplanCandidate,
  type ReplanDisruptionInput,
  type ReplanFeatureName,
  type ReplanFeatureVector,
  type ReplanStrategyKind,
  type ReplanTripInput,
} from './multi-leg-replan-candidates.js';

export const DEFAULT_REPLAN_MODEL_NAME = 'eigos-multileg-replan-ranker';
export const REPLAN_ARTIFACT_SCHEMA_VERSION = 'eigos-replan-ranker-v1';
const FEATURE_COUNT = REPLAN_FEATURE_NAMES.length;
const STD_FLOOR = 1e-6;
const PROB_EPS = 1e-12;

export class ArtifactIntegrityError extends Conflict {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** Deterministic sorted-key canonical JSON serializer matching EIGOS core identity semantics. */
export function canonicalizeJson(value: unknown): string {
  const normalize = (item: unknown): unknown => {
    if (Array.isArray(item)) {
      return item.map(normalize);
    }
    if (item && typeof item === 'object') {
      return Object.fromEntries(
        Object.entries(item as Record<string, unknown>)
          .filter(([, v]) => v !== undefined)
          .sort(([left], [right]) => left.localeCompare(right, 'en'))
          .map(([k, v]) => [k, normalize(v)]),
      );
    }
    return item;
  };
  return JSON.stringify(normalize(value));
}

export { replanContributorSchema, replanFeatureVectorSchema, type ReplanContributor };

export const replanRankerMetricsSchema = z.strictObject({
  logLoss: z.number().nonnegative().finite(),
  brierScore: z.number().nonnegative().finite(),
  ndcgAt3: z.number().min(0).max(1).finite(),
  top1Accuracy: z.number().min(0).max(1).finite(),
  sampleCount: z.number().int().positive(),
  scenarioCount: z.number().int().positive(),
  positiveRate: z.number().min(0).max(1).finite(),
  folds: z.number().int().min(2).max(20),
});
export type ReplanRankerMetrics = z.infer<typeof replanRankerMetricsSchema>;

export const replanRankerHyperparametersSchema = z.strictObject({
  l2Lambda: z.number().positive().finite(),
  learningRate: z.number().positive().finite(),
  maxIterations: z.number().int().positive(),
  convergenceTol: z.number().positive().finite(),
  cvFolds: z.number().int().min(2).max(20),
  seed: z.number().int(),
  outcomeWeight: z.number().positive().finite(),
});
export type ReplanRankerHyperparameters = z.infer<typeof replanRankerHyperparametersSchema>;

export const replanRankerArtifactBodySchema = z.strictObject({
  schemaVersion: z.literal(REPLAN_ARTIFACT_SCHEMA_VERSION),
  modelName: trimmedText(120),
  modelVersion: trimmedText(64),
  algorithm: z.literal('l2_logistic_regression_temp_scaled'),
  featureNames: z.array(z.enum(REPLAN_FEATURE_NAMES)).length(FEATURE_COUNT),
  featureSpecDigest: sha256Digest,
  scaler: z.strictObject({
    mean: z.array(z.number().finite()).length(FEATURE_COUNT),
    std: z.array(z.number().positive().finite()).length(FEATURE_COUNT),
  }),
  weights: z.array(z.number().finite()).length(FEATURE_COUNT),
  bias: z.number().finite(),
  temperature: z.number().positive().finite(),
  hyperparameters: replanRankerHyperparametersSchema,
  datasetDigest: sha256Digest,
  trainedAt: isoTimestamp,
  trainingSamples: z.number().int().positive(),
  outcomeSamplesIncluded: z.number().int().nonnegative(),
  metrics: replanRankerMetricsSchema,
});
export type ReplanRankerArtifactBody = z.infer<typeof replanRankerArtifactBodySchema>;

export const replanRankerArtifactSchema = replanRankerArtifactBodySchema.extend({
  artifactDigest: sha256Digest,
});
export type ReplanRankerArtifact = z.infer<typeof replanRankerArtifactSchema>;

export const replanCandidateScoreInputSchema = z.strictObject({
  strategyKind: replanStrategyKindSchema,
  strategyLabel: trimmedText(240).optional(),
  termsDigest: sha256Digest,
  features: replanFeatureVectorSchema,
  proposal: tripReplanProposalSchema.optional(),
  analysis: replanCandidateAnalysisSchema.optional(),
  estimatedIncrementalCostCny: z.number().nonnegative().finite().optional(),
  handoffActions: z.array(replanHandoffActionSchema).max(60).optional(),
});
export type ReplanCandidateScoreInput = z.infer<typeof replanCandidateScoreInputSchema>;

export const replanTripSummarySchema = z.strictObject({
  tripId: trimmedText(128),
  homeTimeZone: trimmedText(64),
  startDate: trimmedText(32),
  endDate: trimmedText(32),
  legCount: z.number().int().positive(),
  disruptionLegId: trimmedText(80),
  canceled: z.boolean(),
  reason: trimmedText(300),
});
export type ReplanTripSummary = z.infer<typeof replanTripSummarySchema>;

export const replanScoreRequestSchema = z.union([
  z.strictObject({
    trip: replanTripInputSchema,
    disruption: replanDisruptionInputSchema,
    invocationId: trimmedText(128).optional(),
    featureSpecDigest: sha256Digest.optional(),
  }),
  z.strictObject({
    candidates: z.array(replanCandidateScoreInputSchema).min(1).max(20),
    invocationId: trimmedText(128).optional(),
    featureSpecDigest: sha256Digest.optional(),
    tripSummary: replanTripSummarySchema.optional(),
  }),
]);
export type ReplanScoreRequest = z.infer<typeof replanScoreRequestSchema>;

export const rankedReplanCandidateSchema = z.strictObject({
  rank: z.number().int().positive(),
  strategyKind: replanStrategyKindSchema,
  strategyLabel: trimmedText(240).optional(),
  termsDigest: sha256Digest,
  logit: z.number().finite(),
  calibratedLogit: z.number().finite(),
  predictedAdoptProbability: z.number().min(0).max(1).finite(),
  riskScore: z.number().min(0).max(1).finite(),
  contributors: z.array(replanContributorSchema).min(1).max(4),
  features: replanFeatureVectorSchema,
  proposal: tripReplanProposalSchema.optional(),
  analysis: replanCandidateAnalysisSchema.optional(),
  estimatedIncrementalCostCny: z.number().nonnegative().finite().optional(),
  handoffActions: z.array(replanHandoffActionSchema).max(60).optional(),
});
export type RankedReplanCandidate = z.infer<typeof rankedReplanCandidateSchema>;

export const replanScoreResponseSchema = z.strictObject({
  modelName: trimmedText(120),
  modelVersion: trimmedText(64),
  modelArtifactDigest: sha256Digest,
  featureSpecDigest: sha256Digest,
  invocationId: trimmedText(128).nullable(),
  rankedCandidates: z.array(rankedReplanCandidateSchema).min(1).max(20),
  topStrategyKind: replanStrategyKindSchema,
  latencyMs: z.number().nonnegative().finite(),
});
export type ReplanScoreResponse = z.infer<typeof replanScoreResponseSchema>;

export const replanOutcomeTypeSchema = z.enum([
  'adopted_rank_1',
  'adopted_lower_rank',
  'overridden_via_upsert',
  'trip_canceled',
]);
export type ReplanOutcomeType = z.infer<typeof replanOutcomeTypeSchema>;

/**
 * Outcome sample contract aligned with `ml_prediction_outcomes` and Foundry v0.20.0
 * `record_compute_outcome` (carrying explicit `idempotencyKey` for replay-safe ingestion).
 */
export const replanOutcomeSampleSchema = z.strictObject({
  outcomeId: trimmedText(128).optional(),
  idempotencyKey: trimmedText(128).optional(),
  invocationId: trimmedText(128).optional(),
  tripId: trimmedText(128),
  scenarioId: trimmedText(128).optional(),
  outcomeType: replanOutcomeTypeSchema,
  chosenStrategyKind: replanStrategyKindSchema.optional(),
  chosenTermsDigest: sha256Digest.optional(),
  candidates: z
    .array(
      z.strictObject({
        strategyKind: replanStrategyKindSchema,
        termsDigest: sha256Digest.optional(),
        features: replanFeatureVectorSchema,
        rank: z.number().int().positive().optional(),
      }),
    )
    .min(1)
    .max(20),
  recordedAt: isoTimestamp.optional(),
});
export type ReplanOutcomeSample = z.infer<typeof replanOutcomeSampleSchema>;

export interface ReplanTrainingSample {
  scenarioId: string;
  strategyKind: ReplanStrategyKind;
  termsDigest: string;
  features: ReplanFeatureVector;
  label: 0 | 1;
  weight: number;
  isOutcome?: boolean;
}

export interface TrainReplanRankerOptions {
  modelName?: string;
  modelVersion?: string;
  l2Lambda?: number;
  learningRate?: number;
  maxIterations?: number;
  convergenceTol?: number;
  cvFolds?: number;
  seed?: number;
  outcomeWeight?: number;
  trainedAt?: string;
}

export function computeArtifactDigest(artifactWithoutDigest: ReplanRankerArtifactBody): string {
  return createHash('sha256').update(canonicalizeJson(artifactWithoutDigest)).digest('hex');
}

export function timingSafeHexEquals(a: string, b: string): boolean {
  const left = a.trim().toLowerCase();
  const right = b.trim().toLowerCase();
  if (left.length !== right.length || left.length === 0) return false;
  const bufA = Buffer.from(left, 'utf8');
  const bufB = Buffer.from(right, 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

/**
 * Fail-closed integrity check for an immutable ReplanRankerArtifact.
 * Verifies strict Zod schema, featureSpecDigest match, exact 12-feature alignment,
 * finite numeric bounds, canonical SHA-256 self-digest, and optional expectedDigest.
 */
export function verifyArtifactIntegrity(
  rawArtifact: unknown,
  expectedDigest?: string,
): ReplanRankerArtifact {
  const parsed = replanRankerArtifactSchema.safeParse(rawArtifact);
  if (!parsed.success) {
    throw new InvalidInput(
      `Invalid replan ranker artifact schema: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    );
  }
  const artifact = parsed.data;

  for (let i = 0; i < FEATURE_COUNT; i++) {
    if (artifact.featureNames[i] !== REPLAN_FEATURE_NAMES[i]) {
      throw new ArtifactIntegrityError(
        'feature_order_mismatch',
        `Artifact featureNames mismatch at index ${i}: expected '${REPLAN_FEATURE_NAMES[i]}', got '${artifact.featureNames[i]}'`,
      );
    }
    const mean = artifact.scaler.mean[i]!;
    const std = artifact.scaler.std[i]!;
    const weight = artifact.weights[i]!;
    if (!Number.isFinite(mean) || !Number.isFinite(std) || std <= 0 || !Number.isFinite(weight)) {
      throw new ArtifactIntegrityError(
        'invalid_artifact_parameters',
        `Artifact numeric parameters invalid at index ${i}`,
      );
    }
  }

  if (!Number.isFinite(artifact.bias) || !Number.isFinite(artifact.temperature) || artifact.temperature <= 0) {
    throw new ArtifactIntegrityError('invalid_artifact_parameters', 'Artifact bias/temperature invalid');
  }

  if (!timingSafeHexEquals(artifact.featureSpecDigest, REPLAN_FEATURE_SPEC_DIGEST)) {
    throw new ArtifactIntegrityError(
      'feature_spec_digest_mismatch',
      `Artifact featureSpecDigest '${artifact.featureSpecDigest}' does not match runtime '${REPLAN_FEATURE_SPEC_DIGEST}'`,
    );
  }

  const { artifactDigest, ...body } = artifact;
  const computedDigest = computeArtifactDigest(body);
  if (!timingSafeHexEquals(computedDigest, artifactDigest)) {
    throw new ArtifactIntegrityError(
      'artifact_digest_mismatch',
      `Artifact SHA-256 mismatch: declared '${artifactDigest}', computed '${computedDigest}'`,
    );
  }

  if (expectedDigest !== undefined) {
    const normalizedExpected = expectedDigest.trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(normalizedExpected) || !timingSafeHexEquals(computedDigest, normalizedExpected)) {
      throw new ArtifactIntegrityError(
        'expected_digest_mismatch',
        `Artifact digest '${computedDigest}' does not match expected digest '${expectedDigest}'`,
      );
    }
  }

  return artifact;
}

function featureVectorToArray(features: ReplanFeatureVector): number[] {
  const out: number[] = new Array(FEATURE_COUNT);
  for (let i = 0; i < FEATURE_COUNT; i++) {
    const name = REPLAN_FEATURE_NAMES[i]!;
    const val = features[name];
    if (typeof val !== 'number' || !Number.isFinite(val)) {
      throw new InvalidInput(`Non-finite feature value for '${name}'`);
    }
    out[i] = val;
  }
  return out;
}

function sigmoid(x: number): number {
  if (x >= 0) {
    const z = Math.exp(-x);
    return 1 / (1 + z);
  }
  const z = Math.exp(x);
  return z / (1 + z);
}

function computeCalibratedRiskScore(features: ReplanFeatureVector): number {
  const errRisk = Math.min(1, Math.max(0, features.hard_error_count) * 0.55);
  const hotelRisk = Math.min(0.4, Math.max(0, features.hotel_late_checkin_breach_hours) * 0.16);
  const slackShortfall = Math.max(0, 1 - Math.min(1, features.min_post_flight_slack_ratio));
  const slackRisk = Math.min(0.35, slackShortfall * 0.45);
  const opsRisk = Math.min(
    0.3,
    Math.max(0, features.booked_leg_disruption_ratio) * 0.14 +
      Math.max(0, features.a2a_dinner_impacted) * 0.1 +
      Math.min(4, Math.max(0, features.warning_count)) * 0.03,
  );
  const combined = 1 - (1 - errRisk) * (1 - hotelRisk) * (1 - slackRisk) * (1 - opsRisk);
  const floored = features.hard_error_count > 0 ? Math.max(0.75, combined) : combined;
  return Math.round(Math.max(0, Math.min(1, floored)) * 10_000) / 10_000;
}

/**
 * Stage 2 Calibrated L2 Logistic Scorer.
 * Standardizes each 12-feature vector, computes calibrated adoption probability, residual risk,
 * exact per-feature linear contributions (top 4), and deterministically ranks candidates.
 */
export function scoreReplanCandidates(
  artifact: ReplanRankerArtifact,
  candidates: readonly (MultiLegReplanCandidate | ReplanCandidateScoreInput)[],
): RankedReplanCandidate[] {
  const verified = verifyArtifactIntegrity(artifact);
  if (candidates.length === 0) {
    throw new InvalidInput('At least one replan candidate is required for scoring');
  }

  const scored = candidates.map((candidate) => {
    const rawVec = featureVectorToArray(candidate.features);
    let eta = verified.bias;
    const allContribs: ReplanContributor[] = [];

    for (let i = 0; i < FEATURE_COUNT; i++) {
      const mean = verified.scaler.mean[i]!;
      const std = Math.max(verified.scaler.std[i]!, STD_FLOOR);
      const weight = verified.weights[i]!;
      const x = rawVec[i]!;
      const zVal = (x - mean) / std;
      const term = weight * zVal;
      eta += term;
      const contribution = term / verified.temperature;
      allContribs.push({
        feature: REPLAN_FEATURE_NAMES[i]!,
        rawValue: x,
        contribution: Math.round(contribution * 100_000) / 100_000,
        direction: contribution >= 0 ? 'positive' : 'negative',
      });
    }

    const calibratedLogit = eta / verified.temperature;
    const prob = sigmoid(calibratedLogit);
    const riskScore = computeCalibratedRiskScore(candidate.features);
    const topContributors = [...allContribs]
      .sort((a, b) => Math.abs(b.contribution) - Math.abs(a.contribution) || a.feature.localeCompare(b.feature, 'en'))
      .slice(0, 4);

    return {
      rank: 1,
      strategyKind: candidate.strategyKind,
      ...(candidate.strategyLabel !== undefined ? { strategyLabel: candidate.strategyLabel } : {}),
      termsDigest: candidate.termsDigest,
      logit: Math.round(eta * 100_000) / 100_000,
      calibratedLogit: Math.round(calibratedLogit * 100_000) / 100_000,
      predictedAdoptProbability: Math.round(prob * 1_000_000) / 1_000_000,
      riskScore,
      contributors: topContributors,
      features: candidate.features,
      ...(candidate.proposal !== undefined ? { proposal: candidate.proposal } : {}),
      ...(candidate.analysis !== undefined ? { analysis: candidate.analysis } : {}),
      ...(candidate.estimatedIncrementalCostCny !== undefined
        ? { estimatedIncrementalCostCny: candidate.estimatedIncrementalCostCny }
        : {}),
      ...(candidate.handoffActions !== undefined ? { handoffActions: candidate.handoffActions } : {}),
    };
  });

  scored.sort((a, b) => {
    const aFeasible = a.features.hard_error_count === 0 ? 1 : 0;
    const bFeasible = b.features.hard_error_count === 0 ? 1 : 0;
    if (bFeasible !== aFeasible) return bFeasible - aFeasible;
    if (b.predictedAdoptProbability !== a.predictedAdoptProbability) {
      return b.predictedAdoptProbability - a.predictedAdoptProbability;
    }
    if (a.riskScore !== b.riskScore) return a.riskScore - b.riskScore;
    return a.termsDigest.localeCompare(b.termsDigest, 'en');
  });

  return scored.map((entry, idx) => ({ ...entry, rank: idx + 1 }));
}

// ============================================================================
// Deterministic Seeded PRNG (Mulberry32)
// ============================================================================
function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function sampleStandardGumbel(rng: () => number): number {
  const u = Math.max(1e-9, Math.min(1 - 1e-9, rng()));
  return -Math.log(-Math.log(u));
}

function addMinutesIso(baseIso: string, minutes: number): string {
  return new Date(Date.parse(baseIso) + minutes * 60_000).toISOString();
}

const CITY_CORRIDORS = [
  {
    origin: 'Tokyo',
    dest: 'Osaka',
    origAirport: 'HND',
    destAirport: 'ITM',
    tz: 'Asia/Tokyo',
    offset: '+09:00',
    flightNo: 'NH985',
    altFlightNo1: 'JL127',
    altFlightNo2: 'NH033',
    hotel: 'Conrad Osaka',
    venue: 'Sushi Harasho',
    activity: 'Nakanoshima Museum Visit',
    durationMin: 75,
  },
  {
    origin: 'Beijing',
    dest: 'Shanghai',
    origAirport: 'PEK',
    destAirport: 'SHA',
    tz: 'Asia/Shanghai',
    offset: '+08:00',
    flightNo: 'MU5116',
    altFlightNo1: 'CA1519',
    altFlightNo2: 'HO1252',
    hotel: 'Park Hyatt Shanghai',
    venue: 'Fu He Hui',
    activity: 'Bund Gallery Walk',
    durationMin: 135,
  },
  {
    origin: 'Shanghai',
    dest: 'Chengdu',
    origAirport: 'PVG',
    destAirport: 'TFU',
    tz: 'Asia/Shanghai',
    offset: '+08:00',
    flightNo: 'CA4522',
    altFlightNo1: '3U8964',
    altFlightNo2: 'MU5409',
    hotel: 'The Temple House Chengdu',
    venue: 'Yu Zhi Lan',
    activity: 'Taikoo Li Tea Tasting',
    durationMin: 185,
  },
  {
    origin: 'Hangzhou',
    dest: 'Shenzhen',
    origAirport: 'HGH',
    destAirport: 'SZX',
    tz: 'Asia/Shanghai',
    offset: '+08:00',
    flightNo: 'ZH9882',
    altFlightNo1: 'CZ3804',
    altFlightNo2: 'MF8315',
    hotel: 'Raffles Shenzhen',
    venue: 'Ensue Shenzhen',
    activity: 'OCT Loft Exhibition',
    durationMin: 140,
  },
  {
    origin: 'Guangzhou',
    dest: 'Beijing',
    origAirport: 'CAN',
    destAirport: 'PKX',
    tz: 'Asia/Shanghai',
    offset: '+08:00',
    flightNo: 'CZ3109',
    altFlightNo1: 'CA1352',
    altFlightNo2: 'MU5304',
    hotel: 'Mandarin Oriental Qianmen',
    venue: 'King Joy Beijing',
    activity: '798 Art District Tour',
    durationMin: 190,
  },
  {
    origin: 'Shenzhen',
    dest: 'Sanya',
    origAirport: 'SZX',
    destAirport: 'SYX',
    tz: 'Asia/Shanghai',
    offset: '+08:00',
    flightNo: 'HU7032',
    altFlightNo1: 'CZ6746',
    altFlightNo2: 'ZH9945',
    hotel: 'Capella Sanya',
    venue: 'Silk Road Dining',
    activity: 'Yalong Bay Sunset Cruise',
    durationMin: 105,
  },
] as const;

/**
 * Generates a realistic, constraint-rich multi-city itinerary disruption dataset
 * by executing the actual Stage 1 `generateMultiLegReplanCandidates` pipeline
 * so training features match live inference distribution 100%.
 */
export function generateBootstrapReplanDataset(
  seed = 42,
  scenarioCount = 96,
): { samples: ReplanTrainingSample[]; scenarioCount: number; datasetDigest: string } {
  const rng = createSeededRng(seed);
  const samples: ReplanTrainingSample[] = [];
  let producedScenarios = 0;

  for (let s = 0; s < scenarioCount; s++) {
    const corridor = CITY_CORRIDORS[s % CITY_CORRIDORS.length]!;
    const dayNum = 1 + (s % 24);
    const dayStr = String(dayNum).padStart(2, '0');
    const nextDayStr = String(dayNum + 1).padStart(2, '0');
    const thirdDayStr = String(dayNum + 2).padStart(2, '0');
    const startDate = `2027-06-${dayStr}`;
    const nextDate = `2027-06-${nextDayStr}`;
    const endDate = `2027-06-${thirdDayStr}`;

    const mode = s % 6; // 0: short delay + A2A, 1: moderate delay + tight hotel, 2: severe delay, 3: cancellation, 4: flexible activity/dinner + budget, 5: expensive rebook vs cascade
    const depHour = 13 + (s % 4); // 13:00 .. 16:00
    const depHourStr = String(depHour).padStart(2, '0');
    const flightStartIso = `${startDate}T${depHourStr}:00:00${corridor.offset}`;
    const flightEndIso = addMinutesIso(flightStartIso, corridor.durationMin);

    const hasPreFlightTransfer = mode === 3 || s % 3 === 0;
    const hasA2ADinner = mode === 0 || mode === 2 || mode === 3 || s % 2 === 0;
    const hasFlexibleActivity = mode === 1 || mode === 4 || mode === 5 || s % 2 === 1;
    const tightHotelCheckIn = mode === 1 || mode === 2 || mode === 3 || s % 3 === 1;

    const transfer1StartIso = addMinutesIso(flightEndIso, 45);
    const transfer1EndIso = addMinutesIso(transfer1StartIso, 45);
    const dinnerGap = mode === 0 ? 20 : 30;
    const dinnerStartIso = addMinutesIso(transfer1EndIso, dinnerGap);
    const dinnerEndIso = addMinutesIso(dinnerStartIso, 110);

    const legs: TripLegInput[] = [];
    if (hasPreFlightTransfer) {
      legs.push({
        legId: 'transfer-0',
        kind: 'transfer',
        title: `DiDi to ${corridor.origAirport}`,
        city: corridor.origin,
        originCity: corridor.origin,
        destinationCity: corridor.origin,
        startAt: addMinutesIso(flightStartIso, -120),
        endAt: addMinutesIso(flightStartIso, -75),
        minBufferAfterMinutes: 15,
        bookingStatus: 'booked',
      });
    }

    legs.push({
      legId: 'flight-1',
      kind: 'flight',
      title: `${corridor.flightNo} ${corridor.origin} -> ${corridor.dest}`,
      city: corridor.dest,
      originCity: corridor.origin,
      destinationCity: corridor.dest,
      startAt: flightStartIso,
      endAt: flightEndIso,
      minBufferAfterMinutes: 45,
      bookingStatus: 'booked',
      externalRef: {
        provider: 'Fliggy',
        flightNumber: corridor.flightNo,
        departureAirport: corridor.origAirport,
        arrivalAirport: corridor.destAirport,
      },
    });

    legs.push({
      legId: 'transfer-1',
      kind: 'transfer',
      title: `DiDi ${corridor.destAirport} -> ${corridor.hotel}`,
      city: corridor.dest,
      originCity: corridor.dest,
      destinationCity: corridor.dest,
      startAt: transfer1StartIso,
      endAt: transfer1EndIso,
      minBufferAfterMinutes: 15,
      bookingStatus: 'handoff_ready',
      externalRef: {
        provider: 'Didi',
        originPlace: `${corridor.destAirport} Terminal`,
        destinationPlace: corridor.hotel,
      },
    });

    const hotelLatestCheckInIso = tightHotelCheckIn
      ? addMinutesIso(transfer1EndIso, 75)
      : addMinutesIso(transfer1EndIso, 210);

    legs.push({
      legId: 'hotel-1',
      kind: 'hotel',
      title: `${corridor.hotel} (2 nights)`,
      city: corridor.dest,
      startAt: `${startDate}T15:00:00${corridor.offset}`,
      endAt: `${endDate}T11:00:00${corridor.offset}`,
      bookingStatus: 'booked',
      externalRef: {
        provider: 'Fliggy',
        hotelName: corridor.hotel,
        latestCheckInAt: hotelLatestCheckInIso,
      },
    });

    if (hasA2ADinner) {
      legs.push({
        legId: 'dinner-a2a',
        kind: 'dinner',
        title: `Peer A2A Dinner at ${corridor.venue}`,
        city: corridor.dest,
        startAt: dinnerStartIso,
        endAt: dinnerEndIso,
        minBufferAfterMinutes: 15,
        bookingStatus: 'booked',
        externalRef: {
          provider: 'PeerA2A',
          venueName: corridor.venue,
          coordinationSessionId: `coord-train-${s}`,
        },
      });
    }

    if (hasFlexibleActivity) {
      const flexStart = hasA2ADinner ? addMinutesIso(dinnerEndIso, 15) : addMinutesIso(transfer1EndIso, 20);
      const flexEnd = addMinutesIso(flexStart, 60);
      legs.push({
        legId: 'activity-flex',
        kind: hasA2ADinner ? 'activity' : 'dinner',
        title: hasA2ADinner ? corridor.activity : `Casual Dinner at ${corridor.venue}`,
        city: corridor.dest,
        startAt: flexStart,
        endAt: flexEnd,
        minBufferAfterMinutes: 15,
        bookingStatus: 'planned',
      });
    }

    legs.push({
      legId: 'flight-return',
      kind: 'flight',
      title: `Return ${corridor.dest} -> ${corridor.origin}`,
      city: corridor.origin,
      originCity: corridor.dest,
      destinationCity: corridor.origin,
      startAt: `${endDate}T14:00:00${corridor.offset}`,
      endAt: addMinutesIso(`${endDate}T14:00:00${corridor.offset}`, corridor.durationMin),
      minBufferAfterMinutes: 45,
      bookingStatus: 'booked',
    });

    const trip: ReplanTripInput = {
      id: `trip-boot-${String(s).padStart(3, '0')}`,
      title: `${corridor.origin} to ${corridor.dest} Business Trip #${s}`,
      homeTimeZone: corridor.tz,
      startDate,
      endDate,
      legs,
    };

    let disruption: ReplanDisruptionInput;
    if (mode === 3) {
      // Cancellation with 2 distinct FlyAI alternatives (fast higher-cost vs economy later)
      const fastCost = Math.round(450 + rng() * 650);
      const econCost = Math.round(280 + rng() * 320);
      disruption = {
        legId: 'flight-1',
        canceled: true,
        reason: `Carrier canceled ${corridor.flightNo} due to aircraft rotation`,
        estimatedRebookCostCny: fastCost,
        didiEstimateCny: 160,
        alternativeFlights: [
          {
            flightNumber: corridor.altFlightNo1,
            startAt: addMinutesIso(flightStartIso, 35),
            endAt: addMinutesIso(flightEndIso, 35),
            incrementalCostCny: fastCost,
          },
          {
            flightNumber: corridor.altFlightNo2,
            startAt: addMinutesIso(flightStartIso, 110),
            endAt: addMinutesIso(flightEndIso, 110),
            incrementalCostCny: econCost,
          },
        ],
      };
    } else {
      const delayMinutes =
        mode === 0
          ? 25 + Math.floor(rng() * 20) // 25..44m (buffer compression shines!)
          : mode === 1
            ? 65 + Math.floor(rng() * 45) // 65..109m
            : mode === 2
              ? 135 + Math.floor(rng() * 85) // 135..219m (severe delay -> rebook/hybrid shines!)
              : mode === 4
                ? 50 + Math.floor(rng() * 55) // 50..104m with flexible unbooked leg
                : 70 + Math.floor(rng() * 75); // 70..144m with expensive rebook

      const rebookCost =
        mode === 5
          ? Math.round(1600 + rng() * 1400) // expensive last-minute fare
          : mode === 2
            ? Math.round(350 + rng() * 550) // reasonable rescue fare
            : Math.round(550 + rng() * 900);

      disruption = {
        legId: 'flight-1',
        newStartAt: addMinutesIso(flightStartIso, delayMinutes),
        newEndAt: addMinutesIso(flightEndIso, delayMinutes),
        reason: `ATC weather delay +${delayMinutes}m on ${corridor.flightNo}`,
        estimatedRebookCostCny: rebookCost,
        didiEstimateCny: Math.round(120 + rng() * 120),
        alternativeFlights:
          delayMinutes >= 90
            ? [
                {
                  flightNumber: corridor.altFlightNo1,
                  startAt: addMinutesIso(flightStartIso, Math.max(20, Math.round(delayMinutes * 0.25))),
                  endAt: addMinutesIso(flightEndIso, Math.max(20, Math.round(delayMinutes * 0.25))),
                  incrementalCostCny: rebookCost,
                },
                {
                  flightNumber: corridor.altFlightNo2,
                  startAt: addMinutesIso(flightStartIso, Math.round(delayMinutes * 0.52)),
                  endAt: addMinutesIso(flightEndIso, Math.round(delayMinutes * 0.52)),
                  incrementalCostCny: Math.round(rebookCost * 0.6),
                },
              ]
            : undefined,
      };
    }

    const candidates = generateMultiLegReplanCandidates(trip, disruption);
    if (candidates.length < 2) continue;

    // Ground-truth latent traveler utility + calibrated Gumbel choice noise (creates realistic non-trivial uncertainty)
    const utilities = candidates.map((cand) => {
      const f = cand.features;
      const baseUtility =
        -5.0 * f.hard_error_count -
        0.45 * f.warning_count -
        0.55 * f.total_displacement_hours -
        0.95 * f.impacted_leg_ratio -
        1.15 * f.booked_leg_disruption_ratio -
        2.15 * f.a2a_dinner_impacted -
        2.1 * f.hotel_late_checkin_breach_hours +
        0.85 * f.min_post_flight_slack_ratio -
        1.45 * f.incremental_cost_ratio -
        0.22 * f.handoff_action_count +
        3.4 * f.is_cancellation_recovery -
        0.15 * f.delay_severity_norm;
      return baseUtility + 0.35 * sampleStandardGumbel(rng);
    });

    // Travelers always prefer a feasible plan (hard_error_count === 0) when one exists
    let bestIdx = 0;
    for (let i = 1; i < candidates.length; i++) {
      const candI = candidates[i]!;
      const candBest = candidates[bestIdx]!;
      const iFeasible = candI.features.hard_error_count === 0 ? 1 : 0;
      const bestFeasible = candBest.features.hard_error_count === 0 ? 1 : 0;
      if (iFeasible > bestFeasible || (iFeasible === bestFeasible && utilities[i]! > utilities[bestIdx]!)) {
        bestIdx = i;
      }
    }

    const scenarioId = `boot-scenario-${String(s).padStart(3, '0')}`;
    producedScenarios += 1;
    for (let i = 0; i < candidates.length; i++) {
      const cand = candidates[i]!;
      samples.push({
        scenarioId,
        strategyKind: cand.strategyKind,
        termsDigest: cand.termsDigest,
        features: cand.features,
        label: i === bestIdx ? 1 : 0,
        weight: 1,
        isOutcome: false,
      });
    }
  }

  const datasetDigest = digest({
    version: 1,
    seed,
    scenarioCount: producedScenarios,
    sampleCount: samples.length,
    rows: samples.map((s) => [s.scenarioId, s.strategyKind, s.termsDigest, s.label, s.weight]),
  });

  return { samples, scenarioCount: producedScenarios, datasetDigest };
}

// ============================================================================
// Real Convex L2 Logistic Regression (Damped Newton-Raphson + Armijo Line Search)
// ============================================================================
interface FittedScaler {
  mean: number[];
  std: number[];
}

function fitScaler(matrix: readonly number[][], weights: readonly number[]): FittedScaler {
  const mean = new Array<number>(FEATURE_COUNT).fill(0);
  const std = new Array<number>(FEATURE_COUNT).fill(1);
  let totalW = 0;
  for (let n = 0; n < matrix.length; n++) {
    const w = weights[n]!;
    totalW += w;
    const row = matrix[n]!;
    for (let j = 0; j < FEATURE_COUNT; j++) {
      mean[j] = mean[j]! + w * row[j]!;
    }
  }
  const denom = Math.max(totalW, 1e-12);
  for (let j = 0; j < FEATURE_COUNT; j++) {
    mean[j] = mean[j]! / denom;
  }

  const variance = new Array<number>(FEATURE_COUNT).fill(0);
  for (let n = 0; n < matrix.length; n++) {
    const w = weights[n]!;
    const row = matrix[n]!;
    for (let j = 0; j < FEATURE_COUNT; j++) {
      const diff = row[j]! - mean[j]!;
      variance[j] = variance[j]! + w * diff * diff;
    }
  }
  for (let j = 0; j < FEATURE_COUNT; j++) {
    const s = Math.sqrt(variance[j]! / denom);
    std[j] = s > STD_FLOOR ? s : 1.0;
  }
  return { mean, std };
}

function standardizeMatrix(matrix: readonly number[][], scaler: FittedScaler): number[][] {
  return matrix.map((row) => {
    const out = new Array<number>(FEATURE_COUNT);
    for (let j = 0; j < FEATURE_COUNT; j++) {
      out[j] = (row[j]! - scaler.mean[j]!) / Math.max(scaler.std[j]!, STD_FLOOR);
    }
    return out;
  });
}

function logisticObjective(
  zMatrix: readonly number[][],
  labels: readonly number[],
  sampleWeights: readonly number[],
  params: readonly number[], // [w0..w11, bias]
  l2Lambda: number,
): number {
  const totalW = sampleWeights.reduce((acc, w) => acc + w, 0);
  let nll = 0;
  for (let n = 0; n < zMatrix.length; n++) {
    const row = zMatrix[n]!;
    let eta = params[FEATURE_COUNT]!;
    for (let j = 0; j < FEATURE_COUNT; j++) {
      eta += params[j]! * row[j]!;
    }
    // Numerically stable log(1 + exp(eta)) - y * eta
    const log1pExp = eta > 0 ? eta + Math.log1p(Math.exp(-eta)) : Math.log1p(Math.exp(eta));
    nll += sampleWeights[n]! * (log1pExp - labels[n]! * eta);
  }
  let reg = 0;
  for (let j = 0; j < FEATURE_COUNT; j++) {
    const wj = params[j]!;
    reg += wj * wj;
  }
  return nll / Math.max(totalW, 1e-12) + 0.5 * l2Lambda * reg;
}

/** Solves A x = b for small symmetric positive-definite matrices using Gaussian elimination with partial pivoting. */
function solveLinearSystem(matrixA: number[][], vectorB: number[]): number[] | null {
  const d = vectorB.length;
  const a = matrixA.map((row, i) => [...row, vectorB[i]!]);

  for (let col = 0; col < d; col++) {
    let pivotRow = col;
    let pivotAbs = Math.abs(a[col]![col]!);
    for (let row = col + 1; row < d; row++) {
      const val = Math.abs(a[row]![col]!);
      if (val > pivotAbs) {
        pivotAbs = val;
        pivotRow = row;
      }
    }
    if (pivotAbs < 1e-14) return null;
    if (pivotRow !== col) {
      const tmp = a[col]!;
      a[col] = a[pivotRow]!;
      a[pivotRow] = tmp;
    }
    const diag = a[col]![col]!;
    for (let row = col + 1; row < d; row++) {
      const factor = a[row]![col]! / diag;
      if (factor === 0) continue;
      for (let k = col; k <= d; k++) {
        a[row]![k] = a[row]![k]! - factor * a[col]![k]!;
      }
    }
  }

  const x = new Array<number>(d).fill(0);
  for (let row = d - 1; row >= 0; row--) {
    let sum = a[row]![d]!;
    for (let col = row + 1; col < d; col++) {
      sum -= a[row]![col]! * x[col]!;
    }
    x[row] = sum / a[row]![row]!;
    if (!Number.isFinite(x[row])) return null;
  }
  return x;
}

function fitL2LogisticRegression(
  zMatrix: readonly number[][],
  labels: readonly number[],
  sampleWeights: readonly number[],
  options: { l2Lambda: number; learningRate: number; maxIterations: number; convergenceTol: number },
): { weights: number[]; bias: number; iterations: number } {
  const dim = FEATURE_COUNT + 1;
  const params = new Array<number>(dim).fill(0);
  const totalW = Math.max(
    1e-12,
    sampleWeights.reduce((acc, w) => acc + w, 0),
  );

  // Initialize bias to log-odds of weighted positive rate
  let posW = 0;
  for (let n = 0; n < labels.length; n++) {
    posW += sampleWeights[n]! * labels[n]!;
  }
  const p0 = Math.max(1e-4, Math.min(1 - 1e-4, posW / totalW));
  params[FEATURE_COUNT] = Math.log(p0 / (1 - p0));

  let iterations = 0;
  for (let iter = 0; iter < options.maxIterations; iter++) {
    iterations = iter + 1;
    const grad = new Array<number>(dim).fill(0);
    const hess: number[][] = Array.from({ length: dim }, () => new Array<number>(dim).fill(0));

    for (let n = 0; n < zMatrix.length; n++) {
      const row = zMatrix[n]!;
      const w = sampleWeights[n]! / totalW;
      let eta = params[FEATURE_COUNT]!;
      for (let j = 0; j < FEATURE_COUNT; j++) {
        eta += params[j]! * row[j]!;
      }
      const p = sigmoid(eta);
      const diff = (p - labels[n]!) * w;
      const curvature = Math.max(1e-9, p * (1 - p)) * w;

      for (let j = 0; j < FEATURE_COUNT; j++) {
        const zj = row[j]!;
        grad[j] = grad[j]! + diff * zj;
        const hRow = hess[j]!;
        for (let k = j; k < FEATURE_COUNT; k++) {
          hRow[k] = hRow[k]! + curvature * zj * row[k]!;
        }
        hRow[FEATURE_COUNT] = hRow[FEATURE_COUNT]! + curvature * zj;
      }
      grad[FEATURE_COUNT] = grad[FEATURE_COUNT]! + diff;
      hess[FEATURE_COUNT]![FEATURE_COUNT] = hess[FEATURE_COUNT]![FEATURE_COUNT]! + curvature;
    }

    // Symmetrize Hessian & add L2 regularization on weights (never on bias, tiny ridge 1e-8 for stability)
    for (let j = 0; j < FEATURE_COUNT; j++) {
      grad[j] = grad[j]! + options.l2Lambda * params[j]!;
      hess[j]![j] = hess[j]![j]! + options.l2Lambda;
      for (let k = j + 1; k < dim; k++) {
        hess[k]![j] = hess[j]![k]!;
      }
    }
    hess[FEATURE_COUNT]![FEATURE_COUNT] = hess[FEATURE_COUNT]![FEATURE_COUNT]! + 1e-8;

    const gradInfNorm = grad.reduce((mx, v) => Math.max(mx, Math.abs(v)), 0);
    if (gradInfNorm < options.convergenceTol) {
      break;
    }

    // Compute Newton direction d = -H^{-1} g; fallback to steepest descent if needed
    const negGrad = grad.map((v) => -v);
    let direction = solveLinearSystem(hess, negGrad);
    let directionalDeriv = 0;
    if (direction) {
      for (let j = 0; j < dim; j++) directionalDeriv += grad[j]! * direction[j]!;
    }
    if (!direction || !Number.isFinite(directionalDeriv) || directionalDeriv >= 0) {
      direction = negGrad;
      directionalDeriv = 0;
      for (let j = 0; j < dim; j++) directionalDeriv += grad[j]! * direction[j]!;
    }

    // Backtracking Armijo line search
    const currentLoss = logisticObjective(zMatrix, labels, sampleWeights, params, options.l2Lambda);
    let step = direction === negGrad ? options.learningRate : 1.0;
    let accepted = false;
    for (let ls = 0; ls < 30; ls++) {
      const trial = params.map((v, j) => v + step * direction[j]!);
      const trialLoss = logisticObjective(zMatrix, labels, sampleWeights, trial, options.l2Lambda);
      if (trialLoss <= currentLoss + 1e-4 * step * directionalDeriv) {
        for (let j = 0; j < dim; j++) params[j] = trial[j]!;
        accepted = true;
        break;
      }
      step *= 0.5;
    }
    if (!accepted) break;
  }

  return {
    weights: params.slice(0, FEATURE_COUNT),
    bias: params[FEATURE_COUNT]!,
    iterations,
  };
}

function fitTemperatureScaling(
  logits: readonly number[],
  labels: readonly number[],
  sampleWeights: readonly number[],
): number {
  const totalW = Math.max(
    1e-12,
    sampleWeights.reduce((acc, w) => acc + w, 0),
  );
  const evalNll = (temp: number): number => {
    let loss = 0;
    for (let i = 0; i < logits.length; i++) {
      const scaled = logits[i]! / temp;
      const log1pExp = scaled > 0 ? scaled + Math.log1p(Math.exp(-scaled)) : Math.log1p(Math.exp(scaled));
      loss += sampleWeights[i]! * (log1pExp - labels[i]! * scaled);
    }
    return loss / totalW;
  };

  // Golden-section search over [0.25, 5.0]
  let low = 0.25;
  let high = 5.0;
  const phi = (Math.sqrt(5) - 1) / 2;
  let c = high - phi * (high - low);
  let d = low + phi * (high - low);
  let fc = evalNll(c);
  let fd = evalNll(d);

  for (let i = 0; i < 60; i++) {
    if (fc < fd) {
      high = d;
      d = c;
      fd = fc;
      c = high - phi * (high - low);
      fc = evalNll(c);
    } else {
      low = c;
      c = d;
      fc = fd;
      d = low + phi * (high - low);
      fd = evalNll(d);
    }
  }
  return Math.round(((low + high) / 2) * 100_000) / 100_000;
}

function computeOutOfFoldMetrics(
  samples: readonly ReplanTrainingSample[],
  oofProbs: readonly number[],
  folds: number,
): ReplanRankerMetrics {
  let totalW = 0;
  let weightedLogLoss = 0;
  let weightedBrier = 0;
  let positiveCount = 0;

  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]!;
    const p = Math.max(PROB_EPS, Math.min(1 - PROB_EPS, oofProbs[i]!));
    const y = s.label;
    const w = s.weight;
    totalW += w;
    weightedLogLoss += w * -(y * Math.log(p) + (1 - y) * Math.log(1 - p));
    weightedBrier += w * (p - y) * (p - y);
    if (y === 1) positiveCount += 1;
  }

  // Group-level ranking metrics (NDCG@3 and Top-1 Accuracy per scenario)
  const byScenario = new Map<string, Array<{ sample: ReplanTrainingSample; prob: number }>>();
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]!;
    const list = byScenario.get(s.scenarioId) ?? [];
    list.push({ sample: s, prob: oofProbs[i]! });
    byScenario.set(s.scenarioId, list);
  }

  let ndcgSum = 0;
  let top1Hits = 0;
  let evaluatedScenarios = 0;

  for (const entries of byScenario.values()) {
    const totalPos = entries.reduce((acc, e) => acc + e.sample.label, 0);
    if (totalPos === 0 || entries.length < 2) continue;
    evaluatedScenarios += 1;

    const ranked = [...entries].sort((a, b) => {
      const aFeas = a.sample.features.hard_error_count === 0 ? 1 : 0;
      const bFeas = b.sample.features.hard_error_count === 0 ? 1 : 0;
      if (bFeas !== aFeas) return bFeas - aFeas;
      if (b.prob !== a.prob) return b.prob - a.prob;
      return a.sample.termsDigest.localeCompare(b.sample.termsDigest, 'en');
    });

    if (ranked[0]!.sample.label === 1) {
      top1Hits += 1;
    }

    const k = Math.min(3, ranked.length);
    let dcg = 0;
    for (let idx = 0; idx < k; idx++) {
      dcg += ranked[idx]!.sample.label / Math.log2(idx + 2);
    }
    let idcg = 0;
    const idealPos = Math.min(k, totalPos);
    for (let idx = 0; idx < idealPos; idx++) {
      idcg += 1 / Math.log2(idx + 2);
    }
    ndcgSum += idcg > 0 ? dcg / idcg : 0;
  }

  const denomW = Math.max(totalW, 1e-12);
  const round6 = (v: number) => Math.round(v * 1_000_000) / 1_000_000;

  return {
    logLoss: round6(weightedLogLoss / denomW),
    brierScore: round6(weightedBrier / denomW),
    ndcgAt3: round6(evaluatedScenarios > 0 ? ndcgSum / evaluatedScenarios : 0),
    top1Accuracy: round6(evaluatedScenarios > 0 ? top1Hits / evaluatedScenarios : 0),
    sampleCount: samples.length,
    scenarioCount: byScenario.size,
    positiveRate: round6(positiveCount / Math.max(1, samples.length)),
    folds,
  };
}

/**
 * Trains a calibrated L2 regularized logistic regression ranker with 5-fold group-aware CV
 * (grouped by `scenarioId` for zero cross-fold leakage) and post-hoc temperature scaling,
 * emitting a verified immutable ReplanRankerArtifact with deterministic SHA-256 digest.
 */
export function trainReplanRankerModel(
  samples: readonly ReplanTrainingSample[],
  options: TrainReplanRankerOptions = {},
): ReplanRankerArtifact {
  if (samples.length < 20) {
    throw new InvalidInput(`Training requires at least 20 samples; received ${samples.length}`);
  }

  const modelName = options.modelName ?? DEFAULT_REPLAN_MODEL_NAME;
  const modelVersion = options.modelVersion ?? '1.0.0';
  const l2Lambda = options.l2Lambda ?? 0.1;
  const learningRate = options.learningRate ?? 0.25;
  const maxIterations = options.maxIterations ?? 200;
  const convergenceTol = options.convergenceTol ?? 1e-8;
  const requestedFolds = options.cvFolds ?? 5;
  const seed = options.seed ?? 42;
  const outcomeWeight = options.outcomeWeight ?? 3.0;
  const trainedAt = options.trainedAt ?? '2026-12-09T00:00:00.000Z';

  if (l2Lambda <= 0 || !Number.isFinite(l2Lambda)) {
    throw new InvalidInput('l2Lambda must be a positive finite number');
  }

  const uniqueScenarios = [...new Set(samples.map((s) => s.scenarioId))].sort((a, b) => a.localeCompare(b, 'en'));
  const cvFolds = Math.min(requestedFolds, uniqueScenarios.length);
  if (cvFolds < 2) {
    throw new InvalidInput('Training requires at least 2 distinct scenarios for group cross-validation');
  }

  // Deterministic Fisher-Yates shuffle of scenarios for group-aware K-fold assignment
  const rng = createSeededRng(seed);
  const shuffledScenarios = [...uniqueScenarios];
  for (let i = shuffledScenarios.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = shuffledScenarios[i]!;
    shuffledScenarios[i] = shuffledScenarios[j]!;
    shuffledScenarios[j] = tmp;
  }

  const scenarioFold = new Map<string, number>();
  for (let i = 0; i < shuffledScenarios.length; i++) {
    scenarioFold.set(shuffledScenarios[i]!, i % cvFolds);
  }

  const rawMatrix = samples.map((s) => featureVectorToArray(s.features));
  const labels = samples.map((s) => s.label);
  const weights = samples.map((s) => {
    if (!Number.isFinite(s.weight) || s.weight <= 0) {
      throw new InvalidInput(`Invalid sample weight ${s.weight} for scenario '${s.scenarioId}'`);
    }
    return s.weight;
  });

  // Out-of-fold predictions with per-fold scaler fit (zero leakage)
  const oofLogits = new Array<number>(samples.length).fill(0);
  for (let fold = 0; fold < cvFolds; fold++) {
    const trainIndices: number[] = [];
    const valIndices: number[] = [];
    for (let i = 0; i < samples.length; i++) {
      if (scenarioFold.get(samples[i]!.scenarioId) === fold) {
        valIndices.push(i);
      } else {
        trainIndices.push(i);
      }
    }

    const trainX = trainIndices.map((i) => rawMatrix[i]!);
    const trainY = trainIndices.map((i) => labels[i]!);
    const trainW = trainIndices.map((i) => weights[i]!);
    const foldScaler = fitScaler(trainX, trainW);
    const trainZ = standardizeMatrix(trainX, foldScaler);
    const foldModel = fitL2LogisticRegression(trainZ, trainY, trainW, {
      l2Lambda,
      learningRate,
      maxIterations,
      convergenceTol,
    });

    for (const idx of valIndices) {
      const row = rawMatrix[idx]!;
      let eta = foldModel.bias;
      for (let j = 0; j < FEATURE_COUNT; j++) {
        const zVal = (row[j]! - foldScaler.mean[j]!) / Math.max(foldScaler.std[j]!, STD_FLOOR);
        eta += foldModel.weights[j]! * zVal;
      }
      oofLogits[idx] = eta;
    }
  }

  // Calibrate temperature on out-of-fold logits
  const temperature = fitTemperatureScaling(oofLogits, labels, weights);
  const oofProbs = oofLogits.map((eta) => sigmoid(eta / temperature));
  const metrics = computeOutOfFoldMetrics(samples, oofProbs, cvFolds);

  // Fit final model on 100% of samples
  const finalScaler = fitScaler(rawMatrix, weights);
  const finalZ = standardizeMatrix(rawMatrix, finalScaler);
  const finalModel = fitL2LogisticRegression(finalZ, labels, weights, {
    l2Lambda,
    learningRate,
    maxIterations,
    convergenceTol,
  });

  const round8 = (v: number) => Math.round(v * 100_000_000) / 100_000_000;
  const outcomeSamplesIncluded = samples.filter((s) => s.isOutcome === true).length;
  const datasetDigest = digest({
    version: 1,
    sampleCount: samples.length,
    outcomeSamplesIncluded,
    rows: samples.map((s) => [s.scenarioId, s.strategyKind, s.termsDigest, s.label, s.weight, s.features]),
  });

  const body: ReplanRankerArtifactBody = {
    schemaVersion: REPLAN_ARTIFACT_SCHEMA_VERSION,
    modelName,
    modelVersion,
    algorithm: 'l2_logistic_regression_temp_scaled',
    featureNames: [...REPLAN_FEATURE_NAMES],
    featureSpecDigest: REPLAN_FEATURE_SPEC_DIGEST,
    scaler: {
      mean: finalScaler.mean.map(round8),
      std: finalScaler.std.map((v) => Math.max(STD_FLOOR, round8(v))),
    },
    weights: finalModel.weights.map(round8),
    bias: round8(finalModel.bias),
    temperature,
    hyperparameters: {
      l2Lambda,
      learningRate,
      maxIterations,
      convergenceTol,
      cvFolds,
      seed,
      outcomeWeight,
    },
    datasetDigest,
    trainedAt,
    trainingSamples: samples.length,
    outcomeSamplesIncluded,
    metrics,
  };

  const artifactDigest = computeArtifactDigest(body);
  return verifyArtifactIntegrity({ ...body, artifactDigest }, artifactDigest);
}

/**
 * Merges real logged `ml_prediction_outcomes` / `record_compute_outcome` records into
 * base training samples for closed-loop incremental retraining (e.g., v1.0.0 -> v1.1.0).
 * Rejects malformed records or missing feature vectors fail-closed; deduplicates by `idempotencyKey`/`outcomeId`.
 */
export function mergeOutcomesIntoTrainingSamples(
  baseSamples: readonly ReplanTrainingSample[],
  rawOutcomes: readonly unknown[],
  outcomeWeight = 3.0,
): {
  samples: ReplanTrainingSample[];
  outcomeSamplesAdded: number;
  outcomeScenariosAdded: number;
  deduplicatedCount: number;
} {
  if (!Number.isFinite(outcomeWeight) || outcomeWeight <= 0) {
    throw new InvalidInput('outcomeWeight must be a positive finite number');
  }

  const merged: ReplanTrainingSample[] = [...baseSamples];
  const seenDedupKeys = new Set<string>();
  let outcomeSamplesAdded = 0;
  let outcomeScenariosAdded = 0;
  let deduplicatedCount = 0;

  for (let idx = 0; idx < rawOutcomes.length; idx++) {
    const parsed = replanOutcomeSampleSchema.safeParse(rawOutcomes[idx]);
    if (!parsed.success) {
      throw new InvalidInput(
        `Malformed outcome record at index ${idx}: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
      );
    }
    const outcome = parsed.data;
    const dedupKey = outcome.idempotencyKey ?? outcome.outcomeId;
    if (dedupKey) {
      if (seenDedupKeys.has(dedupKey)) {
        deduplicatedCount += 1;
        continue;
      }
      seenDedupKeys.add(dedupKey);
    }

    const scenarioId =
      outcome.scenarioId ??
      (outcome.invocationId
        ? `outcome-inv-${outcome.invocationId}`
        : `outcome-${outcome.tripId}-${dedupKey ?? digest([idx, outcome.tripId, outcome.outcomeType, outcome.candidates]).slice(0, 12)}`);

    const matchesChosen = (cand: ReplanOutcomeSample['candidates'][number]): boolean => {
      if (outcome.chosenTermsDigest) {
        if (!cand.termsDigest || !timingSafeHexEquals(cand.termsDigest, outcome.chosenTermsDigest)) {
          return false;
        }
        return outcome.chosenStrategyKind ? cand.strategyKind === outcome.chosenStrategyKind : true;
      }
      if (outcome.chosenStrategyKind) {
        return cand.strategyKind === outcome.chosenStrategyKind;
      }
      return false;
    };

    const sortedByRank = [...outcome.candidates].sort((a, b) => (a.rank ?? 999) - (b.rank ?? 999));

    if (outcome.outcomeType === 'adopted_rank_1' || outcome.outcomeType === 'adopted_lower_rank') {
      let chosenIndex = sortedByRank.findIndex(matchesChosen);
      if (
        chosenIndex < 0 &&
        outcome.outcomeType === 'adopted_rank_1' &&
        !outcome.chosenTermsDigest &&
        !outcome.chosenStrategyKind
      ) {
        chosenIndex = 0;
      }
      if (chosenIndex < 0) {
        throw new InvalidInput(
          `Outcome record at index ${idx} (${outcome.outcomeType}) did not match any candidate via chosenStrategyKind/chosenTermsDigest`,
        );
      }
      const weight = outcome.outcomeType === 'adopted_lower_rank' ? outcomeWeight * 1.25 : outcomeWeight;
      outcomeScenariosAdded += 1;
      for (let c = 0; c < sortedByRank.length; c++) {
        const cand = sortedByRank[c]!;
        merged.push({
          scenarioId,
          strategyKind: cand.strategyKind,
          termsDigest: cand.termsDigest ?? digest([scenarioId, cand.strategyKind, cand.features]),
          features: cand.features,
          label: c === chosenIndex ? 1 : 0,
          weight,
          isOutcome: true,
        });
        outcomeSamplesAdded += 1;
      }
    } else if (outcome.outcomeType === 'overridden_via_upsert') {
      const chosenIndex = sortedByRank.findIndex(matchesChosen);
      outcomeScenariosAdded += 1;
      if (chosenIndex >= 0) {
        for (let c = 0; c < sortedByRank.length; c++) {
          const cand = sortedByRank[c]!;
          merged.push({
            scenarioId,
            strategyKind: cand.strategyKind,
            termsDigest: cand.termsDigest ?? digest([scenarioId, cand.strategyKind, cand.features]),
            features: cand.features,
            label: c === chosenIndex ? 1 : 0,
            weight: outcomeWeight,
            isOutcome: true,
          });
          outcomeSamplesAdded += 1;
        }
      } else {
        // Explicit negative feedback on rejected top recommendation when user manually edited via UpsertTripLeg
        const rejectedTop = sortedByRank[0]!;
        merged.push({
          scenarioId,
          strategyKind: rejectedTop.strategyKind,
          termsDigest: rejectedTop.termsDigest ?? digest([scenarioId, rejectedTop.strategyKind, rejectedTop.features]),
          features: rejectedTop.features,
          label: 0,
          weight: outcomeWeight,
          isOutcome: true,
        });
        outcomeSamplesAdded += 1;
      }
    } else if (outcome.outcomeType === 'trip_canceled') {
      const top = sortedByRank[0]!;
      outcomeScenariosAdded += 1;
      merged.push({
        scenarioId,
        strategyKind: top.strategyKind,
        termsDigest: top.termsDigest ?? digest([scenarioId, top.strategyKind, top.features]),
        features: top.features,
        label: 0,
        weight: outcomeWeight * 0.5,
        isOutcome: true,
      });
      outcomeSamplesAdded += 1;
    }
  }

  return {
    samples: merged,
    outcomeSamplesAdded,
    outcomeScenariosAdded,
    deduplicatedCount,
  };
}

/**
 * Computes the Euclidean L2 norm between the weight vectors of two immutable ReplanRankerArtifact versions.
 */
export function computeWeightDeltaL2(
  left: Pick<ReplanRankerArtifact, 'weights'>,
  right: Pick<ReplanRankerArtifact, 'weights'>,
): number {
  let sumSq = 0;
  for (let i = 0; i < FEATURE_COUNT; i++) {
    const diff = (right.weights[i] ?? 0) - (left.weights[i] ?? 0);
    sumSq += diff * diff;
  }
  return Math.round(Math.sqrt(sumSq) * 1_000_000) / 1_000_000;
}

const CHOICE_OUTCOME_LABELS = new Set<string>(replanOutcomeTypeSchema.options);
const POST_TRIP_OUTCOME_LABELS = new Set<string>([
  'replan_succeeded_on_time',
  'replan_succeeded_late',
  'replan_failed',
]);

/**
 * Converts persisted Foundry `ml_prediction_outcomes` (`PredictionOutcomeRecord`) rows
 * — as well as direct `ReplanOutcomeSample` objects — into validated `ReplanOutcomeSample[]`
 * ready for `mergeOutcomesIntoTrainingSamples`.
 * Non-ranking post-trip outcome labels (such as `replan_succeeded_on_time`) are skipped cleanly;
 * malformed or unrecognized records fail closed with `InvalidInput`.
 */
export function convertFoundryOutcomesToReplanSamples(rawRecords: readonly unknown[]): {
  samples: ReplanOutcomeSample[];
  skippedNonChoiceCount: number;
} {
  const samples: ReplanOutcomeSample[] = [];
  let skippedNonChoiceCount = 0;

  for (let idx = 0; idx < rawRecords.length; idx++) {
    const raw = rawRecords[idx];
    const direct = replanOutcomeSampleSchema.safeParse(raw);
    if (direct.success) {
      samples.push(direct.data);
      continue;
    }

    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new InvalidInput(`Malformed Foundry outcome record at index ${idx}: expected JSON object`);
    }
    const rec = raw as Record<string, unknown>;
    const outcomeLabel = typeof rec.outcomeLabel === 'string' ? rec.outcomeLabel.trim() : '';
    if (POST_TRIP_OUTCOME_LABELS.has(outcomeLabel)) {
      skippedNonChoiceCount += 1;
      continue;
    }
    if (!CHOICE_OUTCOME_LABELS.has(outcomeLabel)) {
      throw new InvalidInput(
        `Malformed outcome record at index ${idx}: unrecognized outcomeLabel '${outcomeLabel || '(missing)'}'`,
      );
    }

    const predictedResult =
      rec.predictedResult && typeof rec.predictedResult === 'object' && !Array.isArray(rec.predictedResult)
        ? (rec.predictedResult as Record<string, unknown>)
        : null;
    const rawRanked = predictedResult && Array.isArray(predictedResult.rankedCandidates)
      ? predictedResult.rankedCandidates
      : null;
    if (!rawRanked || rawRanked.length === 0) {
      throw new InvalidInput(
        `Foundry outcome record at index ${idx} (${outcomeLabel}) is missing predictedResult.rankedCandidates`,
      );
    }

    const actualValue =
      rec.actualValue && typeof rec.actualValue === 'object' && !Array.isArray(rec.actualValue)
        ? (rec.actualValue as Record<string, unknown>)
        : {};
    const tripId =
      (typeof actualValue.tripId === 'string' && actualValue.tripId.trim()) ||
      (typeof rec.linkedObjectId === 'string' && rec.linkedObjectId.trim()) ||
      '';
    if (!tripId) {
      throw new InvalidInput(`Foundry outcome record at index ${idx} is missing tripId / linkedObjectId`);
    }

    const candidates = rawRanked.map((entry) => {
      const item = entry as Record<string, unknown>;
      return {
        strategyKind: item.strategyKind,
        ...(typeof item.termsDigest === 'string' ? { termsDigest: item.termsDigest } : {}),
        features: item.features,
        ...(typeof item.rank === 'number' ? { rank: item.rank } : {}),
      };
    });

    const chosenStrategyKind =
      typeof actualValue.strategyKind === 'string'
        ? actualValue.strategyKind
        : typeof actualValue.chosenStrategyKind === 'string'
          ? actualValue.chosenStrategyKind
          : undefined;
    const chosenTermsDigest =
      typeof actualValue.termsDigest === 'string'
        ? actualValue.termsDigest
        : typeof actualValue.chosenTermsDigest === 'string'
          ? actualValue.chosenTermsDigest
          : undefined;

    const converted = replanOutcomeSampleSchema.parse({
      ...(typeof rec.id === 'string' ? { outcomeId: rec.id } : {}),
      ...(typeof rec.idempotencyKey === 'string' ? { idempotencyKey: rec.idempotencyKey } : {}),
      ...(typeof rec.invocationId === 'string' ? { invocationId: rec.invocationId } : {}),
      tripId,
      outcomeType: outcomeLabel,
      ...(chosenStrategyKind ? { chosenStrategyKind } : {}),
      ...(chosenTermsDigest ? { chosenTermsDigest } : {}),
      candidates,
      ...(typeof rec.observedAt === 'string' ? { recordedAt: rec.observedAt } : {}),
    });
    samples.push(converted);
  }

  return { samples, skippedNonChoiceCount };
}
