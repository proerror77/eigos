import { randomUUID } from 'node:crypto';
import { Conflict, InvalidInput, digest } from '../../core/identity.js';
import {
  applyTripReplanProposalInput,
  buildMultiLegTripHandoffsInput,
  cancelMultiLegTripInput,
  createMultiLegTripInput,
  exportMultiLegTripIcsInput,
  multiLegTripActions,
  multiLegTripFunctionNames,
  multiLegTripRecordSchema,
  multiLegTripRefInput,
  multiLegTripType,
  rankMultiLegTripReplansInput,
  recordTripReplanOutcomeInput,
  simulateMultiLegTripDelayInput,
  upsertTripLegInput,
  type ApplyTripReplanProposalInput,
  type BuildMultiLegTripHandoffsResult,
  type ExportMultiLegTripIcsResult,
  type MultiLegTripRecord,
  type MultiLegTripStatus,
  type RankMultiLegTripReplansResult,
  type RankedTripReplanCandidateSummary,
  type ReplanFeatureVector,
  type ReplanStrategyKind,
  type TripReplanProposal,
  type ValidateMultiLegTripResult,
} from '../../ontology/multi-leg-trip.js';
import { toFunctionName } from '../../ontology/primitives.js';
import type { ObjectData, ObjectRef } from '../../ontology/schema.js';
import { ComputeRegistry, type PredictionOutcomeRecord } from '../../runtime/compute-registry.js';
import type { FunctionHandler } from '../../runtime/functions.js';
import type { Objects } from '../../runtime/objects.js';
import {
  analyzeMultiLegTrip,
  assertValidTimeZone,
  buildMultiLegTripIcs,
  generateMultiLegTripHandoffs,
  normalizeTripLeg,
  normalizeTripLegs,
  simulateTripLegShift,
  sortTripLegs,
} from './multi-leg-trip-core.js';
import {
  REPLAN_FEATURE_SPEC_DIGEST,
  generateMultiLegReplanCandidates,
  type MultiLegReplanCandidate,
} from './multi-leg-replan-candidates.js';
import {
  replanScoreResponseSchema,
  timingSafeHexEquals,
  type ReplanScoreResponse,
} from './multi-leg-replan-model.js';

export * from './multi-leg-trip-core.js';

export const DEFAULT_MULTILEG_REPLAN_ENDPOINT_NAME = 'eigos-multileg-replan-ranker';

function parseTripObject(data: ObjectData): MultiLegTripRecord {
  if (data.ref.type !== multiLegTripType) {
    throw new InvalidInput(`Expected a ${multiLegTripType} object reference`);
  }
  return multiLegTripRecordSchema.parse(data.properties);
}

function assertTripRef(ref: ObjectRef): void {
  if (ref.type !== multiLegTripType) {
    throw new InvalidInput(`Expected a ${multiLegTripType} object reference`);
  }
}

function compactTripKeyPart(tripId: string): string {
  const safe = tripId.replace(/[\u0000-\u001F\u007F]/g, '');
  return safe.length <= 40 ? safe : digest([safe]).slice(0, 20);
}

interface VerifiedReplanInvocation {
  id: string;
  modelArtifactDigest: string | null;
  modelName: string | null;
  modelVersion: string | null;
  modelBindingId: string | null;
  scoreResult: ReplanScoreResponse | null;
}

/**
 * Authoritatively verifies that a persisted `compute_invocations` record in the active
 * `(owner, ontology)` scope succeeded for `rankMultiLegTripReplans` and was generated
 * for `expectedTripId`. Fails closed with `Conflict` on cross-trip / cross-function spoofing.
 */
async function verifyReplanComputeInvocation(
  graph: Objects,
  invocationId: string,
  expectedTripId: string,
  options?: { requireScoreResult?: boolean },
): Promise<VerifiedReplanInvocation> {
  const scopeOwner = graph.access.principal.owner;
  const { rows } = await graph.db.withOwner(graph.access.actorOwner, () =>
    graph.db.query<{
      id: string;
      status: string;
      function_name: string | null;
      classification: unknown;
      model_artifact_digest: string | null;
      model_name: string | null;
      model_version: string | null;
      model_binding_id: string | null;
      request_payload: unknown;
      result: unknown;
    }>(
      `SELECT id, status, function_name, classification,
              model_artifact_digest, model_name, model_version, model_binding_id,
              request_payload, result
         FROM ${graph.db.schema}.compute_invocations
        WHERE id = $1 AND owner = $2 AND ontology = $3`,
      [invocationId, scopeOwner, graph.model.document.id],
      graph.client,
    ),
  );
  const row = rows[0];
  if (!row) {
    throw new Conflict(`Compute invocation '${invocationId}' was not found in the active scope`);
  }
  if (row.classification && typeof row.classification === 'object') {
    graph.access.requireDataClassification(
      row.classification as Parameters<typeof graph.access.requireDataClassification>[0],
    );
  }
  if (row.status !== 'succeeded') {
    throw new Conflict(
      `Compute invocation '${invocationId}' has status '${row.status}' (requires 'succeeded')`,
    );
  }
  if (row.function_name !== multiLegTripFunctionNames.rankReplans) {
    throw new Conflict(
      `Compute invocation '${invocationId}' belongs to function '${row.function_name ?? '(none)'}', expected '${multiLegTripFunctionNames.rankReplans}'`,
    );
  }
  const reqPayload =
    row.request_payload && typeof row.request_payload === 'object' && !Array.isArray(row.request_payload)
      ? (row.request_payload as Record<string, unknown>)
      : null;
  const reqInput =
    reqPayload?.input && typeof reqPayload.input === 'object' && !Array.isArray(reqPayload.input)
      ? (reqPayload.input as Record<string, unknown>)
      : null;
  const tripSummary =
    reqInput?.tripSummary && typeof reqInput.tripSummary === 'object' && !Array.isArray(reqInput.tripSummary)
      ? (reqInput.tripSummary as Record<string, unknown>)
      : null;
  const recordedTripId = typeof tripSummary?.tripId === 'string' ? tripSummary.tripId : null;
  if (recordedTripId !== expectedTripId) {
    throw new Conflict(
      `Compute invocation '${invocationId}' is bound to MultiLegTrip '${recordedTripId ?? '(unknown)'}', not '${expectedTripId}'`,
    );
  }

  let scoreResult: ReplanScoreResponse | null = null;
  if (options?.requireScoreResult) {
    const parsedScore = replanScoreResponseSchema.safeParse(row.result);
    if (!parsedScore.success) {
      throw new Conflict(
        `Compute invocation '${invocationId}' does not contain a valid replan ranker score result`,
      );
    }
    scoreResult = parsedScore.data;
  }

  return {
    id: String(row.id),
    modelArtifactDigest: row.model_artifact_digest ? String(row.model_artifact_digest).toLowerCase() : null,
    modelName: row.model_name ? String(row.model_name) : null,
    modelVersion: row.model_version ? String(row.model_version) : null,
    modelBindingId: row.model_binding_id ? String(row.model_binding_id) : null,
    scoreResult,
  };
}

function resolveMatchingReplanCandidate(
  trip: MultiLegTripRecord,
  input: ApplyTripReplanProposalInput,
): {
  proposal: TripReplanProposal;
  strategyKind: ReplanStrategyKind;
  features?: ReplanFeatureVector;
} | null {
  const hasMultiStrategyOpts =
    input.strategyKind !== undefined ||
    input.alternativeFlights !== undefined ||
    input.estimatedRebookCostCny !== undefined ||
    input.didiEstimateCny !== undefined ||
    input.userPreferences !== undefined;

  if (!hasMultiStrategyOpts) {
    const baseline = simulateTripLegShift({
      trip,
      legId: input.legId,
      newStartAt: input.newStartAt,
      newEndAt: input.newEndAt,
      canceled: input.canceled,
      reason: input.reason,
      lateCheckInThresholdLocal: input.lateCheckInThresholdLocal,
    });
    if (baseline.termsDigest === input.termsDigest) {
      return {
        proposal: baseline,
        strategyKind: 'cascade_shift_preserve_bookings',
      };
    }
  }

  const candidates = generateMultiLegReplanCandidates(trip, {
    legId: input.legId,
    newStartAt: input.newStartAt,
    newEndAt: input.newEndAt,
    canceled: input.canceled,
    reason: input.reason,
    lateCheckInThresholdLocal: input.lateCheckInThresholdLocal,
    alternativeFlights: input.alternativeFlights,
    estimatedRebookCostCny: input.estimatedRebookCostCny,
    didiEstimateCny: input.didiEstimateCny,
    userPreferences: input.userPreferences,
  });

  const matched = candidates.find(
    (cand) =>
      cand.termsDigest === input.termsDigest &&
      (input.strategyKind === undefined || cand.strategyKind === input.strategyKind),
  );
  if (!matched) return null;
  return {
    proposal: matched.proposal,
    strategyKind: matched.strategyKind,
    features: matched.features,
  };
}

export function multiLegTripFunctions(): ReadonlyMap<string, FunctionHandler> {
  return new Map<string, FunctionHandler>([
    [
      toFunctionName(multiLegTripActions.create),
      async (raw, context) => {
        const input = createMultiLegTripInput.parse(raw);
        if (!context.edit) {
          throw new Conflict('CreateMultiLegTrip must be invoked as a published Action');
        }
        assertValidTimeZone(input.homeTimeZone);
        if (input.endDate < input.startDate) {
          throw new InvalidInput('MultiLegTrip endDate must be on or after startDate');
        }
        const legs = normalizeTripLegs(input.legs);
        const nowIso = new Date().toISOString();
        const id =
          input.id ??
          `trip-${digest(['MultiLegTrip', context.principal.owner, context.operationId ?? input.title, input.startDate, input.endDate]).slice(0, 24)}`;
        const ref: ObjectRef = { type: multiLegTripType, id };
        const analysis = analyzeMultiLegTrip({
          homeTimeZone: input.homeTimeZone,
          startDate: input.startDate,
          endDate: input.endDate,
          legs,
        });
        const record: MultiLegTripRecord = {
          id,
          title: input.title,
          homeTimeZone: input.homeTimeZone,
          startDate: input.startDate,
          endDate: input.endDate,
          status: input.status ?? 'active',
          legs,
          warnings: analysis.warnings,
          replanProposals: [],
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        return context.edit(ref, async (graph) => {
          await graph.create(ref, record);
        });
      },
    ],
    [
      toFunctionName(multiLegTripActions.upsertLeg),
      async (raw, context) => {
        const input = upsertTripLegInput.parse(raw);
        assertTripRef(input.trip);
        if (!context.edit) {
          throw new Conflict('UpsertTripLeg must be invoked as a published Action');
        }
        const normalizedLeg = normalizeTripLeg(input.leg);
        return context.edit(input.trip, async (graph) => {
          const existing = await graph.read(input.trip);
          if (input.revision !== undefined && existing.revision !== input.revision) {
            throw new Conflict(`MultiLegTrip revision mismatch (expected ${input.revision}, actual ${existing.revision})`);
          }
          const trip = parseTripObject(existing);
          if (trip.status === 'canceled' || trip.status === 'completed') {
            throw new Conflict(`Cannot modify legs on a ${trip.status} MultiLegTrip`);
          }
          const idx = trip.legs.findIndex((leg) => leg.legId === normalizedLeg.legId);
          const prevLeg = idx >= 0 ? trip.legs[idx]! : undefined;
          const timingOrStatusChanged =
            prevLeg === undefined ||
            prevLeg.startAt !== normalizedLeg.startAt ||
            prevLeg.endAt !== normalizedLeg.endAt ||
            prevLeg.bookingStatus !== normalizedLeg.bookingStatus ||
            prevLeg.minBufferAfterMinutes !== normalizedLeg.minBufferAfterMinutes;
          const nextLegsRaw = idx >= 0
            ? trip.legs.map((leg, i) => (i === idx ? normalizedLeg : leg))
            : [...trip.legs, normalizedLeg];
          if (nextLegsRaw.length > 30) {
            throw new InvalidInput('MultiLegTrip supports at most 30 legs');
          }
          const legs = sortTripLegs(nextLegsRaw);
          const analysis = analyzeMultiLegTrip({
            homeTimeZone: trip.homeTimeZone,
            startDate: trip.startDate,
            endDate: trip.endDate,
            legs,
          });
          let nextStatus: MultiLegTripStatus = trip.status;
          if (normalizedLeg.bookingStatus === 'delayed') {
            nextStatus = 'disrupted';
          } else if (trip.status === 'disrupted' && analysis.valid && !legs.some((l) => l.bookingStatus === 'delayed')) {
            nextStatus = 'active';
          }

          const targetInvocationId = input.computeInvocationId ?? trip.lastComputeInvocationId;
          if (targetInvocationId && (input.computeInvocationId !== undefined || (!graph.model.scenario && timingOrStatusChanged))) {
            await verifyReplanComputeInvocation(graph, targetInvocationId, trip.id);
          }
          if (!graph.model.scenario && timingOrStatusChanged && targetInvocationId) {
            const legChangeDigest = digest([
              normalizedLeg.legId,
              normalizedLeg.startAt,
              normalizedLeg.endAt,
              normalizedLeg.bookingStatus,
              normalizedLeg.minBufferAfterMinutes,
            ]).slice(0, 12);
            const idempotencyKey = `eigos:upsert-override:${compactTripKeyPart(trip.id)}:r${existing.revision}:${legChangeDigest}:${targetInvocationId.slice(0, 24)}`;
            const computeRegistry = new ComputeRegistry(graph.db);
            await computeRegistry.recordComputeOutcome(
              graph.access,
              graph.model,
              {
                invocationId: targetInvocationId,
                outcomeLabel: 'overridden_via_upsert',
                actualValue: {
                  tripId: trip.id,
                  legId: normalizedLeg.legId,
                  previousStartAt: prevLeg?.startAt ?? null,
                  previousEndAt: prevLeg?.endAt ?? null,
                  previousStatus: prevLeg?.bookingStatus ?? null,
                  updatedStartAt: normalizedLeg.startAt,
                  updatedEndAt: normalizedLeg.endAt,
                  updatedStatus: normalizedLeg.bookingStatus,
                  overridden: true,
                },
                errorMetrics: { overridden: 1 },
                linkedObjectType: multiLegTripType,
                linkedObjectId: trip.id,
                metadata: {
                  action: multiLegTripActions.upsertLeg,
                  tripRevision: existing.revision,
                  legId: normalizedLeg.legId,
                },
                idempotencyKey,
              },
              graph.client,
            );
          }

          await graph.edit(existing.ref, existing.revision, {
            legs,
            warnings: analysis.warnings,
            status: nextStatus,
            updatedAt: new Date().toISOString(),
          });
        });
      },
    ],
    [
      multiLegTripFunctionNames.proposalMatchesDigest,
      async (raw, { objects }) => {
        const input = applyTripReplanProposalInput.parse(raw);
        assertTripRef(input.trip);
        const existing = await objects.read(input.trip);
        if (existing.revision !== input.revision) return false;
        const trip = parseTripObject(existing);
        if (trip.status === 'canceled' || trip.status === 'completed') return false;
        try {
          return resolveMatchingReplanCandidate(trip, input) !== null;
        } catch {
          return false;
        }
      },
    ],
    [
      toFunctionName(multiLegTripActions.applyReplanProposal),
      async (raw, context) => {
        const input = applyTripReplanProposalInput.parse(raw);
        assertTripRef(input.trip);
        if (!context.edit) {
          throw new Conflict('ApplyTripReplanProposal must be invoked as a published Action');
        }
        return context.edit(input.trip, async (graph) => {
          const existing = await graph.read(input.trip);
          if (existing.revision !== input.revision) {
            throw new Conflict(`MultiLegTrip revision mismatch (expected ${input.revision}, actual ${existing.revision})`);
          }
          const trip = parseTripObject(existing);
          if (trip.status === 'canceled' || trip.status === 'completed') {
            throw new Conflict(`Cannot apply replan proposal to a ${trip.status} MultiLegTrip`);
          }
          const matched = resolveMatchingReplanCandidate(trip, input);
          if (!matched) {
            throw new Conflict('Replan proposal termsDigest does not match the current MultiLegTrip state');
          }
          const { proposal, strategyKind } = matched;

          let recordedOutcome: PredictionOutcomeRecord | undefined;
          let verifiedInv: VerifiedReplanInvocation | undefined;
          let matchedRanked: ReplanScoreResponse['rankedCandidates'][number] | undefined;

          if (input.computeInvocationId) {
            verifiedInv = await verifyReplanComputeInvocation(graph, input.computeInvocationId, trip.id, {
              requireScoreResult: true,
            });
            matchedRanked = verifiedInv.scoreResult!.rankedCandidates.find(
              (cand) =>
                timingSafeHexEquals(cand.termsDigest, proposal.termsDigest) &&
                cand.strategyKind === strategyKind,
            );
            if (!matchedRanked) {
              throw new Conflict(
                `Proposal (${strategyKind}, ${proposal.termsDigest}) does not match any candidate scored by compute invocation '${input.computeInvocationId}'`,
              );
            }
            if (input.selectedRank !== undefined && input.selectedRank !== matchedRanked.rank) {
              throw new Conflict(
                `Supplied selectedRank ${input.selectedRank} contradicts persisted rank ${matchedRanked.rank} for compute invocation '${input.computeInvocationId}'`,
              );
            }
            if (
              input.predictedAdoptProbability !== undefined &&
              Math.abs(input.predictedAdoptProbability - matchedRanked.predictedAdoptProbability) > 1e-6
            ) {
              throw new Conflict(
                `Supplied predictedAdoptProbability ${input.predictedAdoptProbability} contradicts persisted score ${matchedRanked.predictedAdoptProbability} for compute invocation '${input.computeInvocationId}'`,
              );
            }
            if (
              input.riskScore !== undefined &&
              Math.abs(input.riskScore - matchedRanked.riskScore) > 1e-6
            ) {
              throw new Conflict(
                `Supplied riskScore ${input.riskScore} contradicts persisted riskScore ${matchedRanked.riskScore} for compute invocation '${input.computeInvocationId}'`,
              );
            }
            if (
              input.contributors !== undefined &&
              JSON.stringify(input.contributors) !== JSON.stringify(matchedRanked.contributors)
            ) {
              throw new Conflict(
                `Supplied contributors contradict persisted contributors for compute invocation '${input.computeInvocationId}'`,
              );
            }
            if (
              input.modelBindingId !== undefined &&
              verifiedInv.modelBindingId !== input.modelBindingId
            ) {
              throw new Conflict(
                `Supplied modelBindingId '${input.modelBindingId}' contradicts persisted binding '${verifiedInv.modelBindingId ?? '(none)'}' for compute invocation '${input.computeInvocationId}'`,
              );
            }
            const persistedDigest = verifiedInv.modelArtifactDigest ?? verifiedInv.scoreResult!.modelArtifactDigest;
            if (
              input.modelArtifactDigest !== undefined &&
              persistedDigest &&
              !timingSafeHexEquals(input.modelArtifactDigest, persistedDigest)
            ) {
              throw new Conflict(
                `Supplied modelArtifactDigest '${input.modelArtifactDigest}' does not match compute invocation digest '${persistedDigest}'`,
              );
            }
            const persistedModelName = verifiedInv.modelName ?? verifiedInv.scoreResult!.modelName;
            if (input.modelName !== undefined && persistedModelName && input.modelName !== persistedModelName) {
              throw new Conflict(
                `Supplied modelName '${input.modelName}' does not match compute invocation modelName '${persistedModelName}'`,
              );
            }
            const persistedModelVersion = verifiedInv.modelVersion ?? verifiedInv.scoreResult!.modelVersion;
            if (
              input.modelVersion !== undefined &&
              persistedModelVersion &&
              input.modelVersion !== persistedModelVersion
            ) {
              throw new Conflict(
                `Supplied modelVersion '${input.modelVersion}' does not match compute invocation modelVersion '${persistedModelVersion}'`,
              );
            }

            if (!graph.model.scenario) {
              const authoritativeRank = matchedRanked.rank;
              const authoritativeAdoptProb = matchedRanked.predictedAdoptProbability;
              const outcomeLabel = authoritativeRank === 1 ? 'adopted_rank_1' : 'adopted_lower_rank';
              const top1Hit = authoritativeRank === 1 ? 1 : 0;
              const rankRegret = Math.max(0, authoritativeRank - 1);
              const errorMetrics: Record<string, number> = {
                top1Hit,
                rankRegret,
                brierError: Math.round((1 - authoritativeAdoptProb) ** 2 * 1_000_000) / 1_000_000,
              };
              const idempotencyKey = `eigos:apply-replan:${compactTripKeyPart(trip.id)}:${proposal.termsDigest.slice(0, 16)}:${input.computeInvocationId.slice(0, 24)}`;
              const computeRegistry = new ComputeRegistry(graph.db);
              recordedOutcome = await computeRegistry.recordComputeOutcome(
                graph.access,
                graph.model,
                {
                  invocationId: input.computeInvocationId,
                  outcomeLabel,
                  actualValue: {
                    tripId: trip.id,
                    termsDigest: proposal.termsDigest,
                    strategyKind,
                    selectedRank: authoritativeRank,
                    adopted: true,
                    ...(matched.features ? { candidateFeatures: matched.features } : {}),
                  },
                  errorMetrics,
                  linkedObjectType: multiLegTripType,
                  linkedObjectId: trip.id,
                  ...(input.decisionId ? { decisionId: input.decisionId } : {}),
                  metadata: {
                    action: multiLegTripActions.applyReplanProposal,
                    tripRevision: existing.revision,
                    sourceLegId: input.legId,
                    strategyKind,
                  },
                  idempotencyKey,
                },
                graph.client,
              );
            }
          }

          const effectiveModelDigest = verifiedInv
            ? (recordedOutcome?.modelArtifactDigest ?? verifiedInv.modelArtifactDigest ?? verifiedInv.scoreResult!.modelArtifactDigest)
            : input.modelArtifactDigest;
          const effectiveModelName = verifiedInv
            ? (recordedOutcome?.modelName ?? verifiedInv.modelName ?? verifiedInv.scoreResult!.modelName)
            : input.modelName;
          const effectiveModelVersion = verifiedInv
            ? (recordedOutcome?.modelVersion ?? verifiedInv.modelVersion ?? verifiedInv.scoreResult!.modelVersion)
            : input.modelVersion;
          const effectiveModelBindingId = verifiedInv
            ? (verifiedInv.modelBindingId ?? undefined)
            : input.modelBindingId;
          const effectiveRank = matchedRanked ? matchedRanked.rank : input.selectedRank;
          const effectiveAdoptProb = matchedRanked
            ? matchedRanked.predictedAdoptProbability
            : input.predictedAdoptProbability;
          const effectiveRiskScore = matchedRanked ? matchedRanked.riskScore : input.riskScore;
          const effectiveContributors = matchedRanked ? matchedRanked.contributors : input.contributors;

          const nowIso = new Date().toISOString();
          const appliedProposal: TripReplanProposal = {
            ...proposal,
            status: 'applied',
            appliedAt: nowIso,
            ...(input.strategyKind !== undefined || input.computeInvocationId !== undefined
              ? { strategyKind }
              : {}),
            ...(effectiveRank !== undefined ? { rank: effectiveRank } : {}),
            ...(effectiveAdoptProb !== undefined ? { predictedAdoptProbability: effectiveAdoptProb } : {}),
            ...(effectiveRiskScore !== undefined ? { riskScore: effectiveRiskScore } : {}),
            ...(effectiveContributors !== undefined ? { contributors: effectiveContributors } : {}),
            ...(input.computeInvocationId !== undefined
              ? { computeInvocationId: input.computeInvocationId }
              : {}),
            ...(effectiveModelDigest ? { modelArtifactDigest: effectiveModelDigest } : {}),
            ...(effectiveModelName ? { modelName: effectiveModelName } : {}),
            ...(effectiveModelVersion ? { modelVersion: effectiveModelVersion } : {}),
            ...(effectiveModelBindingId ? { modelBindingId: effectiveModelBindingId } : {}),
          };
          const replanProposals = [...trip.replanProposals, appliedProposal].slice(-50);
          const hasErrorsAfter = proposal.warningsAfter.some((w) => w.severity === 'error');
          const nextStatus: MultiLegTripStatus = proposal.canceled || hasErrorsAfter ? 'disrupted' : 'active';
          await graph.edit(existing.ref, existing.revision, {
            legs: proposal.proposedLegs,
            warnings: proposal.warningsAfter,
            replanProposals,
            status: nextStatus,
            ...(input.computeInvocationId ? { lastComputeInvocationId: input.computeInvocationId } : {}),
            ...(effectiveModelDigest ? { lastModelArtifactDigest: effectiveModelDigest } : {}),
            ...(effectiveModelName ? { lastModelName: effectiveModelName } : {}),
            ...(effectiveModelVersion ? { lastModelVersion: effectiveModelVersion } : {}),
            ...(effectiveModelBindingId ? { lastModelBindingId: effectiveModelBindingId } : {}),
            updatedAt: nowIso,
          });
        });
      },
    ],
    [
      toFunctionName(multiLegTripActions.cancel),
      async (raw, context) => {
        const input = cancelMultiLegTripInput.parse(raw);
        assertTripRef(input.trip);
        if (!context.edit) {
          throw new Conflict('CancelMultiLegTrip must be invoked as a published Action');
        }
        return context.edit(input.trip, async (graph) => {
          const existing = await graph.read(input.trip);
          if (input.revision !== undefined && existing.revision !== input.revision) {
            throw new Conflict(`MultiLegTrip revision mismatch (expected ${input.revision}, actual ${existing.revision})`);
          }
          const trip = parseTripObject(existing);
          if (trip.status === 'canceled') return;
          if (trip.status === 'completed') {
            throw new Conflict('Cannot cancel a completed MultiLegTrip');
          }

          const targetInvocationId = input.computeInvocationId ?? trip.lastComputeInvocationId;
          if (targetInvocationId && (input.computeInvocationId !== undefined || !graph.model.scenario)) {
            await verifyReplanComputeInvocation(graph, targetInvocationId, trip.id);
          }
          if (!graph.model.scenario && targetInvocationId) {
            const idempotencyKey = `eigos:trip-canceled:${compactTripKeyPart(trip.id)}:r${existing.revision}:${targetInvocationId.slice(0, 24)}`;
            const computeRegistry = new ComputeRegistry(graph.db);
            await computeRegistry.recordComputeOutcome(
              graph.access,
              graph.model,
              {
                invocationId: targetInvocationId,
                outcomeLabel: 'trip_canceled',
                actualValue: {
                  tripId: trip.id,
                  previousStatus: trip.status,
                  canceled: true,
                  reason: input.reason ?? null,
                },
                errorMetrics: { canceled: 1 },
                linkedObjectType: multiLegTripType,
                linkedObjectId: trip.id,
                metadata: {
                  action: multiLegTripActions.cancel,
                  tripRevision: existing.revision,
                },
                idempotencyKey,
              },
              graph.client,
            );
          }

          await graph.edit(existing.ref, existing.revision, {
            status: 'canceled',
            updatedAt: new Date().toISOString(),
          });
        });
      },
    ],
    [
      toFunctionName(multiLegTripActions.recordReplanOutcome),
      async (raw, context) => {
        const input = recordTripReplanOutcomeInput.parse(raw);
        assertTripRef(input.trip);
        if (!context.edit) {
          throw new Conflict('RecordTripReplanOutcome must be invoked as a published Action');
        }
        return context.edit(input.trip, async (graph) => {
          const existing = await graph.read(input.trip);
          if (input.revision !== undefined && existing.revision !== input.revision) {
            throw new Conflict(`MultiLegTrip revision mismatch (expected ${input.revision}, actual ${existing.revision})`);
          }
          const trip = parseTripObject(existing);
          const targetInvocationId = input.computeInvocationId ?? trip.lastComputeInvocationId;
          if (!targetInvocationId) {
            throw new Conflict(
              'MultiLegTrip has no recorded computeInvocationId; supply computeInvocationId explicitly',
            );
          }

          const verifiedInv = await verifyReplanComputeInvocation(graph, targetInvocationId, trip.id);

          let recordedOutcome: (PredictionOutcomeRecord & { duplicate?: boolean }) | undefined;
          if (!graph.model.scenario) {
            const outcomeLabel =
              input.replanSucceeded && input.arrivedOnTime
                ? 'replan_succeeded_on_time'
                : input.replanSucceeded
                  ? 'replan_succeeded_late'
                  : 'replan_failed';
            const outcomeHash = digest([
              targetInvocationId,
              input.arrivedOnTime,
              input.actualBufferMinutes,
              input.replanSucceeded,
              input.decisionId ?? null,
              input.notes ?? null,
              input.observedAt ?? null,
            ]).slice(0, 20);
            const idempotencyKey =
              input.idempotencyKey ??
              `eigos:replan-outcome:${compactTripKeyPart(trip.id)}:${outcomeHash}:${targetInvocationId.slice(0, 24)}`;
            const computeRegistry = new ComputeRegistry(graph.db);
            recordedOutcome = await computeRegistry.recordComputeOutcome(
              graph.access,
              graph.model,
              {
                invocationId: targetInvocationId,
                outcomeLabel,
                actualValue: {
                  tripId: trip.id,
                  arrivedOnTime: input.arrivedOnTime,
                  actualBufferMinutes: input.actualBufferMinutes,
                  replanSucceeded: input.replanSucceeded,
                  ...(input.notes ? { notes: input.notes } : {}),
                },
                errorMetrics: {
                  arrivedOnTime: input.arrivedOnTime ? 1 : 0,
                  replanSucceeded: input.replanSucceeded ? 1 : 0,
                  actualBufferMinutes: input.actualBufferMinutes,
                  bufferShortfallMinutes: Math.max(0, 15 - input.actualBufferMinutes),
                },
                ...(input.observedAt ? { observedAt: input.observedAt } : {}),
                linkedObjectType: multiLegTripType,
                linkedObjectId: trip.id,
                ...(input.decisionId ? { decisionId: input.decisionId } : {}),
                metadata: {
                  action: multiLegTripActions.recordReplanOutcome,
                },
                idempotencyKey,
              },
              graph.client,
            );
          }

          const authoritativeModelDigest =
            recordedOutcome?.modelArtifactDigest ?? verifiedInv.modelArtifactDigest ?? undefined;
          const authoritativeModelName = recordedOutcome?.modelName ?? verifiedInv.modelName ?? undefined;
          const authoritativeModelVersion =
            recordedOutcome?.modelVersion ?? verifiedInv.modelVersion ?? undefined;
          const authoritativeModelBindingId = verifiedInv.modelBindingId ?? undefined;

          const alreadySynced =
            trip.lastComputeInvocationId === targetInvocationId &&
            (authoritativeModelDigest === undefined || trip.lastModelArtifactDigest === authoritativeModelDigest) &&
            (authoritativeModelName === undefined || trip.lastModelName === authoritativeModelName) &&
            (authoritativeModelVersion === undefined || trip.lastModelVersion === authoritativeModelVersion) &&
            (authoritativeModelBindingId === undefined ||
              trip.lastModelBindingId === authoritativeModelBindingId);

          if (recordedOutcome?.duplicate && alreadySynced) {
            return;
          }

          await graph.edit(existing.ref, existing.revision, {
            lastComputeInvocationId: targetInvocationId,
            ...(authoritativeModelDigest ? { lastModelArtifactDigest: authoritativeModelDigest } : {}),
            ...(authoritativeModelName ? { lastModelName: authoritativeModelName } : {}),
            ...(authoritativeModelVersion ? { lastModelVersion: authoritativeModelVersion } : {}),
            ...(authoritativeModelBindingId ? { lastModelBindingId: authoritativeModelBindingId } : {}),
            updatedAt: new Date().toISOString(),
          });
        });
      },
    ],
    [
      multiLegTripFunctionNames.validate,
      async (raw, { objects }): Promise<ValidateMultiLegTripResult> => {
        const { trip: tripRef } = multiLegTripRefInput.parse(raw);
        assertTripRef(tripRef);
        const existing = await objects.read(tripRef);
        const trip = parseTripObject(existing);
        const analysis = analyzeMultiLegTrip(trip);
        return {
          trip: existing.ref,
          tripId: trip.id,
          title: trip.title,
          status: trip.status,
          revision: existing.revision,
          ...analysis,
        };
      },
    ],
    [
      multiLegTripFunctionNames.simulateDelay,
      async (raw, { objects }) => {
        const input = simulateMultiLegTripDelayInput.parse(raw);
        assertTripRef(input.trip);
        const existing = await objects.read(input.trip);
        const trip = parseTripObject(existing);
        if (trip.status === 'canceled' || trip.status === 'completed') {
          throw new Conflict(`Cannot simulate delay on a ${trip.status} MultiLegTrip`);
        }
        const proposal = simulateTripLegShift({
          trip,
          legId: input.legId,
          newStartAt: input.newStartAt,
          newEndAt: input.newEndAt,
          canceled: input.canceled,
          reason: input.reason,
          lateCheckInThresholdLocal: input.lateCheckInThresholdLocal,
        });
        return {
          trip: existing.ref,
          revision: existing.revision,
          proposal,
        };
      },
    ],
    [
      multiLegTripFunctionNames.rankReplans,
      async (raw, context): Promise<RankMultiLegTripReplansResult> => {
        const input = rankMultiLegTripReplansInput.parse(raw);
        assertTripRef(input.trip);
        if (!context.compute) {
          throw new Conflict(
            'Governed ComputeRegistry bridge (context.compute) is unavailable for rankMultiLegTripReplans',
          );
        }
        const existing = await context.objects.read(input.trip);
        const trip = parseTripObject(existing);
        if (trip.status === 'canceled' || trip.status === 'completed') {
          throw new Conflict(`Cannot rank replanning strategies on a ${trip.status} MultiLegTrip`);
        }

        // Stage 1: generate up to 5 constraint-checked candidates + 12-dim feature vectors
        const candidates = generateMultiLegReplanCandidates(trip, {
          legId: input.legId,
          newStartAt: input.newStartAt,
          newEndAt: input.newEndAt,
          canceled: input.canceled,
          reason: input.reason,
          lateCheckInThresholdLocal: input.lateCheckInThresholdLocal,
          alternativeFlights: input.alternativeFlights,
          estimatedRebookCostCny: input.estimatedRebookCostCny,
          didiEstimateCny: input.didiEstimateCny,
          userPreferences: input.userPreferences,
        });
        if (candidates.length === 0) {
          throw new Conflict('Stage 1 candidate generator produced zero replanning candidates');
        }

        const candidateByKey = new Map<string, MultiLegReplanCandidate>(
          candidates.map((c) => [`${c.strategyKind}:${c.termsDigest}`, c]),
        );

        const computeInput = {
          featureSpecDigest: REPLAN_FEATURE_SPEC_DIGEST,
          tripSummary: {
            tripId: trip.id,
            homeTimeZone: trip.homeTimeZone,
            startDate: trip.startDate,
            endDate: trip.endDate,
            legCount: trip.legs.length,
            disruptionLegId: input.legId,
            canceled: input.canceled === true,
            reason: input.reason,
          },
          candidates: candidates.map((c) => ({
            strategyKind: c.strategyKind,
            strategyLabel: c.strategyLabel,
            termsDigest: c.termsDigest,
            features: c.features,
            estimatedIncrementalCostCny: c.estimatedIncrementalCostCny,
          })),
        };

        const endpointName = input.endpointName ?? DEFAULT_MULTILEG_REPLAN_ENDPOINT_NAME;
        const candidatesDigest = digest(computeInput.candidates).slice(0, 16);
        const idempotencyKey =
          input.idempotencyKey ??
          (context.operationId
            ? `eigos:rank-replan:${compactTripKeyPart(trip.id)}:r${existing.revision}:${digest([context.operationId, candidatesDigest]).slice(0, 24)}`
            : `eigos:rank-replan:${compactTripKeyPart(trip.id)}:r${existing.revision}:${candidatesDigest}:${randomUUID().slice(0, 12)}`);

        // Stage 2: governed external ML inference via Foundry ComputeRegistry (ZERO silent fallback)
        const invocation = await context.compute.invoke(endpointName, computeInput, {
          ...(input.endpointVersion ? { version: input.endpointVersion } : {}),
          idempotencyKey,
        });

        if (invocation.status !== 'succeeded') {
          throw new Conflict(
            `Compute endpoint "${endpointName}" invocation "${invocation.invocationId}" did not succeed (status=${invocation.status}${invocation.error ? `: ${invocation.error}` : ''})`,
          );
        }
        if (invocation.servedDigestMismatch) {
          throw new Conflict(
            `Compute endpoint "${endpointName}" served model artifact digest mismatch for invocation "${invocation.invocationId}"`,
          );
        }

        const scoreResp = replanScoreResponseSchema.parse(invocation.result);
        if (!timingSafeHexEquals(scoreResp.featureSpecDigest, REPLAN_FEATURE_SPEC_DIGEST)) {
          throw new Conflict(
            `Compute endpoint "${endpointName}" returned featureSpecDigest '${scoreResp.featureSpecDigest}' != runtime '${REPLAN_FEATURE_SPEC_DIGEST}'`,
          );
        }
        if (
          invocation.modelArtifactDigest &&
          !timingSafeHexEquals(scoreResp.modelArtifactDigest, invocation.modelArtifactDigest)
        ) {
          throw new Conflict(
            `Compute endpoint "${endpointName}" body modelArtifactDigest '${scoreResp.modelArtifactDigest}' does not match bound invocation digest '${invocation.modelArtifactDigest}'`,
          );
        }

        const authoritativeDigest = invocation.modelArtifactDigest ?? scoreResp.modelArtifactDigest;
        const authoritativeModelName = invocation.modelName ?? scoreResp.modelName;
        const authoritativeModelVersion = invocation.modelVersion ?? scoreResp.modelVersion;
        const authoritativeBindingId = invocation.modelBindingId ?? null;

        if (scoreResp.rankedCandidates.length !== candidates.length) {
          throw new Conflict(
            `Compute endpoint "${endpointName}" returned ${scoreResp.rankedCandidates.length} ranked candidate(s), expected ${candidates.length}`,
          );
        }
        const topRanked = scoreResp.rankedCandidates[0];
        if (!topRanked || topRanked.rank !== 1 || scoreResp.topStrategyKind !== topRanked.strategyKind) {
          throw new Conflict(
            `Compute endpoint "${endpointName}" returned inconsistent topStrategyKind '${scoreResp.topStrategyKind}' vs rank-1 candidate '${topRanked?.strategyKind ?? '(missing)'}' (rank=${topRanked?.rank ?? 'none'})`,
          );
        }

        const proposals: TripReplanProposal[] = [];
        const mergedCandidates: RankedTripReplanCandidateSummary[] = [];
        const seenCandidateKeys = new Set<string>();

        for (let idx = 0; idx < scoreResp.rankedCandidates.length; idx++) {
          const ranked = scoreResp.rankedCandidates[idx]!;
          if (ranked.rank !== idx + 1) {
            throw new Conflict(
              `Compute endpoint "${endpointName}" returned non-sequential rank ${ranked.rank} at position ${idx + 1}`,
            );
          }
          const candidateKey = `${ranked.strategyKind}:${ranked.termsDigest}`;
          if (seenCandidateKeys.has(candidateKey)) {
            throw new Conflict(
              `Compute endpoint "${endpointName}" returned duplicate candidate (${ranked.strategyKind}, ${ranked.termsDigest})`,
            );
          }
          const source = candidateByKey.get(candidateKey);
          if (!source) {
            throw new Conflict(
              `Compute endpoint "${endpointName}" returned unrecognized candidate (${ranked.strategyKind}, ${ranked.termsDigest})`,
            );
          }
          seenCandidateKeys.add(candidateKey);
          proposals.push({
            ...source.proposal,
            strategyKind: ranked.strategyKind,
            rank: ranked.rank,
            predictedAdoptProbability: ranked.predictedAdoptProbability,
            riskScore: ranked.riskScore,
            contributors: ranked.contributors,
            computeInvocationId: invocation.invocationId,
            modelArtifactDigest: authoritativeDigest,
            modelName: authoritativeModelName,
            modelVersion: authoritativeModelVersion,
            ...(authoritativeBindingId ? { modelBindingId: authoritativeBindingId } : {}),
          });
          mergedCandidates.push({
            rank: ranked.rank,
            strategyKind: ranked.strategyKind,
            strategyLabel: source.strategyLabel,
            termsDigest: source.termsDigest,
            logit: ranked.logit,
            calibratedLogit: ranked.calibratedLogit,
            predictedAdoptProbability: ranked.predictedAdoptProbability,
            riskScore: ranked.riskScore,
            contributors: ranked.contributors,
            features: source.features,
            analysis: source.analysis,
            estimatedIncrementalCostCny: source.estimatedIncrementalCostCny,
            handoffActions: source.handoffActions,
          });
        }
        if (seenCandidateKeys.size !== candidates.length) {
          throw new Conflict(
            `Compute endpoint "${endpointName}" returned ${seenCandidateKeys.size} unique candidate(s), expected ${candidates.length}`,
          );
        }

        return {
          trip: existing.ref,
          tripId: trip.id,
          revision: existing.revision,
          topStrategyKind: scoreResp.topStrategyKind,
          proposals,
          candidates: mergedCandidates,
          computeProvenance: {
            invocationId: invocation.invocationId,
            endpointId: invocation.endpointId,
            endpointRid: invocation.endpointRid,
            endpointName,
            modelArtifactDigest: authoritativeDigest,
            servedModelArtifactDigest: invocation.servedModelArtifactDigest ?? null,
            modelName: authoritativeModelName,
            modelVersion: authoritativeModelVersion,
            modelBindingId: authoritativeBindingId,
            featureSpecDigest: scoreResp.featureSpecDigest,
            latencyMs: scoreResp.latencyMs,
          },
        };
      },
    ],
    [
      multiLegTripFunctionNames.exportIcs,
      async (raw, { objects }): Promise<ExportMultiLegTripIcsResult> => {
        const input = exportMultiLegTripIcsInput.parse(raw);
        assertTripRef(input.trip);
        const existing = await objects.read(input.trip);
        const trip = parseTripObject(existing);
        const ics = buildMultiLegTripIcs(trip, input.generatedAt);
        return {
          trip: existing.ref,
          tripId: trip.id,
          title: trip.title,
          ...ics,
        };
      },
    ],
    [
      multiLegTripFunctionNames.buildHandoffs,
      async (raw, { objects }): Promise<BuildMultiLegTripHandoffsResult> => {
        const input = buildMultiLegTripHandoffsInput.parse(raw);
        assertTripRef(input.trip);
        const existing = await objects.read(input.trip);
        const trip = parseTripObject(existing);
        const bundle = generateMultiLegTripHandoffs(trip, { includeBooked: input.includeBooked });
        return {
          trip: existing.ref,
          ...bundle,
        };
      },
    ],
  ]);
}
