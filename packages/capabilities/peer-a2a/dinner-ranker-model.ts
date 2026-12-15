import { createHash } from 'node:crypto';
import { z } from 'zod';
import { InvalidInput, digest } from '../../core/identity.js';
import { isoTimestamp, sha256Digest, trimmedText } from '../../ontology/primitives.js';
import {
  ArtifactIntegrityError,
  canonicalizeJson,
  timingSafeHexEquals,
} from '../scheduling/multi-leg-replan-model.js';
import {
  generateDinnerProposalCandidates,
  haversineKm,
  type CandidateTimeSlot,
  type GeneratedDinnerProposalCandidate,
  type MergedDietaryAndBudget,
  type SolveDinnerProposalsInput,
  type SolverParticipantInput,
} from './solver.js';
import type { FreeWindow, VenueCandidate } from './types.js';

export const DEFAULT_PEER_DINNER_ENDPOINT_NAME = 'eigos-peer-dinner-ranker';
export const DEFAULT_PEER_DINNER_MODEL_NAME = 'eigos-peer-dinner-ranker';
export const PEER_DINNER_ARTIFACT_SCHEMA_VERSION = 'eigos-peer-dinner-ranker-v1';

/**
 * Strictly 10 anonymized aggregate features for cross-user Peer A2A dinner ranking.
 * Contains ZERO raw participant `freeWindows`, `approxArea`, `dietaryPrefs`, `allergies`,
 * `ownerAccountId`, `handle`, 2-party midpoints, or per-participant distances.
 */
export const PEER_DINNER_FEATURE_NAMES = [
  'overlap_participant_ratio',
  'mean_commute_km',
  'max_commute_km',
  'commute_fairness_std',
  'dietary_match_ratio',
  'allergy_conflict_count',
  'budget_fit_score',
  'venue_rating_norm',
  'venue_review_volume_log',
  'time_slot_prime_score',
] as const;

export type PeerDinnerFeatureName = (typeof PEER_DINNER_FEATURE_NAMES)[number];

export const PEER_DINNER_FEATURE_SPEC_DIGEST = digest({
  version: 1,
  model: 'peer-dinner-ranker',
  features: [...PEER_DINNER_FEATURE_NAMES],
});

const FEATURE_COUNT = PEER_DINNER_FEATURE_NAMES.length;
const STD_FLOOR = 1e-6;
const PROB_EPS = 1e-12;

export const peerDinnerFeatureVectorSchema = z.strictObject({
  overlap_participant_ratio: z.number().finite(),
  mean_commute_km: z.number().finite(),
  max_commute_km: z.number().finite(),
  commute_fairness_std: z.number().finite(),
  dietary_match_ratio: z.number().finite(),
  allergy_conflict_count: z.number().finite(),
  budget_fit_score: z.number().finite(),
  venue_rating_norm: z.number().finite(),
  venue_review_volume_log: z.number().finite(),
  time_slot_prime_score: z.number().finite(),
});
export type PeerDinnerFeatureVector = z.infer<typeof peerDinnerFeatureVectorSchema>;

export const peerDinnerContributorSchema = z.strictObject({
  feature: z.enum(PEER_DINNER_FEATURE_NAMES),
  rawValue: z.number().finite(),
  contribution: z.number().finite(),
  direction: z.enum(['positive', 'negative']),
});
export type PeerDinnerContributor = z.infer<typeof peerDinnerContributorSchema>;

export const peerDinnerRankerMetricsSchema = z.strictObject({
  logLoss: z.number().nonnegative().finite(),
  brierScore: z.number().nonnegative().finite(),
  ndcgAt3: z.number().min(0).max(1).finite(),
  top1Accuracy: z.number().min(0).max(1).finite(),
  sampleCount: z.number().int().positive(),
  scenarioCount: z.number().int().positive(),
  positiveRate: z.number().min(0).max(1).finite(),
  folds: z.number().int().min(2).max(20),
});
export type PeerDinnerRankerMetrics = z.infer<typeof peerDinnerRankerMetricsSchema>;

export const peerDinnerRankerHyperparametersSchema = z.strictObject({
  l2Lambda: z.number().positive().finite(),
  learningRate: z.number().positive().finite(),
  maxIterations: z.number().int().positive(),
  convergenceTol: z.number().positive().finite(),
  cvFolds: z.number().int().min(2).max(20),
  seed: z.number().int(),
  outcomeWeight: z.number().positive().finite(),
});
export type PeerDinnerRankerHyperparameters = z.infer<typeof peerDinnerRankerHyperparametersSchema>;

export const peerDinnerRankerArtifactBodySchema = z.strictObject({
  schemaVersion: z.literal(PEER_DINNER_ARTIFACT_SCHEMA_VERSION),
  modelName: trimmedText(120),
  modelVersion: trimmedText(64),
  algorithm: z.literal('l2_logistic_regression_temp_scaled'),
  featureNames: z.array(z.enum(PEER_DINNER_FEATURE_NAMES)).length(FEATURE_COUNT),
  featureSpecDigest: sha256Digest,
  scaler: z.strictObject({
    mean: z.array(z.number().finite()).length(FEATURE_COUNT),
    std: z.array(z.number().positive().finite()).length(FEATURE_COUNT),
  }),
  weights: z.array(z.number().finite()).length(FEATURE_COUNT),
  bias: z.number().finite(),
  temperature: z.number().positive().finite(),
  hyperparameters: peerDinnerRankerHyperparametersSchema,
  datasetDigest: sha256Digest,
  trainedAt: isoTimestamp,
  trainingSamples: z.number().int().positive(),
  outcomeSamplesIncluded: z.number().int().nonnegative(),
  metrics: peerDinnerRankerMetricsSchema,
});
export type PeerDinnerRankerArtifactBody = z.infer<typeof peerDinnerRankerArtifactBodySchema>;

export const peerDinnerRankerArtifactSchema = peerDinnerRankerArtifactBodySchema.extend({
  artifactDigest: sha256Digest,
});
export type PeerDinnerRankerArtifact = z.infer<typeof peerDinnerRankerArtifactSchema>;

/** Strictly anonymized candidate payload sent to `apps/compute-ml` (ZERO PSP!). */
export const peerDinnerScoreCandidateInputSchema = z.strictObject({
  candidateIndex: z.number().int().nonnegative().max(100),
  termsDigest: sha256Digest,
  features: peerDinnerFeatureVectorSchema,
});
export type PeerDinnerScoreCandidateInput = z.infer<typeof peerDinnerScoreCandidateInputSchema>;

/** Strictly anonymized session metadata sent to `apps/compute-ml` (ZERO PSP!). */
export const peerDinnerSessionSummarySchema = z.strictObject({
  sessionId: z.uuid(),
  candidateCount: z.number().int().positive().max(20),
  activeParticipantCount: z.number().int().positive().max(50),
  durationMinutes: z.number().int().min(30).max(360),
});
export type PeerDinnerSessionSummary = z.infer<typeof peerDinnerSessionSummarySchema>;

export const peerDinnerScoreRequestSchema = z.strictObject({
  candidates: z.array(peerDinnerScoreCandidateInputSchema).min(1).max(20),
  invocationId: trimmedText(128).optional(),
  featureSpecDigest: sha256Digest.optional(),
  sessionSummary: peerDinnerSessionSummarySchema.optional(),
});
export type PeerDinnerScoreRequest = z.infer<typeof peerDinnerScoreRequestSchema>;

export const rankedPeerDinnerCandidateSchema = z.strictObject({
  rank: z.number().int().positive(),
  candidateIndex: z.number().int().nonnegative().max(100),
  termsDigest: sha256Digest,
  logit: z.number().finite(),
  calibratedLogit: z.number().finite(),
  predictedConsensusProbability: z.number().min(0).max(1).finite(),
  fairnessRiskScore: z.number().min(0).max(1).finite(),
  contributors: z.array(peerDinnerContributorSchema).min(1).max(4),
  features: peerDinnerFeatureVectorSchema,
});
export type RankedPeerDinnerCandidate = z.infer<typeof rankedPeerDinnerCandidateSchema>;

export const peerDinnerScoreResponseSchema = z.strictObject({
  modelName: trimmedText(120),
  modelVersion: trimmedText(64),
  modelArtifactDigest: sha256Digest,
  featureSpecDigest: sha256Digest,
  invocationId: trimmedText(128).nullable(),
  rankedCandidates: z.array(rankedPeerDinnerCandidateSchema).min(1).max(20),
  topCandidateIndex: z.number().int().nonnegative().max(100),
  topTermsDigest: sha256Digest,
  latencyMs: z.number().nonnegative().finite(),
});
export type PeerDinnerScoreResponse = z.infer<typeof peerDinnerScoreResponseSchema>;

export const peerDinnerOutcomeTypeSchema = z.enum([
  'consensus_rank_1',
  'consensus_lower_rank',
  'proposal_invalidated_by_response',
  'session_canceled',
  'session_expired',
]);
export type PeerDinnerOutcomeType = z.infer<typeof peerDinnerOutcomeTypeSchema>;

export const peerDinnerOutcomeSampleSchema = z.strictObject({
  outcomeId: trimmedText(128).optional(),
  idempotencyKey: trimmedText(128).optional(),
  invocationId: trimmedText(128).optional(),
  sessionId: trimmedText(128),
  scenarioId: trimmedText(128).optional(),
  outcomeType: peerDinnerOutcomeTypeSchema,
  chosenTermsDigest: sha256Digest.optional(),
  chosenCandidateIndex: z.number().int().nonnegative().max(100).optional(),
  candidates: z
    .array(
      z.strictObject({
        candidateIndex: z.number().int().nonnegative().max(100),
        termsDigest: sha256Digest.optional(),
        features: peerDinnerFeatureVectorSchema,
        rank: z.number().int().positive().optional(),
      }),
    )
    .min(1)
    .max(20),
  recordedAt: isoTimestamp.optional(),
});
export type PeerDinnerOutcomeSample = z.infer<typeof peerDinnerOutcomeSampleSchema>;

export interface PeerDinnerTrainingSample {
  /** Invocation-level scenario key for per-invocation ranking evaluation metrics (NDCG@3, top-1 accuracy). */
  scenarioId: string;
  /**
   * Optional session-level group key for leak-free grouped K-fold CV
   * (e.g. `outcome-session-${sessionId}`). Falls back to `scenarioId` when omitted.
   */
  cvGroupId?: string;
  candidateIndex: number;
  termsDigest: string;
  features: PeerDinnerFeatureVector;
  label: 0 | 1;
  weight: number;
  isOutcome?: boolean;
}

export interface TrainPeerDinnerRankerOptions {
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

export interface PeerDinnerCandidateWithFeatures extends GeneratedDinnerProposalCandidate {
  features: PeerDinnerFeatureVector;
}

// ============================================================================
// Pure Anonymized 10-Feature Extraction (Runs Strictly Inside PEER_SOLVER_ACTOR)
// ============================================================================

function normalizeToken(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase();
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function roundN(v: number, digits: number): number {
  const scale = 10 ** digits;
  return Math.round(v * scale) / scale;
}

function countAllergyConflicts(venue: VenueCandidate, hardExclusions: readonly string[]): number {
  if (hardExclusions.length === 0) return 0;
  const haystack = [
    venue.name,
    ...(venue.allergens ?? []),
    ...(venue.cuisines ?? []),
    ...(venue.tags ?? []),
  ].map(normalizeToken);

  let conflicts = 0;
  for (const exclusion of hardExclusions) {
    if (haystack.some((token) => token === exclusion || token.includes(exclusion))) {
      conflicts += 1;
    }
  }
  return conflicts;
}

function computeBudgetFitScore(
  estimatedPerPersonMinor: number,
  effectiveBudgetMaxMinor: number | undefined,
  sessionBudgetMinMinor: number | null | undefined,
): number {
  const price = Math.max(0, estimatedPerPersonMinor);
  const maxB =
    typeof effectiveBudgetMaxMinor === 'number' && effectiveBudgetMaxMinor > 0
      ? effectiveBudgetMaxMinor
      : undefined;
  const minB =
    typeof sessionBudgetMinMinor === 'number' && sessionBudgetMinMinor > 0
      ? sessionBudgetMinMinor
      : undefined;

  if (maxB !== undefined) {
    if (price > maxB) {
      const overshootRatio = (price - maxB) / maxB;
      return roundN(clamp(0.25 * Math.exp(-2.5 * overshootRatio), 0, 0.25), 4);
    }
    if (minB !== undefined && price < minB) {
      return roundN(clamp(0.7 + 0.3 * (price / minB), 0.7, 1), 4);
    }
    const ratio = price / maxB;
    if (ratio <= 0.8) {
      return 1;
    }
    return roundN(clamp(1 - 0.25 * ((ratio - 0.8) / 0.2), 0.75, 1), 4);
  }
  if (minB !== undefined) {
    if (price >= minB && price <= minB * 1.5) return 0.9;
    if (price < minB) return roundN(clamp(0.7 + 0.2 * (price / minB), 0.7, 0.9), 4);
    return roundN(clamp(0.9 * Math.exp(-0.4 * ((price - minB * 1.5) / minB)), 0.3, 0.9), 4);
  }
  return 0.75;
}

function computeLocalHourFloat(epochMs: number, timeZone: string): number {
  const date = new Date(epochMs);
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date);
    const hourStr = parts.find((p) => p.type === 'hour')?.value;
    const minStr = parts.find((p) => p.type === 'minute')?.value;
    const hour = Number(hourStr);
    const minute = Number(minStr);
    if (Number.isFinite(hour) && Number.isFinite(minute)) {
      return (hour % 24) + minute / 60;
    }
  } catch {
    // Fallback to UTC when timezone identifier is unrecognized
  }
  return date.getUTCHours() + date.getUTCMinutes() / 60;
}

function computeTimeSlotPrimeScore(slot: CandidateTimeSlot): number {
  const localHour = computeLocalHourFloat(slot.startMs, slot.timeZone);
  let base: number;
  if (localHour >= 18.0 && localHour <= 19.75) {
    base = 0.92;
  } else if ((localHour >= 17.5 && localHour < 18.0) || (localHour > 19.75 && localHour <= 20.5)) {
    base = 0.82;
  } else if (localHour >= 11.5 && localHour <= 13.5) {
    base = 0.74;
  } else if ((localHour >= 17.0 && localHour < 17.5) || (localHour > 20.5 && localHour <= 21.25)) {
    base = 0.64;
  } else {
    base = 0.42;
  }
  const bufferBonus = 0.08 * clamp(slot.bufferMinutes / 60, 0, 1);
  return roundN(clamp(base + bufferBonus, 0, 1), 4);
}

function defaultProxyReviewCount(venue: VenueCandidate): number {
  if (venue.reviewCount !== undefined && Number.isFinite(venue.reviewCount)) {
    return Math.max(0, venue.reviewCount);
  }
  if (venue.provider === 'midpoint_fallback') return 15;
  if (venue.provider === 'curated_fallback') return 85;
  return 180;
}

/**
 * Extracts strictly 10 finite anonymized aggregate features from unmasked solver inputs.
 * Never returns or retains participant identities, raw windows, coordinates, areas, or dietary strings.
 */
export function extractPeerDinnerFeatures(input: {
  slot: CandidateTimeSlot;
  venue: VenueCandidate;
  activeParticipants: readonly SolverParticipantInput[];
  merged: MergedDietaryAndBudget;
  sessionBudgetMin?: number | null;
}): PeerDinnerFeatureVector {
  const { slot, venue, activeParticipants, merged, sessionBudgetMin } = input;
  const activeCount = Math.max(1, activeParticipants.length);

  // 1. overlap_participant_ratio
  const overlapRatio = roundN(clamp(slot.attendanceCount / activeCount, 0, 1), 4);

  // 2-4. mean_commute_km, max_commute_km, commute_fairness_std (aggregate scalars only!)
  const measuredKm: number[] = [];
  if (venue.lat !== undefined && venue.lng !== undefined) {
    for (const p of activeParticipants) {
      if (p.approxArea?.lat !== undefined && p.approxArea?.lng !== undefined) {
        measuredKm.push(haversineKm(p.approxArea.lat, p.approxArea.lng, venue.lat, venue.lng));
      }
    }
  }
  let meanCommuteKm = 5.0;
  let maxCommuteKm = 5.0;
  let commuteFairnessStd = 0;
  if (measuredKm.length > 0) {
    const sum = measuredKm.reduce((acc, km) => acc + km, 0);
    const mean = sum / measuredKm.length;
    meanCommuteKm = roundN(clamp(mean, 0, 100), 3);
    maxCommuteKm = roundN(clamp(Math.max(...measuredKm), 0, 100), 3);
    if (measuredKm.length >= 2) {
      const variance =
        measuredKm.reduce((acc, km) => acc + (km - mean) ** 2, 0) / measuredKm.length;
      commuteFairnessStd = roundN(clamp(Math.sqrt(variance), 0, 100), 3);
    }
  }

  // 5. dietary_match_ratio
  const venueTokens = [...(venue.cuisines ?? []), ...(venue.tags ?? [])].map(normalizeToken);
  let participantsWithCuisinePrefs = 0;
  let participantsMatched = 0;
  for (const p of activeParticipants) {
    const prefs = (p.dietaryPrefs?.preferredCuisines ?? []).map(normalizeToken).filter(Boolean);
    if (prefs.length === 0) continue;
    participantsWithCuisinePrefs += 1;
    const matched = prefs.some((pref) =>
      venueTokens.some((token) => token === pref || token.includes(pref) || pref.includes(token)),
    );
    if (matched) participantsMatched += 1;
  }
  const dietaryMatchRatio =
    participantsWithCuisinePrefs > 0
      ? roundN(clamp(participantsMatched / participantsWithCuisinePrefs, 0, 1), 4)
      : 0.5;

  // 6. allergy_conflict_count
  const allergyConflictCount = countAllergyConflicts(venue, merged.hardExclusions);

  // 7. budget_fit_score
  const budgetFitScore = computeBudgetFitScore(
    venue.estimatedPerPersonMinor,
    merged.effectiveBudgetMaxMinor,
    sessionBudgetMin,
  );

  // 8. venue_rating_norm
  const venueRatingNorm = roundN(clamp((venue.rating ?? 4.0) / 5.0, 0, 1), 4);

  // 9. venue_review_volume_log
  const reviewCount = defaultProxyReviewCount(venue);
  const venueReviewVolumeLog = roundN(
    clamp(Math.log1p(reviewCount) / Math.log1p(5000), 0, 1.5),
    4,
  );

  // 10. time_slot_prime_score
  const timeSlotPrimeScore = computeTimeSlotPrimeScore(slot);

  return peerDinnerFeatureVectorSchema.parse({
    overlap_participant_ratio: overlapRatio,
    mean_commute_km: meanCommuteKm,
    max_commute_km: maxCommuteKm,
    commute_fairness_std: commuteFairnessStd,
    dietary_match_ratio: dietaryMatchRatio,
    allergy_conflict_count: allergyConflictCount,
    budget_fit_score: budgetFitScore,
    venue_rating_norm: venueRatingNorm,
    venue_review_volume_log: venueReviewVolumeLog,
    time_slot_prime_score: timeSlotPrimeScore,
  });
}

/**
 * Stage 1 helper combining constraint-checked `(time slot × venue)` candidate generation
 * with strictly anonymized 10-feature extraction.
 */
export function generatePeerDinnerCandidatesWithFeatures(
  input: SolveDinnerProposalsInput,
  maxCandidates = 9,
): PeerDinnerCandidateWithFeatures[] {
  const generated = generateDinnerProposalCandidates(input, maxCandidates);
  return generated.map((entry) => ({
    ...entry,
    features: extractPeerDinnerFeatures({
      slot: entry.slot,
      venue: entry.rankedVenue.venue,
      activeParticipants: entry.activeParticipants,
      merged: entry.merged,
      sessionBudgetMin: input.budgetMinorMin,
    }),
  }));
}

// ============================================================================
// Artifact Digest & Fail-Closed Integrity Verification
// ============================================================================

export function computePeerDinnerArtifactDigest(body: PeerDinnerRankerArtifactBody): string {
  return createHash('sha256').update(canonicalizeJson(body)).digest('hex');
}

export function verifyPeerDinnerArtifactIntegrity(
  rawArtifact: unknown,
  expectedDigest?: string,
): PeerDinnerRankerArtifact {
  const parsed = peerDinnerRankerArtifactSchema.safeParse(rawArtifact);
  if (!parsed.success) {
    throw new InvalidInput(
      `Invalid peer dinner ranker artifact schema: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    );
  }
  const artifact = parsed.data;

  for (let i = 0; i < FEATURE_COUNT; i++) {
    if (artifact.featureNames[i] !== PEER_DINNER_FEATURE_NAMES[i]) {
      throw new ArtifactIntegrityError(
        'feature_order_mismatch',
        `Artifact featureNames mismatch at index ${i}: expected '${PEER_DINNER_FEATURE_NAMES[i]}', got '${artifact.featureNames[i]}'`,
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

  if (!timingSafeHexEquals(artifact.featureSpecDigest, PEER_DINNER_FEATURE_SPEC_DIGEST)) {
    throw new ArtifactIntegrityError(
      'feature_spec_digest_mismatch',
      `Artifact featureSpecDigest '${artifact.featureSpecDigest}' does not match runtime '${PEER_DINNER_FEATURE_SPEC_DIGEST}'`,
    );
  }

  const { artifactDigest, ...body } = artifact;
  const computedDigest = computePeerDinnerArtifactDigest(body);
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

// ============================================================================
// Stage 2 Calibrated L2 Logistic Scorer
// ============================================================================

function featureVectorToArray(features: PeerDinnerFeatureVector): number[] {
  const out: number[] = new Array(FEATURE_COUNT);
  for (let i = 0; i < FEATURE_COUNT; i++) {
    const name = PEER_DINNER_FEATURE_NAMES[i]!;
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

function computeFairnessRiskScore(features: PeerDinnerFeatureVector): number {
  const allergyRisk = Math.min(1, Math.max(0, features.allergy_conflict_count) * 0.75);
  const attendanceGapRisk = Math.min(0.65, Math.max(0, 1 - features.overlap_participant_ratio) * 0.85);
  const commuteInequalityRisk = Math.min(0.4, Math.max(0, features.commute_fairness_std) * 0.06);
  const maxCommuteRisk = Math.min(0.35, Math.max(0, features.max_commute_km - 4) * 0.025);
  const budgetStretchRisk = Math.min(0.35, Math.max(0, 1 - features.budget_fit_score) * 0.45);
  const combined =
    1 -
    (1 - allergyRisk) *
      (1 - attendanceGapRisk) *
      (1 - commuteInequalityRisk) *
      (1 - maxCommuteRisk) *
      (1 - budgetStretchRisk);
  const floored = features.allergy_conflict_count > 0 ? Math.max(0.85, combined) : combined;
  return roundN(clamp(floored, 0, 1), 4);
}

/**
 * Scores and ranks anonymized Peer A2A dinner candidates using Z-score standardization,
 * L2 logistic regression, and temperature calibration: `p_consensus(x) = sigmoid((w^T z(x) + b) / T)`.
 * Validates candidate index and termsDigest uniqueness fail-closed.
 */
export function scorePeerDinnerCandidates(
  artifact: PeerDinnerRankerArtifact,
  candidates: readonly PeerDinnerScoreCandidateInput[],
): RankedPeerDinnerCandidate[] {
  const verified = verifyPeerDinnerArtifactIntegrity(artifact);
  if (candidates.length === 0) {
    throw new InvalidInput('At least one peer dinner candidate is required for scoring');
  }

  const seenIndices = new Set<number>();
  const seenDigests = new Set<string>();
  for (const cand of candidates) {
    if (seenIndices.has(cand.candidateIndex)) {
      throw new InvalidInput(`Duplicate candidateIndex ${cand.candidateIndex} in scoring request`);
    }
    if (seenDigests.has(cand.termsDigest)) {
      throw new InvalidInput(`Duplicate termsDigest '${cand.termsDigest}' in scoring request`);
    }
    seenIndices.add(cand.candidateIndex);
    seenDigests.add(cand.termsDigest);
  }

  const scored = candidates.map((candidate) => {
    const rawVec = featureVectorToArray(candidate.features);
    let eta = verified.bias;
    const allContribs: PeerDinnerContributor[] = [];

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
        feature: PEER_DINNER_FEATURE_NAMES[i]!,
        rawValue: x,
        contribution: roundN(contribution, 5),
        direction: contribution >= 0 ? 'positive' : 'negative',
      });
    }

    const calibratedLogit = eta / verified.temperature;
    const prob = sigmoid(calibratedLogit);
    const fairnessRiskScore = computeFairnessRiskScore(candidate.features);
    const topContributors = [...allContribs]
      .sort((a, b) => Math.abs(b.contribution) - Math.abs(a.contribution) || a.feature.localeCompare(b.feature, 'en'))
      .slice(0, 4);

    return {
      rank: 1,
      candidateIndex: candidate.candidateIndex,
      termsDigest: candidate.termsDigest,
      logit: roundN(eta, 5),
      calibratedLogit: roundN(calibratedLogit, 5),
      predictedConsensusProbability: roundN(prob, 6),
      fairnessRiskScore,
      contributors: topContributors,
      features: candidate.features,
    };
  });

  scored.sort((a, b) => {
    const aSafe = a.features.allergy_conflict_count === 0 ? 1 : 0;
    const bSafe = b.features.allergy_conflict_count === 0 ? 1 : 0;
    if (bSafe !== aSafe) return bSafe - aSafe;
    if (b.predictedConsensusProbability !== a.predictedConsensusProbability) {
      return b.predictedConsensusProbability - a.predictedConsensusProbability;
    }
    if (a.fairnessRiskScore !== b.fairnessRiskScore) {
      return a.fairnessRiskScore - b.fairnessRiskScore;
    }
    return a.termsDigest.localeCompare(b.termsDigest, 'en');
  });

  return scored.map((entry, idx) => ({ ...entry, rank: idx + 1 }));
}

// ============================================================================
// Deterministic Seeded Bootstrap Dataset Generator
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

const CITY_GRIDS = [
  { city: 'Shanghai', tz: 'Asia/Shanghai', offset: '+08:00', centerLat: 31.23, centerLng: 121.47 },
  { city: 'Beijing', tz: 'Asia/Shanghai', offset: '+08:00', centerLat: 39.91, centerLng: 116.41 },
  { city: 'Tokyo', tz: 'Asia/Tokyo', offset: '+09:00', centerLat: 35.68, centerLng: 139.76 },
  { city: 'Shenzhen', tz: 'Asia/Shanghai', offset: '+08:00', centerLat: 22.54, centerLng: 114.06 },
  { city: 'Hangzhou', tz: 'Asia/Shanghai', offset: '+08:00', centerLat: 30.27, centerLng: 120.15 },
  { city: 'Chengdu', tz: 'Asia/Shanghai', offset: '+08:00', centerLat: 30.66, centerLng: 104.06 },
] as const;

const CUISINE_POOL = ['Cantonese', 'Japanese', 'Sichuan', 'Shanghainese', 'Italian', 'Yunnan', 'Bistro'] as const;

/**
 * Generates deterministic multi-party dinner coordination scenarios by executing the real
 * Stage 1 `generatePeerDinnerCandidatesWithFeatures` pipeline so offline bootstrap features
 * match live inference feature distributions 100%.
 */
export function generateBootstrapPeerDinnerDataset(
  seed = 42,
  scenarioCount = 96,
): { samples: PeerDinnerTrainingSample[]; scenarioCount: number; datasetDigest: string } {
  const rng = createSeededRng(seed);
  const samples: PeerDinnerTrainingSample[] = [];
  let producedScenarios = 0;

  for (let s = 0; s < scenarioCount; s++) {
    const grid = CITY_GRIDS[s % CITY_GRIDS.length]!;
    const dayNum = 1 + (s % 25);
    const dayStr = String(dayNum).padStart(2, '0');
    const nextDayStr = String(dayNum + 1).padStart(2, '0');
    const date1 = `2027-07-${dayStr}`;
    const date2 = `2027-07-${nextDayStr}`;

    const participantCount = 2 + (s % 4); // 2..5 participants
    const budgetCeiling = 22_000 + (s % 5) * 6_000; // 220..460 CNY/person (in minor units)
    const budgetMin = Math.round(budgetCeiling * 0.45);
    const primaryCuisine = CUISINE_POOL[s % CUISINE_POOL.length]!;
    const secondaryCuisine = CUISINE_POOL[(s + 2) % CUISINE_POOL.length]!;
    const tertiaryCuisine = CUISINE_POOL[(s + 4) % CUISINE_POOL.length]!;

    const candidateWindows: FreeWindow[] = [
      { start: `${date1}T18:30:00${grid.offset}`, end: `${date1}T21:30:00${grid.offset}`, timeZone: grid.tz },
      { start: `${date2}T12:00:00${grid.offset}`, end: `${date2}T14:30:00${grid.offset}`, timeZone: grid.tz },
      { start: `${date2}T20:30:00${grid.offset}`, end: `${date2}T23:00:00${grid.offset}`, timeZone: grid.tz },
    ];

    const participants: SolverParticipantInput[] = [];
    for (let p = 0; p < participantCount; p++) {
      const angle = (2 * Math.PI * p) / participantCount + rng() * 0.45;
      const radiusDeg = 0.025 + rng() * 0.055; // ~2.5..8.5 km spread from city center
      const pLat = Math.round((grid.centerLat + Math.cos(angle) * radiusDeg) * 100) / 100;
      const pLng = Math.round((grid.centerLng + Math.sin(angle) * radiusDeg) * 100) / 100;

      // Occasional partial overlap on slot 2/3 to teach overlap_participant_ratio cleanly
      const windows: FreeWindow[] =
        p === participantCount - 1 && s % 3 === 0
          ? [candidateWindows[0]!, candidateWindows[2]!]
          : p === participantCount - 1 && s % 3 === 1
            ? [candidateWindows[0]!, candidateWindows[1]!]
            : [...candidateWindows];

      const preferredCuisines =
        p === 0
          ? [primaryCuisine]
          : p % 2 === 1
            ? [primaryCuisine, secondaryCuisine]
            : [secondaryCuisine, tertiaryCuisine];

      participants.push({
        id: `boot-p-${s}-${p}`,
        displayLabel: `Participant ${p + 1}`,
        role: p === 0 ? 'host' : 'peer',
        declined: false,
        freeWindows: windows,
        dietaryPrefs: {
          preferredCuisines,
          maxBudgetMinor: budgetCeiling + (p % 2 === 0 ? 0 : 4_000),
        },
        approxArea: {
          city: grid.city,
          lat: pLat,
          lng: pLng,
        },
      });
    }

    // 5 diverse venues: central fair, lopsided high-rating, budget star, mismatched cuisine, distant gourmet
    const venueTemplates: Array<{
      id: string;
      name: string;
      dLat: number;
      dLng: number;
      cuisines: string[];
      priceFactor: number;
      rating: number;
      reviewCount: number;
    }> = [
      {
        id: `v-${s}-central-fair`,
        name: `${grid.city} Central ${primaryCuisine} House`,
        dLat: (rng() - 0.5) * 0.012,
        dLng: (rng() - 0.5) * 0.012,
        cuisines: [primaryCuisine],
        priceFactor: 0.72 + rng() * 0.14,
        rating: 4.5 + rng() * 0.35,
        reviewCount: Math.round(450 + rng() * 2400),
      },
      {
        id: `v-${s}-lopsided-elite`,
        name: `${grid.city} Edge ${primaryCuisine} Atelier`,
        dLat: 0.058 + rng() * 0.03,
        dLng: 0.052 + rng() * 0.03,
        cuisines: [primaryCuisine, secondaryCuisine],
        priceFactor: 0.88 + rng() * 0.1,
        rating: 4.75 + rng() * 0.2,
        reviewCount: Math.round(1200 + rng() * 3500),
      },
      {
        id: `v-${s}-budget-bistro`,
        name: `${grid.city} Midtown ${secondaryCuisine} Kitchen`,
        dLat: (rng() - 0.5) * 0.025,
        dLng: (rng() - 0.5) * 0.025,
        cuisines: [secondaryCuisine],
        priceFactor: 0.52 + rng() * 0.16,
        rating: 4.2 + rng() * 0.45,
        reviewCount: Math.round(180 + rng() * 900),
      },
      {
        id: `v-${s}-fusion-mix`,
        name: `${grid.city} Crossroads ${primaryCuisine} & ${secondaryCuisine}`,
        dLat: (rng() - 0.5) * 0.02,
        dLng: (rng() - 0.5) * 0.02,
        cuisines: [primaryCuisine, secondaryCuisine],
        priceFactor: 0.78 + rng() * 0.16,
        rating: 4.35 + rng() * 0.4,
        reviewCount: Math.round(90 + rng() * 600),
      },
      {
        id: `v-${s}-off-cuisine`,
        name: `${grid.city} Quiet ${tertiaryCuisine} Table`,
        dLat: -0.045 - rng() * 0.025,
        dLng: 0.035 + rng() * 0.025,
        cuisines: [tertiaryCuisine],
        priceFactor: 0.9 + rng() * 0.09,
        rating: 3.9 + rng() * 0.5,
        reviewCount: Math.round(25 + rng() * 140),
      },
    ];

    const venueCandidates: VenueCandidate[] = venueTemplates.map((vt) => ({
      id: vt.id,
      name: vt.name,
      city: grid.city,
      cuisines: vt.cuisines,
      allergens: [],
      tags: [],
      estimatedPerPersonMinor: Math.min(budgetCeiling, Math.round(budgetCeiling * vt.priceFactor)),
      currency: 'CNY',
      rating: roundN(clamp(vt.rating, 3.0, 5.0), 2),
      reviewCount: vt.reviewCount,
      lat: roundN(grid.centerLat + vt.dLat, 4),
      lng: roundN(grid.centerLng + vt.dLng, 4),
      provider: 'bootstrap_synthetic',
    }));

    const candidates = generatePeerDinnerCandidatesWithFeatures(
      {
        sessionId: `00000000-0000-4000-8000-${String(s + 1).padStart(12, '0')}`,
        title: `Bootstrap Peer Dinner #${s}`,
        city: grid.city,
        durationMinutes: 120,
        budgetMinorMin: budgetMin,
        budgetMinorMax: budgetCeiling,
        currency: 'CNY',
        candidateWindows,
        participants,
        venueCandidates,
      },
      6,
    );
    if (candidates.length < 2) continue;

    // Ground-truth latent group consensus utility + calibrated Gumbel noise
    const utilities = candidates.map((cand) => {
      const f = cand.features;
      const baseUtility =
        3.2 * f.overlap_participant_ratio -
        0.28 * f.mean_commute_km -
        0.22 * f.max_commute_km -
        0.65 * f.commute_fairness_std +
        1.85 * f.dietary_match_ratio -
        6.0 * f.allergy_conflict_count +
        1.45 * f.budget_fit_score +
        1.35 * f.venue_rating_norm +
        0.55 * f.venue_review_volume_log +
        1.5 * f.time_slot_prime_score;
      return baseUtility + 0.38 * sampleStandardGumbel(rng);
    });

    let bestIdx = 0;
    for (let i = 1; i < candidates.length; i++) {
      const iSafe = candidates[i]!.features.allergy_conflict_count === 0 ? 1 : 0;
      const bestSafe = candidates[bestIdx]!.features.allergy_conflict_count === 0 ? 1 : 0;
      if (iSafe > bestSafe || (iSafe === bestSafe && utilities[i]! > utilities[bestIdx]!)) {
        bestIdx = i;
      }
    }

    const scenarioId = `boot-dinner-${String(s).padStart(3, '0')}`;
    producedScenarios += 1;
    for (let i = 0; i < candidates.length; i++) {
      const cand = candidates[i]!;
      samples.push({
        scenarioId,
        candidateIndex: cand.candidateIndex,
        termsDigest: cand.proposal.termsDigest,
        features: cand.features,
        label: i === bestIdx ? 1 : 0,
        weight: 1,
        isOutcome: false,
      });
    }
  }

  const datasetDigest = digest({
    version: 1,
    model: 'peer-dinner-ranker',
    seed,
    scenarioCount: producedScenarios,
    sampleCount: samples.length,
    rows: samples.map((s) => [s.scenarioId, s.candidateIndex, s.termsDigest, s.label, s.weight]),
  });

  return { samples, scenarioCount: producedScenarios, datasetDigest };
}

// ============================================================================
// Convex L2 Logistic Regression + Grouped K-Fold CV + Temperature Calibration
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
  params: readonly number[],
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
  const totalW = Math.max(1e-12, sampleWeights.reduce((acc, w) => acc + w, 0));

  let posW = 0;
  for (let n = 0; n < labels.length; n++) {
    posW += sampleWeights[n]! * labels[n]!;
  }
  const p0 = clamp(posW / totalW, 1e-4, 1 - 1e-4);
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

    for (let j = 0; j < FEATURE_COUNT; j++) {
      grad[j] = grad[j]! + options.l2Lambda * params[j]!;
      hess[j]![j] = hess[j]![j]! + options.l2Lambda;
      for (let k = j + 1; k < dim; k++) {
        hess[k]![j] = hess[j]![k]!;
      }
    }
    hess[FEATURE_COUNT]![FEATURE_COUNT] = hess[FEATURE_COUNT]![FEATURE_COUNT]! + 1e-8;

    const gradInfNorm = grad.reduce((mx, v) => Math.max(mx, Math.abs(v)), 0);
    if (gradInfNorm < options.convergenceTol) break;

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

    const baseObj = logisticObjective(zMatrix, labels, sampleWeights, params, options.l2Lambda);
    let step = direction === negGrad ? options.learningRate : 1.0;
    let accepted = false;
    for (let ls = 0; ls < 25; ls++) {
      const candidate = params.map((v, j) => v + step * direction![j]!);
      const nextObj = logisticObjective(zMatrix, labels, sampleWeights, candidate, options.l2Lambda);
      if (Number.isFinite(nextObj) && nextObj <= baseObj + 1e-4 * step * directionalDeriv) {
        for (let j = 0; j < dim; j++) params[j] = candidate[j]!;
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
  oofLogits: readonly number[],
  labels: readonly number[],
  sampleWeights: readonly number[],
): number {
  const totalW = Math.max(1e-12, sampleWeights.reduce((acc, w) => acc + w, 0));
  const nllAt = (temp: number): number => {
    let loss = 0;
    for (let i = 0; i < oofLogits.length; i++) {
      const eta = oofLogits[i]! / temp;
      const log1pExp = eta > 0 ? eta + Math.log1p(Math.exp(-eta)) : Math.log1p(Math.exp(eta));
      loss += sampleWeights[i]! * (log1pExp - labels[i]! * eta);
    }
    return loss / totalW;
  };

  let bestT = 1.0;
  let bestLoss = nllAt(1.0);
  for (let logT = Math.log(0.25); logT <= Math.log(4.0); logT += 0.05) {
    const t = Math.exp(logT);
    const loss = nllAt(t);
    if (loss < bestLoss) {
      bestLoss = loss;
      bestT = t;
    }
  }

  let lo = Math.max(0.25, bestT * 0.85);
  let hi = Math.min(4.0, bestT * 1.15);
  const phi = (Math.sqrt(5) - 1) / 2;
  for (let i = 0; i < 30; i++) {
    const c = hi - phi * (hi - lo);
    const d = lo + phi * (hi - lo);
    if (nllAt(c) < nllAt(d)) {
      hi = d;
    } else {
      lo = c;
    }
  }
  return roundN(clamp((lo + hi) / 2, 0.25, 4.0), 6);
}

function computeOutOfFoldMetrics(
  samples: readonly PeerDinnerTrainingSample[],
  oofProbs: readonly number[],
  folds: number,
): PeerDinnerRankerMetrics {
  let totalW = 0;
  let logLossSum = 0;
  let brierSum = 0;
  let posCount = 0;

  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]!;
    const p = clamp(oofProbs[i]!, PROB_EPS, 1 - PROB_EPS);
    const y = s.label;
    totalW += s.weight;
    posCount += y;
    logLossSum += s.weight * -(y * Math.log(p) + (1 - y) * Math.log(1 - p));
    brierSum += s.weight * (p - y) ** 2;
  }

  const byScenario = new Map<string, Array<{ sample: PeerDinnerTrainingSample; prob: number }>>();
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]!;
    let bucket = byScenario.get(s.scenarioId);
    if (!bucket) {
      bucket = [];
      byScenario.set(s.scenarioId, bucket);
    }
    bucket.push({ sample: s, prob: oofProbs[i]! });
  }

  let evaluatedScenarios = 0;
  let top1Hits = 0;
  let ndcgSum = 0;

  for (const group of byScenario.values()) {
    const totalPos = group.reduce((acc, g) => acc + g.sample.label, 0);
    if (totalPos === 0) continue;
    evaluatedScenarios += 1;

    const ranked = [...group].sort((a, b) => {
      const aSafe = a.sample.features.allergy_conflict_count === 0 ? 1 : 0;
      const bSafe = b.sample.features.allergy_conflict_count === 0 ? 1 : 0;
      if (bSafe !== aSafe) return bSafe - aSafe;
      if (b.prob !== a.prob) return b.prob - a.prob;
      return a.sample.termsDigest.localeCompare(b.sample.termsDigest, 'en');
    });

    if (ranked[0]!.sample.label === 1) {
      top1Hits += 1;
    }

    const k = Math.min(3, ranked.length);
    let dcg = 0;
    for (let r = 0; r < k; r++) {
      if (ranked[r]!.sample.label === 1) {
        dcg += 1 / Math.log2(r + 2);
      }
    }
    let idcg = 0;
    for (let r = 0; r < Math.min(k, totalPos); r++) {
      idcg += 1 / Math.log2(r + 2);
    }
    ndcgSum += idcg > 0 ? dcg / idcg : 0;
  }

  const denomW = Math.max(totalW, 1e-12);
  const scenarioDenom = Math.max(1, evaluatedScenarios);
  return {
    logLoss: roundN(logLossSum / denomW, 6),
    brierScore: roundN(brierSum / denomW, 6),
    ndcgAt3: roundN(ndcgSum / scenarioDenom, 6),
    top1Accuracy: roundN(top1Hits / scenarioDenom, 6),
    sampleCount: samples.length,
    scenarioCount: byScenario.size,
    positiveRate: roundN(posCount / samples.length, 6),
    folds,
  };
}

/**
 * Resolves the grouped cross-validation fold key for a training sample.
 * Real outcomes carry a session-level `cvGroupId` (`outcome-session-${sessionId}`)
 * so re-ranked invocations of the same dinner session never split across train and
 * validation folds; bootstrap/standalone samples fall back to `scenarioId`.
 */
export function resolvePeerDinnerCvGroupId(
  sample: Pick<PeerDinnerTrainingSample, 'scenarioId' | 'cvGroupId'>,
): string {
  const group = sample.cvGroupId?.trim();
  return group && group.length > 0 ? group : sample.scenarioId;
}

/**
 * Deterministically assigns training samples to grouped K-fold CV partitions keyed by
 * session-level `cvGroupId` (falling back to `scenarioId`) so candidates from the same
 * session never leak across training and validation folds.
 */
export function assignPeerDinnerCvFolds(
  samples: readonly Pick<PeerDinnerTrainingSample, 'scenarioId' | 'cvGroupId'>[],
  requestedFolds = 5,
  seed = 42,
): {
  cvFolds: number;
  groupFolds: Map<string, number>;
  sampleFolds: number[];
} {
  if (!Number.isInteger(requestedFolds) || requestedFolds < 2) {
    throw new InvalidInput(`requestedFolds must be an integer >= 2; received ${requestedFolds}`);
  }
  const uniqueGroups = [...new Set(samples.map((s) => resolvePeerDinnerCvGroupId(s)))].sort((a, b) =>
    a.localeCompare(b, 'en'),
  );
  const cvFolds = Math.min(requestedFolds, uniqueGroups.length);
  if (cvFolds < 2) {
    throw new InvalidInput('Training requires at least 2 distinct CV groups for group cross-validation');
  }

  // Deterministic Fisher-Yates shuffle of CV groups (sessions/scenarios) for leak-free grouped K-fold CV
  const rng = createSeededRng(seed);
  const shuffledGroups = [...uniqueGroups];
  for (let i = shuffledGroups.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = shuffledGroups[i]!;
    shuffledGroups[i] = shuffledGroups[j]!;
    shuffledGroups[j] = tmp;
  }

  const groupFolds = new Map<string, number>();
  for (let i = 0; i < shuffledGroups.length; i++) {
    groupFolds.set(shuffledGroups[i]!, i % cvFolds);
  }
  const sampleFolds = samples.map((s) => groupFolds.get(resolvePeerDinnerCvGroupId(s))!);
  return { cvFolds, groupFolds, sampleFolds };
}

/**
 * Trains a calibrated L2 logistic regression Peer A2A dinner ranker with strictly grouped K-fold CV
 * (grouped by session-level `cvGroupId`, falling back to `scenarioId`, so zero candidates from the
 * same session leak across train/validation folds while ranking metrics remain invocation-level)
 * and out-of-fold temperature calibration, emitting an immutable verified artifact.
 */
export function trainPeerDinnerRankerModel(
  samples: readonly PeerDinnerTrainingSample[],
  options: TrainPeerDinnerRankerOptions = {},
): PeerDinnerRankerArtifact {
  if (samples.length < 20) {
    throw new InvalidInput(`Training requires at least 20 samples; received ${samples.length}`);
  }

  const modelName = options.modelName ?? DEFAULT_PEER_DINNER_MODEL_NAME;
  const modelVersion = options.modelVersion ?? '1.0.0';
  const l2Lambda = options.l2Lambda ?? 0.1;
  const learningRate = options.learningRate ?? 0.25;
  const maxIterations = options.maxIterations ?? 200;
  const convergenceTol = options.convergenceTol ?? 1e-8;
  const requestedFolds = options.cvFolds ?? 5;
  const seed = options.seed ?? 42;
  const outcomeWeight = options.outcomeWeight ?? 3.0;
  const trainedAt = options.trainedAt ?? '2026-12-13T00:00:00.000Z';

  if (l2Lambda <= 0 || !Number.isFinite(l2Lambda)) {
    throw new InvalidInput('l2Lambda must be a positive finite number');
  }

  const { cvFolds, sampleFolds } = assignPeerDinnerCvFolds(samples, requestedFolds, seed);

  const rawMatrix = samples.map((s) => featureVectorToArray(s.features));
  const labels = samples.map((s) => s.label);
  const weights = samples.map((s) => {
    if (!Number.isFinite(s.weight) || s.weight <= 0) {
      throw new InvalidInput(`Invalid sample weight ${s.weight} for scenario '${s.scenarioId}'`);
    }
    return s.weight;
  });

  // Out-of-fold logits with per-fold scaler fit (zero cross-fold / cross-session leakage)
  const oofLogits = new Array<number>(samples.length).fill(0);
  for (let fold = 0; fold < cvFolds; fold++) {
    const trainIndices: number[] = [];
    const valIndices: number[] = [];
    for (let i = 0; i < samples.length; i++) {
      if (sampleFolds[i] === fold) {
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

  const temperature = fitTemperatureScaling(oofLogits, labels, weights);
  const oofProbs = oofLogits.map((eta) => sigmoid(eta / temperature));
  const metrics = computeOutOfFoldMetrics(samples, oofProbs, cvFolds);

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
    model: 'peer-dinner-ranker',
    sampleCount: samples.length,
    outcomeSamplesIncluded,
    rows: samples.map((s) => {
      const cvGroupId = resolvePeerDinnerCvGroupId(s);
      return cvGroupId !== s.scenarioId
        ? [s.scenarioId, cvGroupId, s.candidateIndex, s.termsDigest, s.label, s.weight, s.features]
        : [s.scenarioId, s.candidateIndex, s.termsDigest, s.label, s.weight, s.features];
    }),
  });

  const body: PeerDinnerRankerArtifactBody = {
    schemaVersion: PEER_DINNER_ARTIFACT_SCHEMA_VERSION,
    modelName,
    modelVersion,
    algorithm: 'l2_logistic_regression_temp_scaled',
    featureNames: [...PEER_DINNER_FEATURE_NAMES],
    featureSpecDigest: PEER_DINNER_FEATURE_SPEC_DIGEST,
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

  const artifactDigest = computePeerDinnerArtifactDigest(body);
  return verifyPeerDinnerArtifactIntegrity({ ...body, artifactDigest }, artifactDigest);
}

// ============================================================================
// Closed-Loop Foundry Outcome Conversion, Merge & Weight Delta
// ============================================================================

const PEER_DINNER_OUTCOME_LABELS = new Set<string>(peerDinnerOutcomeTypeSchema.options);

/**
 * Merges real logged Foundry `ml_prediction_outcomes` samples into base bootstrap samples,
 * preserving invocation-level `scenarioId` for ranking evaluation metrics while grouping
 * 5-fold CV by session-level `cvGroupId` (`outcome-session-${sessionId}`) so re-ranked
 * invocations of the same session never leak across train and validation folds.
 */
export function mergePeerDinnerOutcomesIntoTrainingSamples(
  baseSamples: readonly PeerDinnerTrainingSample[],
  rawOutcomes: readonly unknown[],
  outcomeWeight = 3.0,
): {
  samples: PeerDinnerTrainingSample[];
  outcomeSamplesAdded: number;
  outcomeScenariosAdded: number;
  deduplicatedCount: number;
} {
  if (!Number.isFinite(outcomeWeight) || outcomeWeight <= 0) {
    throw new InvalidInput('outcomeWeight must be a positive finite number');
  }

  const merged: PeerDinnerTrainingSample[] = [...baseSamples];
  const seenDedupKeys = new Set<string>();
  let outcomeSamplesAdded = 0;
  let outcomeScenariosAdded = 0;
  let deduplicatedCount = 0;

  // Validate, deduplicate, and canonically sort outcomes so retraining is 100% deterministic
  // regardless of source ordering (SQL ASC vs Foundry list_compute_outcomes DESC vs JSON files).
  const normalizedOutcomes: Array<{
    idx: number;
    outcome: PeerDinnerOutcomeSample;
    scenarioId: string;
    cvGroupId: string;
    sortKey: string;
  }> = [];

  for (let idx = 0; idx < rawOutcomes.length; idx++) {
    const parsed = peerDinnerOutcomeSampleSchema.safeParse(rawOutcomes[idx]);
    if (!parsed.success) {
      throw new InvalidInput(
        `Malformed peer dinner outcome record at index ${idx}: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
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

    // Keep invocation-level scenarioId for ranking evaluation metrics (NDCG@3, top-1 accuracy),
    // and assign a session-level cvGroupId so re-ranked invocations of the same session stay
    // in the same CV fold with zero train/validation cross-session leakage.
    const scenarioId =
      outcome.scenarioId ??
      (outcome.invocationId
        ? `outcome-inv-${outcome.invocationId}`
        : `outcome-${outcome.sessionId}-${dedupKey ?? digest([outcome.sessionId, outcome.outcomeType, outcome.candidates]).slice(0, 12)}`);
    const cvGroupId = outcome.sessionId ? `outcome-session-${outcome.sessionId}` : scenarioId;
    const sortKey = `${scenarioId}\u0000${dedupKey ?? ''}\u0000${outcome.outcomeType}\u0000${outcome.chosenTermsDigest ?? ''}`;
    normalizedOutcomes.push({ idx, outcome, scenarioId, cvGroupId, sortKey });
  }

  normalizedOutcomes.sort((a, b) => a.sortKey.localeCompare(b.sortKey, 'en'));

  for (const { idx, outcome, scenarioId, cvGroupId } of normalizedOutcomes) {
    const sortedByRank = [...outcome.candidates].sort(
      (a, b) => (a.rank ?? 999) - (b.rank ?? 999) || a.candidateIndex - b.candidateIndex,
    );

    const matchesChosen = (cand: PeerDinnerOutcomeSample['candidates'][number]): boolean => {
      if (outcome.chosenTermsDigest) {
        if (!cand.termsDigest || !timingSafeHexEquals(cand.termsDigest, outcome.chosenTermsDigest)) {
          return false;
        }
        return outcome.chosenCandidateIndex !== undefined
          ? cand.candidateIndex === outcome.chosenCandidateIndex
          : true;
      }
      if (outcome.chosenCandidateIndex !== undefined) {
        return cand.candidateIndex === outcome.chosenCandidateIndex;
      }
      return false;
    };

    if (outcome.outcomeType === 'consensus_rank_1' || outcome.outcomeType === 'consensus_lower_rank') {
      let chosenIndex = sortedByRank.findIndex(matchesChosen);
      if (
        chosenIndex < 0 &&
        outcome.outcomeType === 'consensus_rank_1' &&
        !outcome.chosenTermsDigest &&
        outcome.chosenCandidateIndex === undefined
      ) {
        chosenIndex = 0;
      }
      if (chosenIndex < 0) {
        throw new InvalidInput(
          `Peer dinner outcome record at index ${idx} (${outcome.outcomeType}) did not match any candidate via chosenTermsDigest/chosenCandidateIndex`,
        );
      }
      const weight = outcome.outcomeType === 'consensus_lower_rank' ? outcomeWeight * 1.35 : outcomeWeight;
      outcomeScenariosAdded += 1;
      for (let c = 0; c < sortedByRank.length; c++) {
        const cand = sortedByRank[c]!;
        merged.push({
          scenarioId,
          cvGroupId,
          candidateIndex: cand.candidateIndex,
          termsDigest: cand.termsDigest ?? digest([scenarioId, cand.candidateIndex, cand.features]),
          features: cand.features,
          label: c === chosenIndex ? 1 : 0,
          weight,
          isOutcome: true,
        });
        outcomeSamplesAdded += 1;
      }
    } else if (outcome.outcomeType === 'proposal_invalidated_by_response') {
      const top = sortedByRank[0]!;
      outcomeScenariosAdded += 1;
      merged.push({
        scenarioId,
        cvGroupId,
        candidateIndex: top.candidateIndex,
        termsDigest: top.termsDigest ?? digest([scenarioId, top.candidateIndex, top.features]),
        features: top.features,
        label: 0,
        weight: outcomeWeight * 0.75,
        isOutcome: true,
      });
      outcomeSamplesAdded += 1;
    } else if (outcome.outcomeType === 'session_canceled' || outcome.outcomeType === 'session_expired') {
      const top = sortedByRank[0]!;
      outcomeScenariosAdded += 1;
      merged.push({
        scenarioId,
        cvGroupId,
        candidateIndex: top.candidateIndex,
        termsDigest: top.termsDigest ?? digest([scenarioId, top.candidateIndex, top.features]),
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

export function computePeerDinnerWeightDeltaL2(
  left: Pick<PeerDinnerRankerArtifact, 'weights'>,
  right: Pick<PeerDinnerRankerArtifact, 'weights'>,
): number {
  let sumSq = 0;
  for (let i = 0; i < FEATURE_COUNT; i++) {
    const diff = (right.weights[i] ?? 0) - (left.weights[i] ?? 0);
    sumSq += diff * diff;
  }
  return roundN(Math.sqrt(sumSq), 6);
}

/**
 * Converts persisted Foundry `ml_prediction_outcomes` (`PredictionOutcomeRecord`) rows
 * — as well as direct `PeerDinnerOutcomeSample` objects — into validated `PeerDinnerOutcomeSample[]`
 * ready for `mergePeerDinnerOutcomesIntoTrainingSamples`.
 */
export function convertFoundryOutcomesToPeerDinnerSamples(rawRecords: readonly unknown[]): {
  samples: PeerDinnerOutcomeSample[];
} {
  const samples: PeerDinnerOutcomeSample[] = [];

  for (let idx = 0; idx < rawRecords.length; idx++) {
    const raw = rawRecords[idx];
    const direct = peerDinnerOutcomeSampleSchema.safeParse(raw);
    if (direct.success) {
      samples.push(direct.data);
      continue;
    }

    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new InvalidInput(`Malformed Foundry peer dinner outcome record at index ${idx}: expected JSON object`);
    }
    const rec = raw as Record<string, unknown>;
    const outcomeLabel = typeof rec.outcomeLabel === 'string' ? rec.outcomeLabel.trim() : '';
    if (!PEER_DINNER_OUTCOME_LABELS.has(outcomeLabel)) {
      throw new InvalidInput(
        `Malformed peer dinner outcome record at index ${idx}: unrecognized outcomeLabel '${outcomeLabel || '(missing)'}'`,
      );
    }

    const predictedResult =
      rec.predictedResult && typeof rec.predictedResult === 'object' && !Array.isArray(rec.predictedResult)
        ? (rec.predictedResult as Record<string, unknown>)
        : null;
    const rawRanked =
      predictedResult && Array.isArray(predictedResult.rankedCandidates)
        ? predictedResult.rankedCandidates
        : null;
    if (!rawRanked || rawRanked.length === 0) {
      throw new InvalidInput(
        `Foundry peer dinner outcome record at index ${idx} (${outcomeLabel}) is missing predictedResult.rankedCandidates`,
      );
    }

    const actualValue =
      rec.actualValue && typeof rec.actualValue === 'object' && !Array.isArray(rec.actualValue)
        ? (rec.actualValue as Record<string, unknown>)
        : {};
    const sessionId =
      (typeof actualValue.sessionId === 'string' && actualValue.sessionId.trim()) ||
      (typeof rec.linkedObjectId === 'string' && rec.linkedObjectId.trim()) ||
      '';
    if (!sessionId) {
      throw new InvalidInput(`Foundry peer dinner outcome record at index ${idx} is missing sessionId / linkedObjectId`);
    }

    const candidates = rawRanked.map((entry) => {
      const item = entry as Record<string, unknown>;
      return {
        candidateIndex: item.candidateIndex,
        ...(typeof item.termsDigest === 'string' ? { termsDigest: item.termsDigest } : {}),
        features: item.features,
        ...(typeof item.rank === 'number' ? { rank: item.rank } : {}),
      };
    });

    const chosenTermsDigest =
      typeof actualValue.termsDigest === 'string'
        ? actualValue.termsDigest
        : typeof actualValue.chosenTermsDigest === 'string'
          ? actualValue.chosenTermsDigest
          : undefined;
    const chosenCandidateIndex =
      typeof actualValue.selectedCandidateIndex === 'number'
        ? actualValue.selectedCandidateIndex
        : typeof actualValue.chosenCandidateIndex === 'number'
          ? actualValue.chosenCandidateIndex
          : undefined;

    const converted = peerDinnerOutcomeSampleSchema.parse({
      ...(typeof rec.id === 'string' ? { outcomeId: rec.id } : {}),
      ...(typeof rec.idempotencyKey === 'string' ? { idempotencyKey: rec.idempotencyKey } : {}),
      ...(typeof rec.invocationId === 'string' ? { invocationId: rec.invocationId } : {}),
      sessionId,
      outcomeType: outcomeLabel,
      ...(chosenTermsDigest ? { chosenTermsDigest } : {}),
      ...(chosenCandidateIndex !== undefined ? { chosenCandidateIndex } : {}),
      candidates,
      ...(typeof rec.observedAt === 'string' ? { recordedAt: rec.observedAt } : {}),
    });
    samples.push(converted);
  }

  return { samples };
}
