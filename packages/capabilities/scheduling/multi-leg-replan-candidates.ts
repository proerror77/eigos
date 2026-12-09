import { z } from 'zod';
import { Conflict, InvalidInput, digest } from '../../core/identity.js';
import {
  DEFAULT_MIN_BUFFER_AFTER_MINUTES,
  legIdSchema,
  multiLegTripStatusSchema,
  tripIdSchema,
  tripLegHandoffSchema,
  tripLegInputSchema,
  tripLegKindSchema,
  tripLegSchema,
  tripRemediationActionSchema,
  tripReplanProposalSchema,
  tripWarningSchema,
  type DidiRideEstimateHandoff,
  type MultiLegTripRecord,
  type TripLeg,
  type TripLegHandoff,
  type TripLegInput,
  type TripRemediation,
  type TripReplanProposal,
  type TripWarning,
} from '../../ontology/multi-leg-trip.js';
import { isoDate, isoTimestamp, localTime, sha256Digest, trimmedText } from '../../ontology/primitives.js';
import {
  analyzeMultiLegTrip,
  assertValidTimeZone,
  buildDinnerHandoff,
  buildFlightSearchHandoff,
  buildTransferRideHandoff,
  localDateInTimeZone,
  localDateTimeToUtcMs,
  normalizeTripLegs,
  simulateTripLegShift,
  sortTripLegs,
  type TripAnalysis,
} from './multi-leg-trip.js';

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const DEFAULT_LATE_CHECKIN_LOCAL = '22:00';
const COST_NORMALIZATION_SCALE_CNY = 1000;
const MAX_COST_RATIO = 5;
const MAX_SLACK_RATIO = 2;
const DEFAULT_NO_POST_FLIGHT_SLACK_RATIO = 1.5;
const SAFE_COMPRESSED_FLIGHT_BUFFER_MINUTES = 35;
const SAFE_COMPRESSED_NON_FLIGHT_BUFFER_MINUTES = 5;
const MIN_TRANSFER_DURATION_MINUTES = 20;
const MAX_TRANSFER_TRIM_MINUTES = 10;

const ms = (iso: string): number => Date.parse(iso);
const toIso = (epochMs: number): string => new Date(epochMs).toISOString();

function normalizeCity(city: string): string {
  return city
    .trim()
    .toLowerCase()
    .replace(/(?:市|特别行政区|市辖区)$/u, '')
    .replace(/\s+/g, ' ');
}

function legOriginCity(leg: TripLeg): string {
  if (leg.kind === 'flight' || leg.kind === 'transfer') {
    return leg.originCity ?? leg.city;
  }
  return leg.city;
}

function legDestinationCity(leg: TripLeg): string {
  if (leg.kind === 'flight' || leg.kind === 'transfer') {
    return leg.destinationCity ?? leg.city;
  }
  return leg.city;
}

function isPeerA2ADinner(leg: TripLeg): boolean {
  if (leg.kind !== 'dinner') return false;
  if (leg.externalRef?.coordinationSessionId) return true;
  const provider = leg.externalRef?.provider?.toLowerCase() ?? '';
  return provider.includes('peera2a') || provider.includes('peer_a2a') || provider.includes('peer-a2a');
}

function isLockedAnchor(leg: TripLeg): boolean {
  if (isPeerA2ADinner(leg)) return true;
  if (leg.kind === 'flight' && leg.bookingStatus === 'booked') return true;
  if (leg.kind === 'dinner' && leg.bookingStatus === 'booked') return true;
  return false;
}

function isFlexibleDeferrableLeg(leg: TripLeg): boolean {
  if (leg.kind !== 'dinner' && leg.kind !== 'activity') return false;
  if (isPeerA2ADinner(leg)) return false;
  return leg.bookingStatus !== 'booked' && leg.bookingStatus !== 'canceled';
}

function resolveHotelLatestCheckInMs(
  hotel: TripLeg,
  homeTimeZone: string,
  lateCheckInThresholdLocal = DEFAULT_LATE_CHECKIN_LOCAL,
): number {
  if (hotel.externalRef?.latestCheckInAt) {
    return ms(hotel.externalRef.latestCheckInAt);
  }
  const checkInDate = localDateInTimeZone(hotel.startAt, homeTimeZone);
  return localDateTimeToUtcMs(checkInDate, lateCheckInThresholdLocal, homeTimeZone);
}

function updateTransferHandoffTimes(
  leg: TripLeg,
  pickupAt: string,
  targetArrivalAt: string,
): DidiRideEstimateHandoff {
  if (leg.handoff?.kind === 'didi_ride_estimate') {
    return {
      ...leg.handoff,
      params: {
        ...leg.handoff.params,
        pickupAt,
        targetArrivalAt,
      },
    };
  }
  return buildTransferRideHandoff({ ...leg, startAt: pickupAt, endAt: targetArrivalAt });
}

export const replanStrategyKindSchema = z.enum([
  'cascade_shift_preserve_bookings',
  'buffer_compress_protect_anchor',
  'rebook_flight_handoff',
  'defer_flexible_leg',
  'hybrid_rebook_and_shift',
]);
export type ReplanStrategyKind = z.infer<typeof replanStrategyKindSchema>;

export const alternativeFlightOfferSchema = z.strictObject({
  flightNumber: trimmedText(32).optional(),
  carrier: trimmedText(60).optional(),
  departureAirport: trimmedText(16).optional(),
  arrivalAirport: trimmedText(16).optional(),
  startAt: isoTimestamp,
  endAt: isoTimestamp,
  priceCny: z.number().nonnegative().finite().optional(),
  incrementalCostCny: z.number().nonnegative().finite().optional(),
  bookingUrl: z.string().max(2000).optional(),
});
export type AlternativeFlightOffer = z.infer<typeof alternativeFlightOfferSchema>;

export const replanUserPreferencesSchema = z.strictObject({
  protectPeerA2ADinner: z.boolean().optional(),
  maxIncrementalCostCny: z.number().nonnegative().finite().optional(),
  preferAvoidRebooking: z.boolean().optional(),
  allowBufferCompression: z.boolean().optional(),
  allowDeferFlexibleLegs: z.boolean().optional(),
});
export type ReplanUserPreferences = z.infer<typeof replanUserPreferencesSchema>;

export const replanDisruptionInputSchema = z.strictObject({
  legId: legIdSchema,
  newStartAt: isoTimestamp.optional(),
  newEndAt: isoTimestamp.optional(),
  canceled: z.boolean().optional(),
  reason: trimmedText(300),
  lateCheckInThresholdLocal: localTime.optional(),
  alternativeFlights: z.array(alternativeFlightOfferSchema).max(10).optional(),
  estimatedRebookCostCny: z.number().nonnegative().finite().optional(),
  didiEstimateCny: z.number().nonnegative().finite().optional(),
  userPreferences: replanUserPreferencesSchema.optional(),
});
export type ReplanDisruptionInput = z.input<typeof replanDisruptionInputSchema>;
export type ParsedReplanDisruptionInput = z.infer<typeof replanDisruptionInputSchema>;

/** Accepts either a full MultiLegTripRecord or the core trip fields needed for candidate generation. */
export const replanTripInputSchema = z.object({
  id: tripIdSchema,
  title: trimmedText(200).optional(),
  homeTimeZone: trimmedText(64),
  startDate: isoDate,
  endDate: isoDate,
  status: multiLegTripStatusSchema.optional(),
  legs: z.array(tripLegInputSchema).min(1).max(30),
});
export type ReplanTripInput =
  | Pick<MultiLegTripRecord, 'id' | 'homeTimeZone' | 'startDate' | 'endDate' | 'legs'>
  | z.input<typeof replanTripInputSchema>;

export const REPLAN_FEATURE_NAMES = [
  'hard_error_count',
  'warning_count',
  'total_displacement_hours',
  'impacted_leg_ratio',
  'booked_leg_disruption_ratio',
  'a2a_dinner_impacted',
  'hotel_late_checkin_breach_hours',
  'min_post_flight_slack_ratio',
  'incremental_cost_ratio',
  'handoff_action_count',
  'is_cancellation_recovery',
  'delay_severity_norm',
] as const;

export type ReplanFeatureName = (typeof REPLAN_FEATURE_NAMES)[number];
export type ReplanFeatureVector = Record<ReplanFeatureName, number>;

export const REPLAN_FEATURE_SPEC = {
  version: 1,
  name: 'eigos-multileg-replan-features-v1',
  features: [
    { name: 'hard_error_count', unit: 'count', min: 0 },
    { name: 'warning_count', unit: 'count', min: 0 },
    { name: 'total_displacement_hours', unit: 'hours', min: 0 },
    { name: 'impacted_leg_ratio', unit: 'ratio', min: 0, max: 1 },
    { name: 'booked_leg_disruption_ratio', unit: 'ratio', min: 0, max: 1 },
    { name: 'a2a_dinner_impacted', unit: 'binary', min: 0, max: 1 },
    { name: 'hotel_late_checkin_breach_hours', unit: 'hours', min: 0 },
    { name: 'min_post_flight_slack_ratio', unit: 'ratio', min: 0, max: MAX_SLACK_RATIO },
    { name: 'incremental_cost_ratio', unit: 'ratio_per_1000_cny', min: 0, max: MAX_COST_RATIO },
    { name: 'handoff_action_count', unit: 'count', min: 0 },
    { name: 'is_cancellation_recovery', unit: 'binary', min: 0, max: 1 },
    { name: 'delay_severity_norm', unit: 'ratio_per_240m', min: 0, max: 1 },
  ],
} as const;

export const REPLAN_FEATURE_SPEC_DIGEST: string = digest(REPLAN_FEATURE_SPEC);

export const replanHandoffActionSchema = z.strictObject({
  legId: legIdSchema,
  legKind: tripLegKindSchema,
  action: tripRemediationActionSchema,
  summary: trimmedText(400),
  handoff: tripLegHandoffSchema.optional(),
  estimatedCostCny: z.number().nonnegative().finite().optional(),
});
export type ReplanHandoffAction = z.infer<typeof replanHandoffActionSchema>;

export const replanCandidateAnalysisSchema = z.strictObject({
  valid: z.boolean(),
  errorCount: z.number().int().nonnegative(),
  warningCount: z.number().int().nonnegative(),
  infoCount: z.number().int().nonnegative(),
  legCount: z.number().int().nonnegative(),
  activeLegCount: z.number().int().nonnegative(),
  citiesVisited: z.array(trimmedText(100)),
  errors: z.array(tripWarningSchema),
  warnings: z.array(tripWarningSchema),
  minPostFlightSlackMinutes: z.number().finite().nullable(),
  hotelLateCheckInBreachMinutes: z.number().nonnegative().finite(),
});
export type ReplanCandidateAnalysis = z.infer<typeof replanCandidateAnalysisSchema>;

export interface MultiLegReplanCandidate {
  strategyKind: ReplanStrategyKind;
  strategyLabel: string;
  termsDigest: string;
  proposal: TripReplanProposal;
  analysis: ReplanCandidateAnalysis;
  estimatedIncrementalCostCny: number;
  handoffActions: ReplanHandoffAction[];
  features: ReplanFeatureVector;
}

interface NormalizedTripContext {
  id: string;
  homeTimeZone: string;
  startDate: string;
  endDate: string;
  legs: TripLeg[];
}

interface ResolvedDisruption {
  target: TripLeg;
  isCanceled: boolean;
  origStartMs: number;
  origEndMs: number;
  origDurationMs: number;
  nextStartMs: number;
  nextEndMs: number;
  delayMinutes: number;
  lateThreshold: string;
}

function normalizeTripInput(trip: ReplanTripInput): NormalizedTripContext {
  const parsed = replanTripInputSchema.parse(trip);
  assertValidTimeZone(parsed.homeTimeZone);
  if (parsed.endDate < parsed.startDate) {
    throw new InvalidInput('MultiLegTrip endDate must be on or after startDate');
  }
  const legs = normalizeTripLegs(parsed.legs as readonly TripLegInput[]);
  return {
    id: parsed.id,
    homeTimeZone: parsed.homeTimeZone,
    startDate: parsed.startDate,
    endDate: parsed.endDate,
    legs,
  };
}

function resolveDisruption(
  trip: NormalizedTripContext,
  disruption: ParsedReplanDisruptionInput,
): ResolvedDisruption {
  const target = trip.legs.find((leg) => leg.legId === disruption.legId);
  if (!target) {
    throw new InvalidInput(`Trip leg '${disruption.legId}' not found in MultiLegTrip '${trip.id}'`);
  }
  if (target.bookingStatus === 'canceled') {
    throw new Conflict(`Trip leg '${target.legId}' is already canceled`);
  }
  const isCanceled = disruption.canceled === true;
  if (!isCanceled && !disruption.newStartAt && !disruption.newEndAt) {
    throw new InvalidInput('Provide newStartAt/newEndAt for a shift disruption, or set canceled=true');
  }

  const origStartMs = ms(target.startAt);
  const origEndMs = ms(target.endAt);
  const origDurationMs = origEndMs - origStartMs;

  let nextStartMs = origStartMs;
  let nextEndMs = origEndMs;
  if (!isCanceled) {
    if (disruption.newStartAt && disruption.newEndAt) {
      nextStartMs = ms(disruption.newStartAt);
      nextEndMs = ms(disruption.newEndAt);
    } else if (disruption.newStartAt) {
      nextStartMs = ms(disruption.newStartAt);
      nextEndMs = nextStartMs + origDurationMs;
    } else if (disruption.newEndAt) {
      nextEndMs = ms(disruption.newEndAt);
      nextStartMs = origStartMs + (nextEndMs - origEndMs);
    }
    if (!Number.isFinite(nextStartMs) || !Number.isFinite(nextEndMs) || nextEndMs <= nextStartMs) {
      throw new InvalidInput('Disruption newEndAt must be strictly after newStartAt');
    }
  }

  const delayMinutes = isCanceled ? 0 : Math.round((nextEndMs - origEndMs) / MINUTE_MS);
  return {
    target,
    isCanceled,
    origStartMs,
    origEndMs,
    origDurationMs,
    nextStartMs,
    nextEndMs,
    delayMinutes,
    lateThreshold: disruption.lateCheckInThresholdLocal ?? DEFAULT_LATE_CHECKIN_LOCAL,
  };
}

function computePostFlightSlackMetrics(
  originalLegs: readonly TripLeg[],
  proposedLegs: readonly TripLeg[],
): { minSlackMinutes: number | null; minSlackRatio: number } {
  const origById = new Map<string, TripLeg>(originalLegs.map((leg) => [leg.legId, leg]));
  const nonHotelActive = sortTripLegs(proposedLegs).filter(
    (leg) => leg.bookingStatus !== 'canceled' && leg.kind !== 'hotel',
  );

  let minSlackMinutes: number | null = null;
  let minSlackRatio = DEFAULT_NO_POST_FLIGHT_SLACK_RATIO;

  for (let i = 0; i < nonHotelActive.length - 1; i++) {
    const prev = nonHotelActive[i]!;
    const next = nonHotelActive[i + 1]!;
    if (prev.kind !== 'flight') continue;

    const gapMinutes = (ms(next.startAt) - ms(prev.endAt)) / MINUTE_MS;
    // Ignore overnight / next-day gaps (> 6h) when measuring tight post-flight turnaround slack
    if (gapMinutes > 360) continue;

    const origFlight = origById.get(prev.legId);
    const nominalBuffer = Math.max(
      DEFAULT_MIN_BUFFER_AFTER_MINUTES.flight,
      origFlight?.minBufferAfterMinutes ?? prev.minBufferAfterMinutes,
    );
    const ratio = Math.max(0, Math.min(MAX_SLACK_RATIO, gapMinutes / nominalBuffer));
    if (minSlackMinutes === null || gapMinutes < minSlackMinutes) {
      minSlackMinutes = Math.round(gapMinutes * 100) / 100;
    }
    if (ratio < minSlackRatio) {
      minSlackRatio = ratio;
    }
  }

  return {
    minSlackMinutes,
    minSlackRatio: Math.round(minSlackRatio * 10_000) / 10_000,
  };
}

function computeHotelLateCheckInBreachMinutes(
  trip: Pick<NormalizedTripContext, 'homeTimeZone'>,
  proposedLegs: readonly TripLeg[],
  lateCheckInThresholdLocal: string,
): number {
  const ordered = sortTripLegs(proposedLegs);
  const activeLegs = ordered.filter((leg) => leg.bookingStatus !== 'canceled');
  const nonHotelLegs = activeLegs.filter((leg) => leg.kind !== 'hotel');
  const hotelLegs = activeLegs.filter((leg) => leg.kind === 'hotel');

  let totalBreachMinutes = 0;
  for (const hotel of hotelLegs) {
    const checkInDate = localDateInTimeZone(hotel.startAt, trip.homeTimeZone);
    const latestCheckInMs = resolveHotelLatestCheckInMs(hotel, trip.homeTimeZone, lateCheckInThresholdLocal);
    const sameCitySameDayArrivals = nonHotelLegs.filter(
      (leg) =>
        (leg.kind === 'transfer' || leg.kind === 'flight') &&
        normalizeCity(legDestinationCity(leg)) === normalizeCity(hotel.city) &&
        localDateInTimeZone(leg.endAt, trip.homeTimeZone) === checkInDate,
    );
    if (sameCitySameDayArrivals.length === 0) continue;

    const firstFlight = sameCitySameDayArrivals.find((leg) => leg.kind === 'flight');
    const transferAfterFlight = firstFlight
      ? sameCitySameDayArrivals.find((leg) => leg.kind === 'transfer' && ms(leg.startAt) >= ms(firstFlight.endAt))
      : sameCitySameDayArrivals.find((leg) => leg.kind === 'transfer');
    const hotelArrivalLeg = transferAfterFlight ?? firstFlight ?? sameCitySameDayArrivals[0]!;
    const estimatedArrivalMs =
      hotelArrivalLeg.kind === 'flight'
        ? ms(hotelArrivalLeg.endAt) + hotelArrivalLeg.minBufferAfterMinutes * MINUTE_MS
        : ms(hotelArrivalLeg.endAt);

    if (estimatedArrivalMs > latestCheckInMs) {
      totalBreachMinutes += (estimatedArrivalMs - latestCheckInMs) / MINUTE_MS;
    }
  }

  return Math.round(totalBreachMinutes * 100) / 100;
}

function buildCandidateAnalysis(
  trip: NormalizedTripContext,
  proposedLegs: readonly TripLeg[],
  lateThreshold: string,
): { analysis: ReplanCandidateAnalysis; rawAnalysis: TripAnalysis } {
  const rawAnalysis = analyzeMultiLegTrip(
    {
      homeTimeZone: trip.homeTimeZone,
      startDate: trip.startDate,
      endDate: trip.endDate,
      legs: [...proposedLegs],
    },
    { lateCheckInThresholdLocal: lateThreshold },
  );
  const { minSlackMinutes } = computePostFlightSlackMetrics(trip.legs, proposedLegs);
  const hotelLateCheckInBreachMinutes = computeHotelLateCheckInBreachMinutes(trip, proposedLegs, lateThreshold);
  const errors = rawAnalysis.warnings.filter((w) => w.severity === 'error');
  return {
    rawAnalysis,
    analysis: {
      ...rawAnalysis,
      errors,
      minPostFlightSlackMinutes: minSlackMinutes,
      hotelLateCheckInBreachMinutes,
    },
  };
}

function computeProposalTermsDigest(params: {
  tripId: string;
  sourceLegId: string;
  reason: string;
  canceled: boolean;
  requestedStartAt: string | null;
  requestedEndAt: string | null;
  remediations: readonly TripRemediation[];
  proposedLegs: readonly TripLeg[];
}): string {
  return digest({
    version: 1,
    tripId: params.tripId,
    sourceLegId: params.sourceLegId,
    reason: params.reason,
    canceled: params.canceled,
    requestedStartAt: params.requestedStartAt,
    requestedEndAt: params.requestedEndAt,
    remediations: params.remediations,
    proposedLegs: params.proposedLegs,
  });
}

function buildProposalObject(params: {
  trip: NormalizedTripContext;
  sourceLegId: string;
  reason: string;
  canceled: boolean;
  requestedStartAt: string | null;
  requestedEndAt: string | null;
  deltaMinutes: number;
  impactedLegIds: string[];
  remediations: TripRemediation[];
  proposedLegs: TripLeg[];
  warningsBefore: TripWarning[];
  warningsAfter: TripWarning[];
}): TripReplanProposal {
  const sortedLegs = sortTripLegs(params.proposedLegs);
  const termsDigest = computeProposalTermsDigest({
    tripId: params.trip.id,
    sourceLegId: params.sourceLegId,
    reason: params.reason,
    canceled: params.canceled,
    requestedStartAt: params.requestedStartAt,
    requestedEndAt: params.requestedEndAt,
    remediations: params.remediations,
    proposedLegs: sortedLegs,
  });
  const proposalId = `prop-${digest(['MultiLegTripReplanProposal', params.trip.id, termsDigest]).slice(0, 20)}`;
  return tripReplanProposalSchema.parse({
    proposalId,
    tripId: params.trip.id,
    sourceLegId: params.sourceLegId,
    reason: params.reason,
    canceled: params.canceled,
    requestedStartAt: params.requestedStartAt,
    requestedEndAt: params.requestedEndAt,
    deltaMinutes: params.deltaMinutes,
    impactedLegIds: params.impactedLegIds,
    remediations: params.remediations,
    proposedLegs: sortedLegs,
    warningsBefore: params.warningsBefore,
    warningsAfter: params.warningsAfter,
    termsDigest,
    status: 'proposed',
    appliedAt: null,
  });
}

function deriveHandoffActions(
  remediations: readonly TripRemediation[],
  rebookCostCny: number,
  transferDeltaCostCny: number,
): ReplanHandoffAction[] {
  const actions: ReplanHandoffAction[] = [];
  for (const rem of remediations) {
    let estimatedCostCny: number | undefined;
    if (rem.action === 'rebook_flight_handoff') {
      estimatedCostCny = rebookCostCny;
    } else if (rem.action === 'shift_transfer' && rem.minutesShifted !== 0) {
      estimatedCostCny = transferDeltaCostCny;
    } else {
      estimatedCostCny = 0;
    }
    actions.push({
      legId: rem.legId,
      legKind: rem.legKind,
      action: rem.action,
      summary: rem.summary,
      ...(rem.handoff !== undefined ? { handoff: rem.handoff } : {}),
      ...(estimatedCostCny !== undefined ? { estimatedCostCny } : {}),
    });
  }
  return actions;
}

function estimateCascadeIncrementalCost(
  remediations: readonly TripRemediation[],
  disruption: ParsedReplanDisruptionInput,
): { totalCostCny: number; rebookCostCny: number; transferDeltaCostCny: number } {
  const transferDeltaCostCny =
    disruption.didiEstimateCny !== undefined ? Math.round(disruption.didiEstimateCny * 0.15) : 25;
  const rebookCostCny = disruption.estimatedRebookCostCny ?? 680;

  let total = 0;
  for (const rem of remediations) {
    if (rem.action === 'shift_transfer' && rem.minutesShifted !== 0) {
      total += transferDeltaCostCny;
    } else if (rem.action === 'rebook_flight_handoff' && rem.minutesShifted !== 0) {
      // Only charge rebook cost when the strategy actively rebooks a conflicting downstream flight
      total += rebookCostCny;
    }
  }
  return { totalCostCny: Math.round(total), rebookCostCny, transferDeltaCostCny };
}

function appendHotelLateCheckInRemediations(params: {
  trip: NormalizedTripContext;
  targetDestinationCity: string;
  targetDateLocal: string;
  estimatedHotelArrivalMs: number;
  lateThreshold: string;
  markImpacted: (id: string) => void;
  remediations: TripRemediation[];
}): void {
  const hotelArrivalDateLocal = localDateInTimeZone(toIso(params.estimatedHotelArrivalMs), params.trip.homeTimeZone);
  const activeHotels = params.trip.legs.filter((leg) => leg.kind === 'hotel' && leg.bookingStatus !== 'canceled');
  for (const hotel of activeHotels) {
    if (normalizeCity(hotel.city) !== normalizeCity(params.targetDestinationCity)) continue;
    const checkInDate = localDateInTimeZone(hotel.startAt, params.trip.homeTimeZone);
    if (checkInDate !== params.targetDateLocal && checkInDate !== hotelArrivalDateLocal) continue;
    if (ms(hotel.endAt) <= params.estimatedHotelArrivalMs) continue;

    const latestCheckInMs = resolveHotelLatestCheckInMs(hotel, params.trip.homeTimeZone, params.lateThreshold);
    if (params.estimatedHotelArrivalMs > latestCheckInMs) {
      const lateMinutes = Math.round((params.estimatedHotelArrivalMs - latestCheckInMs) / MINUTE_MS);
      params.markImpacted(hotel.legId);
      params.remediations.push({
        legId: hotel.legId,
        legKind: hotel.kind,
        action: 'notify_hotel_late_checkin',
        summary: `Estimated arrival at '${hotel.title}' (${toIso(params.estimatedHotelArrivalMs)}) breaches late check-in threshold (${toIso(latestCheckInMs)}) by ${lateMinutes} min; notify hotel front desk.`,
        previousStartAt: hotel.startAt,
        previousEndAt: hotel.endAt,
        proposedStartAt: hotel.startAt,
        proposedEndAt: hotel.endAt,
        minutesShifted: 0,
        estimatedArrivalAt: toIso(params.estimatedHotelArrivalMs),
        latestCheckInAt: toIso(latestCheckInMs),
      });
    }
  }
}

interface CascadeSimulationOptions {
  compressBuffers: boolean;
  trimTransferForAnchor: boolean;
  deferFlexibleLegs: boolean;
}

function findNextConflictFreeSlotInCity(
  trip: NormalizedTripContext,
  legToDefer: TripLeg,
  currentLegs: readonly TripLeg[],
  earliestStartMs: number,
): { startMs: number; endMs: number } | null {
  const durationMs = ms(legToDefer.endAt) - ms(legToDefer.startAt);
  const targetCityNorm = normalizeCity(legToDefer.city);
  const nonHotelOthers = sortTripLegs(currentLegs).filter(
    (leg) =>
      leg.legId !== legToDefer.legId &&
      leg.bookingStatus !== 'canceled' &&
      leg.kind !== 'hotel',
  );

  // Determine the latest instant the traveler remains in targetCity (before an outbound inter-city leg leaves targetCity)
  const tripEndLimitMs = localDateTimeToUtcMs(trip.endDate, '22:30', trip.homeTimeZone);
  let cityExitLimitMs = tripEndLimitMs;
  for (const leg of nonHotelOthers) {
    if (ms(leg.startAt) < earliestStartMs) continue;
    const origNorm = normalizeCity(legOriginCity(leg));
    const destNorm = normalizeCity(legDestinationCity(leg));
    if (origNorm === targetCityNorm && destNorm !== targetCityNorm) {
      cityExitLimitMs = Math.min(cityExitLimitMs, ms(leg.startAt) - legToDefer.minBufferAfterMinutes * MINUTE_MS);
      break;
    }
  }

  // Candidate start windows: same evening later, then next day morning / lunch / afternoon / early evening
  const baseDate = localDateInTimeZone(toIso(earliestStartMs), trip.homeTimeZone);
  const nextDateMs = Date.parse(`${baseDate}T00:00:00Z`) + DAY_MS;
  const nextDate = new Date(nextDateMs).toISOString().slice(0, 10);

  const candidateStarts: number[] = [];
  // Try after each downstream leg on the same day or next day
  const stepMs = 30 * MINUTE_MS;
  const roundedEarliest = Math.ceil(earliestStartMs / stepMs) * stepMs;
  for (let t = roundedEarliest; t + durationMs <= cityExitLimitMs; t += stepMs) {
    const localDate = localDateInTimeZone(toIso(t), trip.homeTimeZone);
    if (localDate !== baseDate && localDate !== nextDate) break;
    // Avoid unreasonable middle-of-night hours (23:00 - 08:30)
    const hhMm = toLocalHourMinuteNumber(t, trip.homeTimeZone);
    const endHhMm = toLocalHourMinuteNumber(t + durationMs, trip.homeTimeZone);
    if (hhMm < 830 || hhMm >= 2200 || endHhMm > 2330 || endHhMm < hhMm) continue;
    candidateStarts.push(t);
  }

  for (const candStart of candidateStarts) {
    const candEnd = candStart + durationMs;
    const fitsWithoutConflict = nonHotelOthers.every((other) => {
      const oStart = ms(other.startAt);
      const oEnd = ms(other.endAt);
      const bufferAfterOther = other.minBufferAfterMinutes * MINUTE_MS;
      const bufferAfterCand = legToDefer.minBufferAfterMinutes * MINUTE_MS;
      return candEnd + bufferAfterCand <= oStart || candStart >= oEnd + bufferAfterOther;
    });
    if (!fitsWithoutConflict) continue;

    // Verify city continuity with immediately preceding and following non-hotel legs
    const prevLeg = [...nonHotelOthers].reverse().find((other) => ms(other.endAt) <= candStart);
    const nextLeg = nonHotelOthers.find((other) => ms(other.startAt) >= candEnd);
    const prevOk = !prevLeg || normalizeCity(legDestinationCity(prevLeg)) === targetCityNorm;
    const nextOk = !nextLeg || normalizeCity(legOriginCity(nextLeg)) === targetCityNorm;
    if (prevOk && nextOk) {
      return { startMs: candStart, endMs: candEnd };
    }
  }

  return null;
}

function toLocalHourMinuteNumber(epochMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(epochMs));
  const hh = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
  const mm = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  return (hh === 24 ? 0 : hh) * 100 + mm;
}

function runCustomCascade(params: {
  trip: NormalizedTripContext;
  target: TripLeg;
  updatedTarget: TripLeg;
  origStartMs: number;
  origEndMs: number;
  reason: string;
  lateThreshold: string;
  warningsBefore: TripWarning[];
  initialRemediations: TripRemediation[];
  options: CascadeSimulationOptions;
}): {
  proposal: TripReplanProposal;
  transferredCount: number;
  compressedCount: number;
  deferredCount: number;
  downstreamFlightRebooked: boolean;
} {
  const { trip, target, updatedTarget, origStartMs, origEndMs, reason, lateThreshold, warningsBefore, options } =
    params;

  const updatedById = new Map<string, TripLeg>(trip.legs.map((leg) => [leg.legId, structuredClone(leg)]));
  const remediations: TripRemediation[] = [...params.initialRemediations];
  const impactedLegIds: string[] = [];
  const markImpacted = (id: string) => {
    if (!impactedLegIds.includes(id)) impactedLegIds.push(id);
  };

  let effectiveTarget: TripLeg = structuredClone(updatedTarget);
  let compressedCount = 0;
  let transferredCount = 0;
  let deferredCount = 0;
  let downstreamFlightRebooked = false;

  if (options.compressBuffers) {
    const safeMin =
      effectiveTarget.kind === 'flight'
        ? Math.min(effectiveTarget.minBufferAfterMinutes, SAFE_COMPRESSED_FLIGHT_BUFFER_MINUTES)
        : Math.min(effectiveTarget.minBufferAfterMinutes, SAFE_COMPRESSED_NON_FLIGHT_BUFFER_MINUTES);
    if (safeMin < effectiveTarget.minBufferAfterMinutes) {
      effectiveTarget = { ...effectiveTarget, minBufferAfterMinutes: safeMin };
      compressedCount += 1;
    }
  }

  updatedById.set(target.legId, effectiveTarget);
  markImpacted(target.legId);

  const nextStartMs = ms(effectiveTarget.startAt);
  const nextEndMs = ms(effectiveTarget.endAt);
  const deltaMinutes = Math.round((nextEndMs - origEndMs) / MINUTE_MS);
  const targetDestinationCity = legDestinationCity(effectiveTarget);
  const targetDateLocal = localDateInTimeZone(effectiveTarget.endAt, trip.homeTimeZone);

  let frontierEndMs = nextEndMs;
  let frontierReadyMs = nextEndMs + effectiveTarget.minBufferAfterMinutes * MINUTE_MS;
  let estimatedHotelArrivalMs = effectiveTarget.kind === 'flight' ? frontierReadyMs : nextEndMs;
  const hotelArrivalDateLocal = localDateInTimeZone(toIso(estimatedHotelArrivalMs), trip.homeTimeZone);

  const downstreamNonHotel = trip.legs.filter(
    (leg) =>
      leg.legId !== target.legId &&
      leg.bookingStatus !== 'canceled' &&
      leg.kind !== 'hotel' &&
      ms(leg.startAt) >= origStartMs,
  );

  // Identify next locked anchor on the same day so buffer compression knows when trimming transfer helps
  const firstLockedAnchor = downstreamNonHotel.find(
    (leg) => isLockedAnchor(leg) && localDateInTimeZone(leg.startAt, trip.homeTimeZone) === targetDateLocal,
  );

  let firstDestinationTransferHandled = false;
  for (const leg of downstreamNonHotel) {
    const legStartMs = ms(leg.startAt);
    const legEndMs = ms(leg.endAt);
    let legDurationMs = legEndMs - legStartMs;
    let effectiveBufferAfter = leg.minBufferAfterMinutes;
    if (options.compressBuffers) {
      const safeMin =
        leg.kind === 'flight'
          ? Math.min(leg.minBufferAfterMinutes, SAFE_COMPRESSED_FLIGHT_BUFFER_MINUTES)
          : Math.min(leg.minBufferAfterMinutes, SAFE_COMPRESSED_NON_FLIGHT_BUFFER_MINUTES);
      if (safeMin < leg.minBufferAfterMinutes) {
        effectiveBufferAfter = safeMin;
        compressedCount += 1;
      }
    }

    if (legStartMs < frontierReadyMs) {
      // Strategy 4: defer flexible unbooked dinner/activity legs instead of cascading them late
      if (options.deferFlexibleLegs && isFlexibleDeferrableLeg(leg)) {
        const currentLegs = [...updatedById.values()];
        const slot = findNextConflictFreeSlotInCity(trip, leg, currentLegs, frontierReadyMs + 90 * MINUTE_MS);
        markImpacted(leg.legId);
        deferredCount += 1;

        if (slot) {
          const proposedStartAt = toIso(slot.startMs);
          const proposedEndAt = toIso(slot.endMs);
          const shiftMin = Math.round((slot.startMs - legStartMs) / MINUTE_MS);
          if (leg.kind === 'dinner') {
            const dinnerHandoff = buildDinnerHandoff({ ...leg, startAt: proposedStartAt, endAt: proposedEndAt }, trip.homeTimeZone);
            updatedById.set(leg.legId, {
              ...leg,
              startAt: proposedStartAt,
              endAt: proposedEndAt,
              bookingStatus: 'planned',
              handoff: dinnerHandoff,
            });
            remediations.push({
              legId: leg.legId,
              legKind: leg.kind,
              action: 'reschedule_dinner',
              summary: `Defer flexible dinner '${leg.title}' to open window ${proposedStartAt}..${proposedEndAt} to protect core arrival transfers and hotel check-in.`,
              previousStartAt: leg.startAt,
              previousEndAt: leg.endAt,
              proposedStartAt,
              proposedEndAt,
              minutesShifted: shiftMin,
              handoff: dinnerHandoff,
            });
          } else {
            updatedById.set(leg.legId, {
              ...leg,
              startAt: proposedStartAt,
              endAt: proposedEndAt,
            });
            remediations.push({
              legId: leg.legId,
              legKind: leg.kind,
              action: 'shift_activity',
              summary: `Defer flexible activity '${leg.title}' to open window ${proposedStartAt}..${proposedEndAt} to protect core itinerary anchors.`,
              previousStartAt: leg.startAt,
              previousEndAt: leg.endAt,
              proposedStartAt,
              proposedEndAt,
              minutesShifted: shiftMin,
            });
          }
          continue;
        }

        // No safe same-city slot before leaving city: gracefully drop unbooked flexible leg
        updatedById.set(leg.legId, {
          ...leg,
          bookingStatus: 'canceled',
        });
        remediations.push({
          legId: leg.legId,
          legKind: leg.kind,
          action: leg.kind === 'dinner' ? 'reschedule_dinner' : 'shift_activity',
          summary: `Defer unbooked flexible ${leg.kind} '${leg.title}' out of this tight trip window to protect core flights and hotel check-in.`,
          previousStartAt: leg.startAt,
          previousEndAt: leg.endAt,
          proposedStartAt: leg.startAt,
          proposedEndAt: leg.endAt,
          minutesShifted: 0,
        });
        continue;
      }

      // Strategy 2: optionally trim a ground transfer slightly (express route) if it helps keep a locked anchor or hotel check-in on time
      if (options.trimTransferForAnchor && leg.kind === 'transfer') {
        const minDurMs = MIN_TRANSFER_DURATION_MINUTES * MINUTE_MS;
        const maxTrimMs = Math.min(MAX_TRANSFER_TRIM_MINUTES * MINUTE_MS, Math.max(0, legDurationMs - minDurMs));
        if (maxTrimMs > 0) {
          const anchorLimit = firstLockedAnchor ? ms(firstLockedAnchor.startAt) - effectiveBufferAfter * MINUTE_MS : null;
          if (anchorLimit !== null && frontierReadyMs + legDurationMs > anchorLimit) {
            const neededTrim = Math.min(maxTrimMs, frontierReadyMs + legDurationMs - anchorLimit);
            legDurationMs -= neededTrim;
            compressedCount += 1;
          } else if (deltaMinutes >= 30) {
            legDurationMs -= maxTrimMs;
            compressedCount += 1;
          }
        }
      }

      const proposedStartMs = frontierReadyMs;
      const proposedEndMs = proposedStartMs + legDurationMs;
      const proposedStartAt = toIso(proposedStartMs);
      const proposedEndAt = toIso(proposedEndMs);
      const shiftMin = Math.round((proposedStartMs - legStartMs) / MINUTE_MS);

      markImpacted(leg.legId);

      if (leg.kind === 'transfer') {
        transferredCount += 1;
        const updatedHandoff = updateTransferHandoffTimes(leg, proposedStartAt, proposedEndAt);
        updatedById.set(leg.legId, {
          ...leg,
          startAt: proposedStartAt,
          endAt: proposedEndAt,
          minBufferAfterMinutes: effectiveBufferAfter,
          bookingStatus: 'handoff_ready',
          handoff: updatedHandoff,
        });
        remediations.push({
          legId: leg.legId,
          legKind: leg.kind,
          action: 'shift_transfer',
          summary: `Shift ground transfer '${leg.title}' by +${shiftMin} min to ${proposedStartAt}..${proposedEndAt}${options.compressBuffers ? ' with safe compressed buffer' : ''}.`,
          previousStartAt: leg.startAt,
          previousEndAt: leg.endAt,
          proposedStartAt,
          proposedEndAt,
          minutesShifted: shiftMin,
          handoff: updatedHandoff,
        });
        if (
          !firstDestinationTransferHandled &&
          normalizeCity(legDestinationCity(leg)) === normalizeCity(targetDestinationCity) &&
          localDateInTimeZone(proposedEndAt, trip.homeTimeZone) === hotelArrivalDateLocal
        ) {
          estimatedHotelArrivalMs = proposedEndMs;
          firstDestinationTransferHandled = true;
        }
      } else if (leg.kind === 'dinner') {
        const dinnerHandoff = buildDinnerHandoff({ ...leg, startAt: proposedStartAt, endAt: proposedEndAt }, trip.homeTimeZone);
        updatedById.set(leg.legId, {
          ...leg,
          startAt: proposedStartAt,
          endAt: proposedEndAt,
          minBufferAfterMinutes: effectiveBufferAfter,
          bookingStatus: 'planned',
          handoff: dinnerHandoff,
        });
        remediations.push({
          legId: leg.legId,
          legKind: leg.kind,
          action: 'reschedule_dinner',
          summary: `Reschedule dinner '${leg.title}' by +${shiftMin} min to ${proposedStartAt}..${proposedEndAt}${leg.externalRef?.coordinationSessionId ? ` (re-confirm Peer A2A session ${leg.externalRef.coordinationSessionId})` : ''}.`,
          previousStartAt: leg.startAt,
          previousEndAt: leg.endAt,
          proposedStartAt,
          proposedEndAt,
          minutesShifted: shiftMin,
          handoff: dinnerHandoff,
        });
      } else if (leg.kind === 'flight') {
        downstreamFlightRebooked = true;
        const rebookedLeg: TripLeg = {
          ...leg,
          startAt: proposedStartAt,
          endAt: proposedEndAt,
          minBufferAfterMinutes: effectiveBufferAfter,
          bookingStatus: 'handoff_ready',
        };
        const flightHandoff = buildFlightSearchHandoff(rebookedLeg, trip.homeTimeZone);
        updatedById.set(leg.legId, { ...rebookedLeg, handoff: flightHandoff });
        remediations.push({
          legId: leg.legId,
          legKind: leg.kind,
          action: 'rebook_flight_handoff',
          summary: `Downstream flight '${leg.title}' conflicts with delayed arrival; rebook via Route 1 FlyAI flight search handoff at or after ${proposedStartAt}.`,
          previousStartAt: leg.startAt,
          previousEndAt: leg.endAt,
          proposedStartAt,
          proposedEndAt,
          minutesShifted: shiftMin,
          handoff: flightHandoff,
        });
      } else {
        updatedById.set(leg.legId, {
          ...leg,
          startAt: proposedStartAt,
          endAt: proposedEndAt,
          minBufferAfterMinutes: effectiveBufferAfter,
        });
        remediations.push({
          legId: leg.legId,
          legKind: leg.kind,
          action: 'shift_activity',
          summary: `Shift activity '${leg.title}' by +${shiftMin} min to ${proposedStartAt}..${proposedEndAt}.`,
          previousStartAt: leg.startAt,
          previousEndAt: leg.endAt,
          proposedStartAt,
          proposedEndAt,
          minutesShifted: shiftMin,
        });
      }

      frontierEndMs = proposedEndMs;
      frontierReadyMs = proposedEndMs + effectiveBufferAfter * MINUTE_MS;
    } else {
      // Unshifted leg: if we compressed buffer on this leg, still record the updated buffer only if needed by a later leg
      if (legEndMs > frontierEndMs) {
        frontierEndMs = legEndMs;
        frontierReadyMs = legEndMs + effectiveBufferAfter * MINUTE_MS;
        if (effectiveBufferAfter !== leg.minBufferAfterMinutes) {
          updatedById.set(leg.legId, { ...leg, minBufferAfterMinutes: effectiveBufferAfter });
        }
      }
      if (
        !firstDestinationTransferHandled &&
        leg.kind === 'transfer' &&
        normalizeCity(legDestinationCity(leg)) === normalizeCity(targetDestinationCity) &&
        localDateInTimeZone(leg.endAt, trip.homeTimeZone) === hotelArrivalDateLocal
      ) {
        estimatedHotelArrivalMs = legEndMs;
        firstDestinationTransferHandled = true;
      }
    }
  }

  appendHotelLateCheckInRemediations({
    trip,
    targetDestinationCity,
    targetDateLocal,
    estimatedHotelArrivalMs,
    lateThreshold,
    markImpacted,
    remediations,
  });

  const proposedLegs = sortTripLegs([...updatedById.values()]);
  const warningsAfter = analyzeMultiLegTrip(
    {
      homeTimeZone: trip.homeTimeZone,
      startDate: trip.startDate,
      endDate: trip.endDate,
      legs: proposedLegs,
    },
    { lateCheckInThresholdLocal: lateThreshold },
  ).warnings;

  const proposal = buildProposalObject({
    trip,
    sourceLegId: target.legId,
    reason,
    canceled: false,
    requestedStartAt: toIso(nextStartMs),
    requestedEndAt: toIso(nextEndMs),
    deltaMinutes,
    impactedLegIds,
    remediations,
    proposedLegs,
    warningsBefore,
    warningsAfter,
  });

  return {
    proposal,
    transferredCount,
    compressedCount,
    deferredCount,
    downstreamFlightRebooked,
  };
}

function selectRecoveryFlightOffer(
  resolved: ResolvedDisruption,
  disruption: ParsedReplanDisruptionInput,
  mode: 'primary_fast' | 'hybrid_economy',
): { startMs: number; endMs: number; flightNumber?: string; costCny: number } | null {
  const { target, isCanceled, origStartMs, origEndMs, origDurationMs, nextEndMs, delayMinutes } = resolved;
  if (target.kind !== 'flight') return null;

  const validOffers = (disruption.alternativeFlights ?? [])
    .map((offer) => ({
      offer,
      startMs: ms(offer.startAt),
      endMs: ms(offer.endAt),
      costCny: offer.incrementalCostCny ?? offer.priceCny ?? disruption.estimatedRebookCostCny ?? 680,
    }))
    .filter((entry) => Number.isFinite(entry.startMs) && Number.isFinite(entry.endMs) && entry.endMs > entry.startMs)
    .filter((entry) => isCanceled || entry.endMs < nextEndMs);

  if (validOffers.length > 0) {
    if (mode === 'primary_fast') {
      const sorted = [...validOffers].sort((a, b) => a.endMs - b.endMs || a.costCny - b.costCny);
      const best = sorted[0]!;
      return {
        startMs: best.startMs,
        endMs: best.endMs,
        ...(best.offer.flightNumber ? { flightNumber: best.offer.flightNumber } : {}),
        costCny: Math.round(best.costCny),
      };
    }
    // hybrid_economy: prefer a distinct cheaper/later alternative offer if available
    if (validOffers.length >= 2) {
      const sorted = [...validOffers].sort((a, b) => a.costCny - b.costCny || a.endMs - b.endMs);
      const fastest = [...validOffers].sort((a, b) => a.endMs - b.endMs || a.costCny - b.costCny)[0]!;
      const secondary = sorted.find((o) => o.startMs !== fastest.startMs || o.endMs !== fastest.endMs) ?? sorted[0]!;
      return {
        startMs: secondary.startMs,
        endMs: secondary.endMs,
        ...(secondary.offer.flightNumber ? { flightNumber: secondary.offer.flightNumber } : {}),
        costCny: Math.round(secondary.costCny),
      };
    }
  }

  const baseRebookCost = disruption.estimatedRebookCostCny ?? (isCanceled ? 520 : 620 + Math.round(delayMinutes * 1.8));

  if (mode === 'primary_fast') {
    if (isCanceled) {
      const startMs = origStartMs + 60 * MINUTE_MS;
      return {
        startMs,
        endMs: startMs + origDurationMs,
        costCny: Math.round(baseRebookCost),
      };
    }
    if (delayMinutes < 30) return null;
    const recoveryOffsetMin = delayMinutes >= 60 ? Math.max(20, Math.round(delayMinutes * 0.3)) : Math.max(10, delayMinutes - 20);
    const startMs = origStartMs + recoveryOffsetMin * MINUTE_MS;
    const endMs = startMs + origDurationMs;
    if (endMs >= nextEndMs) return null;
    return {
      startMs,
      endMs,
      costCny: Math.round(baseRebookCost),
    };
  }

  // hybrid_economy: only for cancellations or severe delays >= 120m
  if (!isCanceled && delayMinutes < 120) return null;
  const offsetMin = isCanceled ? 115 : Math.round(delayMinutes * 0.55);
  const startMs = origStartMs + offsetMin * MINUTE_MS;
  const endMs = startMs + origDurationMs;
  if (!isCanceled && endMs >= nextEndMs) return null;
  return {
    startMs,
    endMs,
    costCny: Math.round(baseRebookCost * 0.65),
  };
}

/**
 * Computes the exact 12-dimensional numeric feature vector for a MultiLegTrip replanning candidate.
 */
export function extractReplanFeatures(
  tripInput: ReplanTripInput,
  disruptionInput: ReplanDisruptionInput,
  candidate: Pick<
    MultiLegReplanCandidate,
    'proposal' | 'analysis' | 'estimatedIncrementalCostCny' | 'handoffActions'
  >,
): ReplanFeatureVector {
  const trip = normalizeTripInput(tripInput);
  const disruption = replanDisruptionInputSchema.parse(disruptionInput);
  const resolved = resolveDisruption(trip, disruption);

  const originalActive = trip.legs.filter((leg) => leg.bookingStatus !== 'canceled');
  const originalBooked = originalActive.filter((leg) => leg.bookingStatus === 'booked');
  const proposedById = new Map<string, TripLeg>(candidate.proposal.proposedLegs.map((leg) => [leg.legId, leg]));
  const remediatedLegIds = new Set<string>(candidate.proposal.remediations.map((rem) => rem.legId));

  let totalDisplacementHours = 0;
  let disruptedBookedCount = 0;
  let a2aDinnerImpacted = 0;

  for (const orig of originalActive) {
    const prop = proposedById.get(orig.legId);
    const origStartMs = ms(orig.startAt);
    const origEndMs = ms(orig.endAt);
    const origDurationHours = Math.max(0.5, (origEndMs - origStartMs) / HOUR_MS);

    if (!prop || prop.bookingStatus === 'canceled') {
      // Newly canceled leg counts as substantial schedule displacement
      totalDisplacementHours += Math.max(2, origDurationHours);
      if (orig.bookingStatus === 'booked') disruptedBookedCount += 1;
      if (isPeerA2ADinner(orig)) a2aDinnerImpacted = 1;
      continue;
    }

    const startShiftHours = Math.abs(ms(prop.startAt) - origStartMs) / HOUR_MS;
    const endShiftHours = Math.abs(ms(prop.endAt) - origEndMs) / HOUR_MS;
    const legShiftHours = Math.max(startShiftHours, endShiftHours);
    totalDisplacementHours += legShiftHours;

    const statusChangedFromBooked = orig.bookingStatus === 'booked' && prop.bookingStatus !== 'booked';
    const hasRemediation = remediatedLegIds.has(orig.legId);
    if (orig.bookingStatus === 'booked' && (legShiftHours > 0.001 || statusChangedFromBooked || hasRemediation)) {
      disruptedBookedCount += 1;
    }
    if (isPeerA2ADinner(orig) && (legShiftHours > 0.001 || statusChangedFromBooked || hasRemediation)) {
      a2aDinnerImpacted = 1;
    }
  }

  const impactedLegRatio = Math.min(
    1,
    candidate.proposal.impactedLegIds.length / Math.max(1, originalActive.length),
  );
  const bookedLegDisruptionRatio =
    originalBooked.length === 0 ? 0 : Math.min(1, disruptedBookedCount / originalBooked.length);

  const hotelBreachHours = candidate.analysis.hotelLateCheckInBreachMinutes / 60;
  const { minSlackRatio } = computePostFlightSlackMetrics(trip.legs, candidate.proposal.proposedLegs);
  const incrementalCostRatio = Math.min(
    MAX_COST_RATIO,
    Math.max(0, candidate.estimatedIncrementalCostCny) / COST_NORMALIZATION_SCALE_CNY,
  );

  // 1 only when disruption is a cancellation AND this candidate restores an active replacement leg with zero hard errors
  const proposedTarget = proposedById.get(resolved.target.legId);
  const isCancellationRecovery =
    resolved.isCanceled &&
    proposedTarget !== undefined &&
    proposedTarget.bookingStatus !== 'canceled' &&
    candidate.analysis.errorCount === 0
      ? 1
      : 0;

  const delaySeverityNorm = resolved.isCanceled
    ? 1
    : Math.min(1, Math.max(0, resolved.delayMinutes / 240));

  const round4 = (v: number) => Math.round(v * 10_000) / 10_000;

  return {
    hard_error_count: candidate.analysis.errorCount,
    warning_count: candidate.analysis.warningCount,
    total_displacement_hours: round4(totalDisplacementHours),
    impacted_leg_ratio: round4(impactedLegRatio),
    booked_leg_disruption_ratio: round4(bookedLegDisruptionRatio),
    a2a_dinner_impacted: a2aDinnerImpacted,
    hotel_late_checkin_breach_hours: round4(hotelBreachHours),
    min_post_flight_slack_ratio: round4(minSlackRatio),
    incremental_cost_ratio: round4(incrementalCostRatio),
    handoff_action_count: candidate.handoffActions.length,
    is_cancellation_recovery: isCancellationRecovery,
    delay_severity_norm: round4(delaySeverityNorm),
  };
}

/**
 * Stage 1 Constrained Multi-Strategy Candidate Generator.
 * Generates up to K=5 genuinely distinct, constraint-checked replanning proposals
 * deduplicated by canonical SHA-256 `termsDigest`, each validated via `analyzeMultiLegTrip`
 * and enriched with the 12-feature vector for Stage 2 calibrated ranking.
 */
export function generateMultiLegReplanCandidates(
  tripInput: ReplanTripInput,
  disruptionInput: ReplanDisruptionInput,
): MultiLegReplanCandidate[] {
  const trip = normalizeTripInput(tripInput);
  const disruption = replanDisruptionInputSchema.parse(disruptionInput);
  const resolved = resolveDisruption(trip, disruption);

  const warningsBefore = analyzeMultiLegTrip(
    {
      homeTimeZone: trip.homeTimeZone,
      startDate: trip.startDate,
      endDate: trip.endDate,
      legs: trip.legs,
    },
    { lateCheckInThresholdLocal: resolved.lateThreshold },
  ).warnings;

  const candidates: MultiLegReplanCandidate[] = [];
  const seenDigests = new Set<string>();

  const registerCandidate = (
    strategyKind: ReplanStrategyKind,
    strategyLabel: string,
    proposal: TripReplanProposal,
    estimatedIncrementalCostCny: number,
    rebookCostCny: number,
    transferDeltaCostCny: number,
  ) => {
    if (seenDigests.has(proposal.termsDigest)) return;
    seenDigests.add(proposal.termsDigest);

    const { analysis } = buildCandidateAnalysis(trip, proposal.proposedLegs, resolved.lateThreshold);
    const handoffActions = deriveHandoffActions(proposal.remediations, rebookCostCny, transferDeltaCostCny);
    const partial = {
      proposal,
      analysis,
      estimatedIncrementalCostCny: Math.max(0, Math.round(estimatedIncrementalCostCny)),
      handoffActions,
    };
    const features = extractReplanFeatures(trip, disruption, partial);
    candidates.push({
      strategyKind,
      strategyLabel,
      termsDigest: proposal.termsDigest,
      ...partial,
      features,
    });
  };

  // Strategy 1: cascade_shift_preserve_bookings (baseline deterministic cascade)
  const baselineProposal = simulateTripLegShift({
    trip,
    legId: disruption.legId,
    newStartAt: disruption.newStartAt,
    newEndAt: disruption.newEndAt,
    canceled: disruption.canceled,
    reason: disruption.reason,
    lateCheckInThresholdLocal: resolved.lateThreshold,
  });
  const baselineCosts = estimateCascadeIncrementalCost(baselineProposal.remediations, disruption);
  registerCandidate(
    'cascade_shift_preserve_bookings',
    'Preserve existing bookings and cascade downstream schedule shifts',
    baselineProposal,
    baselineCosts.totalCostCny,
    baselineCosts.rebookCostCny,
    baselineCosts.transferDeltaCostCny,
  );

  // Strategy 2: buffer_compress_protect_anchor
  if (
    !resolved.isCanceled &&
    resolved.delayMinutes > 0 &&
    disruption.userPreferences?.allowBufferCompression !== false
  ) {
    const delayedTarget: TripLeg = {
      ...resolved.target,
      startAt: toIso(resolved.nextStartMs),
      endAt: toIso(resolved.nextEndMs),
      bookingStatus: 'delayed',
      ...(resolved.target.kind === 'transfer'
        ? { handoff: updateTransferHandoffTimes(resolved.target, toIso(resolved.nextStartMs), toIso(resolved.nextEndMs)) }
        : {}),
    };
    const compressed = runCustomCascade({
      trip,
      target: resolved.target,
      updatedTarget: delayedTarget,
      origStartMs: resolved.origStartMs,
      origEndMs: resolved.origEndMs,
      reason: disruption.reason,
      lateThreshold: resolved.lateThreshold,
      warningsBefore,
      initialRemediations: [],
      options: {
        compressBuffers: true,
        trimTransferForAnchor: true,
        deferFlexibleLegs: false,
      },
    });
    const expressTransferCost =
      disruption.didiEstimateCny !== undefined ? Math.round(disruption.didiEstimateCny * 0.25) : 45;
    const rebookCost = disruption.estimatedRebookCostCny ?? 680;
    const totalCost =
      compressed.transferredCount * expressTransferCost + (compressed.downstreamFlightRebooked ? rebookCost : 0);
    registerCandidate(
      'buffer_compress_protect_anchor',
      'Compress safe inter-leg buffers to protect locked anchors and check-in',
      compressed.proposal,
      totalCost,
      rebookCost,
      expressTransferCost,
    );
  }

  // Strategy 3: rebook_flight_handoff
  const primaryOffer = selectRecoveryFlightOffer(resolved, disruption, 'primary_fast');
  if (primaryOffer && resolved.target.kind === 'flight') {
    const proposedStartAt = toIso(primaryOffer.startMs);
    const proposedEndAt = toIso(primaryOffer.endMs);
    const rebookedFlight: TripLeg = {
      ...resolved.target,
      startAt: proposedStartAt,
      endAt: proposedEndAt,
      bookingStatus: 'handoff_ready',
      ...(primaryOffer.flightNumber
        ? {
            externalRef: {
              ...resolved.target.externalRef,
              flightNumber: primaryOffer.flightNumber,
            },
          }
        : {}),
    };
    const flightHandoff = buildFlightSearchHandoff(rebookedFlight, trip.homeTimeZone);
    rebookedFlight.handoff = flightHandoff;
    const shiftMin = Math.round((primaryOffer.startMs - resolved.origStartMs) / MINUTE_MS);
    const rebookRemediation: TripRemediation = {
      legId: resolved.target.legId,
      legKind: 'flight',
      action: 'rebook_flight_handoff',
      summary: `Rebook flight '${resolved.target.title}' via Route 1 FlyAI handoff (${primaryOffer.flightNumber ?? 'alternative carrier'}) to ${proposedStartAt}..${proposedEndAt} to restore downstream continuity.`,
      previousStartAt: resolved.target.startAt,
      previousEndAt: resolved.target.endAt,
      proposedStartAt,
      proposedEndAt,
      minutesShifted: shiftMin,
      handoff: flightHandoff,
    };
    const rebookCascade = runCustomCascade({
      trip,
      target: resolved.target,
      updatedTarget: rebookedFlight,
      origStartMs: resolved.origStartMs,
      origEndMs: resolved.origEndMs,
      reason: disruption.reason,
      lateThreshold: resolved.lateThreshold,
      warningsBefore,
      initialRemediations: [rebookRemediation],
      options: {
        compressBuffers: false,
        trimTransferForAnchor: false,
        deferFlexibleLegs: false,
      },
    });
    const transferCost = disruption.didiEstimateCny !== undefined ? Math.round(disruption.didiEstimateCny * 0.15) : 25;
    const totalCost =
      primaryOffer.costCny +
      rebookCascade.transferredCount * transferCost +
      (rebookCascade.downstreamFlightRebooked ? primaryOffer.costCny : 0);
    registerCandidate(
      'rebook_flight_handoff',
      'Rebook disrupted flight via Fliggy handoff to recover downstream continuity',
      rebookCascade.proposal,
      totalCost,
      primaryOffer.costCny,
      transferCost,
    );
  }

  // Strategy 4: defer_flexible_leg
  if (!resolved.isCanceled && disruption.userPreferences?.allowDeferFlexibleLegs !== false) {
    const hasFlexibleDownstream = trip.legs.some(
      (leg) =>
        leg.legId !== resolved.target.legId &&
        ms(leg.startAt) >= resolved.origStartMs &&
        isFlexibleDeferrableLeg(leg),
    );
    if (hasFlexibleDownstream) {
      const delayedTarget: TripLeg = {
        ...resolved.target,
        startAt: toIso(resolved.nextStartMs),
        endAt: toIso(resolved.nextEndMs),
        bookingStatus: resolved.delayMinutes > 0 ? 'delayed' : resolved.target.bookingStatus,
        ...(resolved.target.kind === 'transfer'
          ? { handoff: updateTransferHandoffTimes(resolved.target, toIso(resolved.nextStartMs), toIso(resolved.nextEndMs)) }
          : {}),
      };
      const deferred = runCustomCascade({
        trip,
        target: resolved.target,
        updatedTarget: delayedTarget,
        origStartMs: resolved.origStartMs,
        origEndMs: resolved.origEndMs,
        reason: disruption.reason,
        lateThreshold: resolved.lateThreshold,
        warningsBefore,
        initialRemediations: [],
        options: {
          compressBuffers: false,
          trimTransferForAnchor: false,
          deferFlexibleLegs: true,
        },
      });
      if (deferred.deferredCount > 0) {
        const transferCost =
          disruption.didiEstimateCny !== undefined ? Math.round(disruption.didiEstimateCny * 0.12) : 20;
        const rebookCost = disruption.estimatedRebookCostCny ?? 680;
        const totalCost =
          deferred.transferredCount * transferCost + (deferred.downstreamFlightRebooked ? rebookCost : 0);
        registerCandidate(
          'defer_flexible_leg',
          'Defer unbooked flexible activities or dinners to protect core legs and check-in',
          deferred.proposal,
          totalCost,
          rebookCost,
          transferCost,
        );
      }
    }
  }

  // Strategy 5: hybrid_rebook_and_shift (for severe delays >= 120m or cancellations)
  const hybridOffer = selectRecoveryFlightOffer(resolved, disruption, 'hybrid_economy');
  if (hybridOffer && resolved.target.kind === 'flight') {
    const proposedStartAt = toIso(hybridOffer.startMs);
    const proposedEndAt = toIso(hybridOffer.endMs);
    const hybridFlight: TripLeg = {
      ...resolved.target,
      startAt: proposedStartAt,
      endAt: proposedEndAt,
      bookingStatus: 'handoff_ready',
      ...(hybridOffer.flightNumber
        ? {
            externalRef: {
              ...resolved.target.externalRef,
              flightNumber: hybridOffer.flightNumber,
            },
          }
        : {}),
    };
    const flightHandoff = buildFlightSearchHandoff(hybridFlight, trip.homeTimeZone);
    hybridFlight.handoff = flightHandoff;
    const shiftMin = Math.round((hybridOffer.startMs - resolved.origStartMs) / MINUTE_MS);
    const hybridRemediation: TripRemediation = {
      legId: resolved.target.legId,
      legKind: 'flight',
      action: 'rebook_flight_handoff',
      summary: `Hybrid recovery: rebook '${resolved.target.title}' to cost-balanced slot ${proposedStartAt}..${proposedEndAt} and coordinate compressed downstream pickup and hotel check-in.`,
      previousStartAt: resolved.target.startAt,
      previousEndAt: resolved.target.endAt,
      proposedStartAt,
      proposedEndAt,
      minutesShifted: shiftMin,
      handoff: flightHandoff,
    };
    const hybridCascade = runCustomCascade({
      trip,
      target: resolved.target,
      updatedTarget: hybridFlight,
      origStartMs: resolved.origStartMs,
      origEndMs: resolved.origEndMs,
      reason: disruption.reason,
      lateThreshold: resolved.lateThreshold,
      warningsBefore,
      initialRemediations: [hybridRemediation],
      options: {
        compressBuffers: true,
        trimTransferForAnchor: true,
        deferFlexibleLegs: disruption.userPreferences?.allowDeferFlexibleLegs !== false,
      },
    });
    const transferCost = disruption.didiEstimateCny !== undefined ? Math.round(disruption.didiEstimateCny * 0.2) : 35;
    const totalCost =
      hybridOffer.costCny +
      hybridCascade.transferredCount * transferCost +
      (hybridCascade.downstreamFlightRebooked ? hybridOffer.costCny : 0);
    registerCandidate(
      'hybrid_rebook_and_shift',
      'Combine cost-balanced flight rebooking with compressed transfers and hotel coordination',
      hybridCascade.proposal,
      totalCost,
      hybridOffer.costCny,
      transferCost,
    );
  }

  return candidates.slice(0, 5);
}
