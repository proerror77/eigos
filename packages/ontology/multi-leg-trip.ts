import { z } from 'zod';
import {
  currencyCode,
  defineObject,
  httpsUrl,
  isoDate,
  isoTimestamp,
  jsonSchema,
  localTime,
  nonNegativeInt,
  positiveInt,
  sha256Digest,
  toFunctionName,
  trimmedText,
} from './primitives.js';
import { objectRefSchema as ref, type OntologyDocument } from './schema.js';

export const multiLegTripType = 'MultiLegTrip';
export const multiLegTripStatusLogType = 'MultiLegTripStatusLog';

export const multiLegTripActions = {
  create: 'CreateMultiLegTrip',
  upsertLeg: 'UpsertTripLeg',
  applyReplanProposal: 'ApplyTripReplanProposal',
  cancel: 'CancelMultiLegTrip',
  recordReplanOutcome: 'RecordTripReplanOutcome',
} as const;

export const multiLegTripFunctionNames = {
  validate: 'validateMultiLegTrip',
  simulateDelay: 'simulateMultiLegTripDelay',
  rankReplans: 'rankMultiLegTripReplans',
  exportIcs: 'exportMultiLegTripIcs',
  buildHandoffs: 'buildMultiLegTripHandoffs',
  proposalMatchesDigest: 'tripReplanProposalMatchesDigest',
} as const;

export const replanStrategyKindSchema = z.enum([
  'cascade_shift_preserve_bookings',
  'buffer_compress_protect_anchor',
  'rebook_flight_handoff',
  'defer_flexible_leg',
  'hybrid_rebook_and_shift',
]);
export type ReplanStrategyKind = z.infer<typeof replanStrategyKindSchema>;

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

export const replanFeatureVectorSchema = z.strictObject({
  hard_error_count: z.number(),
  warning_count: z.number(),
  total_displacement_hours: z.number(),
  impacted_leg_ratio: z.number(),
  booked_leg_disruption_ratio: z.number(),
  a2a_dinner_impacted: z.number(),
  hotel_late_checkin_breach_hours: z.number(),
  min_post_flight_slack_ratio: z.number(),
  incremental_cost_ratio: z.number(),
  handoff_action_count: z.number(),
  is_cancellation_recovery: z.number(),
  delay_severity_norm: z.number(),
});
export type ReplanFeatureVector = z.infer<typeof replanFeatureVectorSchema>;

export const replanContributorSchema = z.strictObject({
  feature: z.enum(REPLAN_FEATURE_NAMES),
  rawValue: z.number(),
  contribution: z.number(),
  direction: z.enum(['positive', 'negative']),
});
export type ReplanContributor = z.infer<typeof replanContributorSchema>;

export const alternativeFlightOfferSchema = z.strictObject({
  flightNumber: trimmedText(32).optional(),
  carrier: trimmedText(60).optional(),
  departureAirport: trimmedText(16).optional(),
  arrivalAirport: trimmedText(16).optional(),
  startAt: isoTimestamp,
  endAt: isoTimestamp,
  priceCny: z.number().nonnegative().optional(),
  incrementalCostCny: z.number().nonnegative().optional(),
  bookingUrl: z.string().max(2000).optional(),
});
export type AlternativeFlightOffer = z.infer<typeof alternativeFlightOfferSchema>;

export const replanUserPreferencesSchema = z.strictObject({
  protectPeerA2ADinner: z.boolean().optional(),
  maxIncrementalCostCny: z.number().nonnegative().optional(),
  preferAvoidRebooking: z.boolean().optional(),
  allowBufferCompression: z.boolean().optional(),
  allowDeferFlexibleLegs: z.boolean().optional(),
});
export type ReplanUserPreferences = z.infer<typeof replanUserPreferencesSchema>;

export const safeIdempotencyKeySchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[^\x00-\x1f\x7f]+$/, 'idempotencyKey must not contain control characters');

export const multiLegTripStatusSchema = z.enum(['draft', 'active', 'disrupted', 'completed', 'canceled']);
export type MultiLegTripStatus = z.infer<typeof multiLegTripStatusSchema>;

export const tripLegKindSchema = z.enum(['flight', 'hotel', 'transfer', 'dinner', 'activity']);
export type TripLegKind = z.infer<typeof tripLegKindSchema>;

export const tripLegBookingStatusSchema = z.enum(['planned', 'handoff_ready', 'booked', 'delayed', 'canceled']);
export type TripLegBookingStatus = z.infer<typeof tripLegBookingStatusSchema>;

/** Default post-leg recovery/transition buffer minutes by leg kind. */
export const DEFAULT_MIN_BUFFER_AFTER_MINUTES: Readonly<Record<TripLegKind, number>> = {
  flight: 45,
  transfer: 15,
  hotel: 0,
  dinner: 15,
  activity: 15,
};

export const legIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/, 'Leg ID must start with alphanumeric and use only letters, digits, ., _, :, -');

export const tripIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/, 'Trip ID must start with alphanumeric and use only letters, digits, ., _, :, -');

export const tripLegExternalRefSchema = z.strictObject({
  provider: trimmedText(60).optional(),
  flightNumber: trimmedText(32).optional(),
  departureAirport: trimmedText(16).optional(),
  arrivalAirport: trimmedText(16).optional(),
  hotelName: trimmedText(160).optional(),
  latestCheckInAt: isoTimestamp.optional(),
  venueName: trimmedText(160).optional(),
  address: trimmedText(300).optional(),
  originPlace: trimmedText(200).optional(),
  destinationPlace: trimmedText(200).optional(),
  coordinationSessionId: trimmedText(120).optional(),
  bookingReference: trimmedText(120).optional(),
  termsDigest: sha256Digest.optional(),
  notes: trimmedText(300).optional(),
});
export type TripLegExternalRef = z.infer<typeof tripLegExternalRefSchema>;

export const flyaiFlightSearchHandoffSchema = z.strictObject({
  kind: z.literal('flyai_flight_search'),
  action: z.literal('SearchFliggyFlights'),
  function: z.literal('readFliggyFlights'),
  params: z.strictObject({
    origin: trimmedText(100),
    destination: trimmedText(100),
    departureDate: isoDate,
    returnDate: isoDate.optional(),
    directOnly: z.boolean().optional(),
    limit: z.number().int().min(1).max(10).optional(),
  }),
  searchUrl: httpsUrl(2000).optional(),
});
export type FlyaiFlightSearchHandoff = z.infer<typeof flyaiFlightSearchHandoffSchema>;

export const flyaiHotelSearchHandoffSchema = z.strictObject({
  kind: z.literal('flyai_hotel_search'),
  action: z.literal('SearchFliggyHotels'),
  function: z.literal('readFliggyHotels'),
  params: z.strictObject({
    place: trimmedText(200),
    checkIn: isoDate,
    nights: z.number().int().min(1).max(28),
    adults: z.number().int().min(1).max(20),
    currency: currencyCode.optional(),
    limit: z.number().int().min(1).max(10).optional(),
  }),
  searchUrl: httpsUrl(2000).optional(),
});
export type FlyaiHotelSearchHandoff = z.infer<typeof flyaiHotelSearchHandoffSchema>;

export const didiRideEstimateHandoffSchema = z.strictObject({
  kind: z.literal('didi_ride_estimate'),
  action: z.literal('EstimateRide'),
  function: z.literal('readRideEstimates'),
  params: z.strictObject({
    city: trimmedText(100),
    origin: trimmedText(200),
    destination: trimmedText(200),
    pickupAt: isoTimestamp.optional(),
    targetArrivalAt: isoTimestamp.optional(),
    serviceClass: trimmedText(60).optional(),
  }),
});
export type DidiRideEstimateHandoff = z.infer<typeof didiRideEstimateHandoffSchema>;

export const restaurantBookingHandoffSchema = z.strictObject({
  kind: z.literal('restaurant_booking_handoff'),
  action: z.literal('FindRestaurants'),
  function: z.literal('readRestaurantSearch'),
  params: z.strictObject({
    city: trimmedText(100),
    venueName: trimmedText(160),
    date: isoDate,
    time: localTime.optional(),
    partySize: z.number().int().min(1).max(30).optional(),
    coordinationSessionId: trimmedText(120).optional(),
  }),
});
export type RestaurantBookingHandoff = z.infer<typeof restaurantBookingHandoffSchema>;

export const tripLegHandoffSchema = z.discriminatedUnion('kind', [
  flyaiFlightSearchHandoffSchema,
  flyaiHotelSearchHandoffSchema,
  didiRideEstimateHandoffSchema,
  restaurantBookingHandoffSchema,
]);
export type TripLegHandoff = z.infer<typeof tripLegHandoffSchema>;

export const tripLegInputSchema = z.strictObject({
  legId: legIdSchema,
  kind: tripLegKindSchema,
  title: trimmedText(200),
  city: trimmedText(100),
  originCity: trimmedText(100).optional(),
  destinationCity: trimmedText(100).optional(),
  startAt: isoTimestamp,
  endAt: isoTimestamp,
  minBufferAfterMinutes: z.number().int().min(0).max(720).optional(),
  bookingStatus: tripLegBookingStatusSchema.optional(),
  externalRef: tripLegExternalRefSchema.optional(),
  handoff: tripLegHandoffSchema.optional(),
});
export type TripLegInput = z.input<typeof tripLegInputSchema>;

export const tripLegSchema = z.strictObject({
  legId: legIdSchema,
  kind: tripLegKindSchema,
  title: trimmedText(200),
  city: trimmedText(100),
  originCity: trimmedText(100).optional(),
  destinationCity: trimmedText(100).optional(),
  startAt: isoTimestamp,
  endAt: isoTimestamp,
  minBufferAfterMinutes: z.number().int().min(0).max(720),
  bookingStatus: tripLegBookingStatusSchema,
  externalRef: tripLegExternalRefSchema.optional(),
  handoff: tripLegHandoffSchema.optional(),
});
export type TripLeg = z.infer<typeof tripLegSchema>;

export const tripWarningCodeSchema = z.enum([
  'invalid_leg_window',
  'leg_outside_trip_dates',
  'leg_overlap',
  'hotel_stay_overlap',
  'insufficient_post_flight_buffer',
  'insufficient_buffer',
  'city_continuity_mismatch',
  'hotel_overnight_gap',
  'hotel_checkin_gap',
  'hotel_checkout_gap',
  'hotel_late_checkin_risk',
]);
export type TripWarningCode = z.infer<typeof tripWarningCodeSchema>;

export const tripWarningSeveritySchema = z.enum(['error', 'warning', 'info']);
export type TripWarningSeverity = z.infer<typeof tripWarningSeveritySchema>;

export const tripWarningSchema = z.strictObject({
  code: tripWarningCodeSchema,
  severity: tripWarningSeveritySchema,
  legIds: z.array(legIdSchema).min(1).max(10),
  message: trimmedText(400),
  suggestedAction: trimmedText(240).optional(),
});
export type TripWarning = z.infer<typeof tripWarningSchema>;

export const tripRemediationActionSchema = z.enum([
  'shift_transfer',
  'notify_hotel_late_checkin',
  'reschedule_dinner',
  'rebook_flight_handoff',
  'rebook_hotel_handoff',
  'shift_activity',
]);
export type TripRemediationAction = z.infer<typeof tripRemediationActionSchema>;

export const tripRemediationSchema = z.strictObject({
  legId: legIdSchema,
  legKind: tripLegKindSchema,
  action: tripRemediationActionSchema,
  summary: trimmedText(400),
  previousStartAt: isoTimestamp,
  previousEndAt: isoTimestamp,
  proposedStartAt: isoTimestamp,
  proposedEndAt: isoTimestamp,
  minutesShifted: z.number().int(),
  estimatedArrivalAt: isoTimestamp.optional(),
  latestCheckInAt: isoTimestamp.optional(),
  handoff: tripLegHandoffSchema.optional(),
});
export type TripRemediation = z.infer<typeof tripRemediationSchema>;

export const tripReplanProposalSchema = z.strictObject({
  proposalId: trimmedText(80),
  tripId: tripIdSchema,
  sourceLegId: legIdSchema,
  reason: trimmedText(300),
  canceled: z.boolean(),
  requestedStartAt: isoTimestamp.nullable(),
  requestedEndAt: isoTimestamp.nullable(),
  deltaMinutes: z.number().int(),
  impactedLegIds: z.array(legIdSchema).max(30),
  remediations: z.array(tripRemediationSchema).max(60),
  proposedLegs: z.array(tripLegSchema).min(1).max(30),
  warningsBefore: z.array(tripWarningSchema).max(200),
  warningsAfter: z.array(tripWarningSchema).max(200),
  termsDigest: sha256Digest,
  status: z.enum(['proposed', 'applied']),
  appliedAt: isoTimestamp.nullable().optional(),
  strategyKind: replanStrategyKindSchema.optional(),
  rank: positiveInt.optional(),
  predictedAdoptProbability: z.number().min(0).max(1).optional(),
  riskScore: z.number().min(0).max(1).optional(),
  contributors: z.array(replanContributorSchema).min(1).max(4).optional(),
  computeInvocationId: z.uuid().optional(),
  modelArtifactDigest: sha256Digest.optional(),
  modelName: trimmedText(120).optional(),
  modelVersion: trimmedText(64).optional(),
  modelBindingId: z.uuid().optional(),
});
export type TripReplanProposal = z.infer<typeof tripReplanProposalSchema>;

export const replanHandoffActionSchema = z.strictObject({
  legId: legIdSchema,
  legKind: tripLegKindSchema,
  action: tripRemediationActionSchema,
  summary: trimmedText(400),
  handoff: tripLegHandoffSchema.optional(),
  estimatedCostCny: z.number().nonnegative().optional(),
});
export type ReplanHandoffAction = z.infer<typeof replanHandoffActionSchema>;

export const replanCandidateAnalysisSchema = z.strictObject({
  valid: z.boolean(),
  errorCount: nonNegativeInt,
  warningCount: nonNegativeInt,
  infoCount: nonNegativeInt,
  legCount: nonNegativeInt,
  activeLegCount: nonNegativeInt,
  citiesVisited: z.array(trimmedText(100)),
  errors: z.array(tripWarningSchema),
  warnings: z.array(tripWarningSchema),
  minPostFlightSlackMinutes: z.number().nullable(),
  hotelLateCheckInBreachMinutes: z.number().nonnegative(),
});
export type ReplanCandidateAnalysis = z.infer<typeof replanCandidateAnalysisSchema>;

export const multiLegTripRecordSchema = z.strictObject({
  id: tripIdSchema,
  title: trimmedText(200),
  homeTimeZone: trimmedText(64),
  startDate: isoDate,
  endDate: isoDate,
  status: multiLegTripStatusSchema,
  legs: z.array(tripLegSchema).min(1).max(30),
  warnings: z.array(tripWarningSchema).max(200),
  replanProposals: z.array(tripReplanProposalSchema).max(50),
  lastComputeInvocationId: z.uuid().optional(),
  lastModelArtifactDigest: sha256Digest.optional(),
  lastModelName: trimmedText(120).optional(),
  lastModelVersion: trimmedText(64).optional(),
  lastModelBindingId: z.uuid().optional(),
  createdAt: isoTimestamp,
  updatedAt: isoTimestamp,
});
export type MultiLegTripRecord = z.infer<typeof multiLegTripRecordSchema>;

// Action inputs
export const createMultiLegTripInput = z.strictObject({
  id: tripIdSchema.optional(),
  title: trimmedText(200),
  homeTimeZone: trimmedText(64),
  startDate: isoDate,
  endDate: isoDate,
  status: z.enum(['draft', 'active']).optional(),
  legs: z.array(tripLegInputSchema).min(1).max(30),
});
export type CreateMultiLegTripInput = z.input<typeof createMultiLegTripInput>;

export const upsertTripLegInput = z.strictObject({
  trip: ref,
  revision: positiveInt.optional(),
  leg: tripLegInputSchema,
  computeInvocationId: z.uuid().optional(),
});
export type UpsertTripLegInput = z.input<typeof upsertTripLegInput>;

export const applyTripReplanProposalInput = z.strictObject({
  trip: ref,
  revision: positiveInt,
  legId: legIdSchema,
  newStartAt: isoTimestamp.optional(),
  newEndAt: isoTimestamp.optional(),
  canceled: z.boolean().optional(),
  reason: trimmedText(300),
  lateCheckInThresholdLocal: localTime.optional(),
  termsDigest: sha256Digest,
  strategyKind: replanStrategyKindSchema.optional(),
  alternativeFlights: z.array(alternativeFlightOfferSchema).max(10).optional(),
  estimatedRebookCostCny: z.number().nonnegative().optional(),
  didiEstimateCny: z.number().nonnegative().optional(),
  userPreferences: replanUserPreferencesSchema.optional(),
  computeInvocationId: z.uuid().optional(),
  selectedRank: positiveInt.optional(),
  predictedAdoptProbability: z.number().min(0).max(1).optional(),
  riskScore: z.number().min(0).max(1).optional(),
  contributors: z.array(replanContributorSchema).min(1).max(4).optional(),
  modelArtifactDigest: sha256Digest.optional(),
  modelName: trimmedText(120).optional(),
  modelVersion: trimmedText(64).optional(),
  modelBindingId: z.uuid().optional(),
  decisionId: trimmedText(256).optional(),
});
export type ApplyTripReplanProposalInput = z.input<typeof applyTripReplanProposalInput>;

export const cancelMultiLegTripInput = z.strictObject({
  trip: ref,
  revision: positiveInt.optional(),
  reason: trimmedText(300).optional(),
  computeInvocationId: z.uuid().optional(),
});
export type CancelMultiLegTripInput = z.input<typeof cancelMultiLegTripInput>;

export const recordTripReplanOutcomeInput = z.strictObject({
  trip: ref,
  revision: positiveInt.optional(),
  computeInvocationId: z.uuid().optional(),
  arrivedOnTime: z.boolean(),
  actualBufferMinutes: z.number().int().min(-720).max(1440),
  replanSucceeded: z.boolean(),
  decisionId: trimmedText(256).optional(),
  notes: trimmedText(400).optional(),
  observedAt: isoTimestamp.optional(),
  idempotencyKey: safeIdempotencyKeySchema.optional(),
});
export type RecordTripReplanOutcomeInput = z.input<typeof recordTripReplanOutcomeInput>;

// Read Function inputs & outputs
export const multiLegTripRefInput = z.strictObject({ trip: ref });

export const validateMultiLegTripResultSchema = z.strictObject({
  trip: ref,
  tripId: tripIdSchema,
  title: trimmedText(200),
  status: multiLegTripStatusSchema,
  revision: positiveInt,
  valid: z.boolean(),
  errorCount: nonNegativeInt,
  warningCount: nonNegativeInt,
  infoCount: nonNegativeInt,
  legCount: nonNegativeInt,
  activeLegCount: nonNegativeInt,
  citiesVisited: z.array(trimmedText(100)).max(60),
  warnings: z.array(tripWarningSchema).max(200),
});
export type ValidateMultiLegTripResult = z.infer<typeof validateMultiLegTripResultSchema>;

export const simulateMultiLegTripDelayInput = z.strictObject({
  trip: ref,
  legId: legIdSchema,
  newStartAt: isoTimestamp.optional(),
  newEndAt: isoTimestamp.optional(),
  canceled: z.boolean().optional(),
  reason: trimmedText(300),
  lateCheckInThresholdLocal: localTime.optional(),
});
export type SimulateMultiLegTripDelayInput = z.input<typeof simulateMultiLegTripDelayInput>;

export const simulateMultiLegTripDelayResultSchema = z.strictObject({
  trip: ref,
  revision: positiveInt,
  proposal: tripReplanProposalSchema,
});
export type SimulateMultiLegTripDelayResult = z.infer<typeof simulateMultiLegTripDelayResultSchema>;

export const rankMultiLegTripReplansInput = z.strictObject({
  trip: ref,
  legId: legIdSchema,
  newStartAt: isoTimestamp.optional(),
  newEndAt: isoTimestamp.optional(),
  canceled: z.boolean().optional(),
  reason: trimmedText(300),
  lateCheckInThresholdLocal: localTime.optional(),
  alternativeFlights: z.array(alternativeFlightOfferSchema).max(10).optional(),
  estimatedRebookCostCny: z.number().nonnegative().optional(),
  didiEstimateCny: z.number().nonnegative().optional(),
  userPreferences: replanUserPreferencesSchema.optional(),
  endpointName: trimmedText(80).optional(),
  endpointVersion: trimmedText(64).optional(),
  idempotencyKey: safeIdempotencyKeySchema.optional(),
});
export type RankMultiLegTripReplansInput = z.input<typeof rankMultiLegTripReplansInput>;

export const computeProvenanceSchema = z.strictObject({
  invocationId: z.uuid(),
  endpointId: z.uuid(),
  endpointRid: trimmedText(256),
  endpointName: trimmedText(120),
  modelArtifactDigest: sha256Digest,
  servedModelArtifactDigest: sha256Digest.nullable().optional(),
  modelName: trimmedText(120),
  modelVersion: trimmedText(64),
  modelBindingId: z.uuid().nullable(),
  featureSpecDigest: sha256Digest,
  latencyMs: z.number().nonnegative(),
});
export type ComputeProvenance = z.infer<typeof computeProvenanceSchema>;

export const rankedTripReplanCandidateSummarySchema = z.strictObject({
  rank: positiveInt,
  strategyKind: replanStrategyKindSchema,
  strategyLabel: trimmedText(240),
  termsDigest: sha256Digest,
  logit: z.number(),
  calibratedLogit: z.number(),
  predictedAdoptProbability: z.number().min(0).max(1),
  riskScore: z.number().min(0).max(1),
  contributors: z.array(replanContributorSchema).min(1).max(4),
  features: replanFeatureVectorSchema,
  analysis: replanCandidateAnalysisSchema,
  estimatedIncrementalCostCny: z.number().nonnegative(),
  handoffActions: z.array(replanHandoffActionSchema).max(60),
});
export type RankedTripReplanCandidateSummary = z.infer<typeof rankedTripReplanCandidateSummarySchema>;

export const rankMultiLegTripReplansResultSchema = z.strictObject({
  trip: ref,
  tripId: tripIdSchema,
  revision: positiveInt,
  topStrategyKind: replanStrategyKindSchema,
  proposals: z.array(tripReplanProposalSchema).min(1).max(10),
  candidates: z.array(rankedTripReplanCandidateSummarySchema).min(1).max(10),
  computeProvenance: computeProvenanceSchema,
});
export type RankMultiLegTripReplansResult = z.infer<typeof rankMultiLegTripReplansResultSchema>;

export const exportMultiLegTripIcsInput = z.strictObject({
  trip: ref,
  generatedAt: isoTimestamp.optional(),
});
export type ExportMultiLegTripIcsInput = z.input<typeof exportMultiLegTripIcsInput>;

export const exportMultiLegTripIcsResultSchema = z.strictObject({
  trip: ref,
  tripId: tripIdSchema,
  title: trimmedText(200),
  eventCount: nonNegativeInt,
  excludedCanceledCount: nonNegativeInt,
  contentDigest: sha256Digest,
  icsContent: z.string().min(1),
});
export type ExportMultiLegTripIcsResult = z.infer<typeof exportMultiLegTripIcsResultSchema>;

export const tripLegHandoffEntrySchema = z.strictObject({
  legId: legIdSchema,
  legKind: tripLegKindSchema,
  legTitle: trimmedText(200),
  bookingStatus: tripLegBookingStatusSchema,
  city: trimmedText(100),
  startAt: isoTimestamp,
  endAt: isoTimestamp,
  source: z.enum(['leg_configured', 'generated']),
  handoff: tripLegHandoffSchema,
});
export type TripLegHandoffEntry = z.infer<typeof tripLegHandoffEntrySchema>;

export const buildMultiLegTripHandoffsInput = z.strictObject({
  trip: ref,
  includeBooked: z.boolean().optional(),
});
export type BuildMultiLegTripHandoffsInput = z.input<typeof buildMultiLegTripHandoffsInput>;

export const buildMultiLegTripHandoffsResultSchema = z.strictObject({
  trip: ref,
  tripId: tripIdSchema,
  title: trimmedText(200),
  handoffCount: nonNegativeInt,
  flights: z.array(tripLegHandoffEntrySchema).max(30),
  hotels: z.array(tripLegHandoffEntrySchema).max(30),
  transfers: z.array(tripLegHandoffEntrySchema).max(30),
  dinners: z.array(tripLegHandoffEntrySchema).max(30),
  items: z.array(tripLegHandoffEntrySchema).max(30),
});
export type BuildMultiLegTripHandoffsResult = z.infer<typeof buildMultiLegTripHandoffsResultSchema>;

const operations = [
  [
    multiLegTripActions.create,
    createMultiLegTripInput,
    'Create a single-owner multi-day, multi-city MultiLegTrip with validated chronological legs and continuity diagnostics. Performs no external bookings or calendar writes.',
    {},
  ],
  [
    multiLegTripActions.upsertLeg,
    upsertTripLegInput,
    'Add or update one typed leg on an existing MultiLegTrip and recompute timeline continuity warnings atomically.',
    { trip: multiLegTripType },
  ],
  [
    multiLegTripActions.applyReplanProposal,
    applyTripReplanProposalInput,
    'Atomically apply a cascading delay or cancellation replan proposal verified against its exact canonical SHA-256 termsDigest and current trip revision.',
    { trip: multiLegTripType },
  ],
  [
    multiLegTripActions.cancel,
    cancelMultiLegTripInput,
    'Cancel an active or draft MultiLegTrip in EIGOS. Does not cancel external supplier bookings or edit external calendars.',
    { trip: multiLegTripType },
  ],
  [
    multiLegTripActions.recordReplanOutcome,
    recordTripReplanOutcomeInput,
    'Record post-trip real-world replanning outcome metrics (on-time arrival, actual buffer minutes, replan success) against the trip and its Foundry ML compute invocation for closed-loop evaluation and retraining.',
    { trip: multiLegTripType },
  ],
] as const;

const dependencies = { objectTypes: [multiLegTripType] };

export const multiLegTripDefinition: Pick<
  OntologyDocument,
  'objectTypes' | 'linkTypes' | 'functionTypes' | 'actionTypes'
> = {
  objectTypes: [
    defineObject({
      apiName: multiLegTripType,
      displayName: '多段行程',
      description:
        'Single-owner multi-day, multi-city itinerary stringing together flights, hotels, ground transfers, confirmed Peer A2A dinners, and activities with continuity diagnostics, SHA-256 replan proposals, unified RFC 5545 .ics export, and Route 1 handoffs.',
      primaryKey: 'id',
      titleProperty: 'title',
      scope: 'owner',
      shape: multiLegTripRecordSchema.shape,
      descriptions: {
        id: 'Stable owner-scoped multi-leg trip identifier',
        title: 'Human-readable multi-day trip title',
        homeTimeZone: 'Primary IANA time zone used for local date boundaries and late check-in thresholds',
        startDate: 'First calendar date of the trip (YYYY-MM-DD)',
        endDate: 'Last calendar date of the trip (YYYY-MM-DD)',
        status: 'Current multi-leg trip lifecycle state (draft, active, disrupted, completed, canceled)',
        legs: 'Chronologically ordered array of 1–30 typed travel, lodging, transfer, dinner, and activity legs',
        warnings: 'Deterministic timeline continuity, buffer, overlap, city-gap, and hotel check-in/check-out diagnostics',
        replanProposals: 'Recorded cascading delay or cancellation replan proposals bound to canonical SHA-256 termsDigest values',
        lastComputeInvocationId: 'Most recent Foundry ComputeRegistry invocation UUID associated with an applied or evaluated replan proposal',
        lastModelArtifactDigest: 'SHA-256 digest of the immutable ML model artifact that produced the most recent replan ranking',
        lastModelName: 'Logical model name that produced the most recent replan ranking',
        lastModelVersion: 'Immutable model version that produced the most recent replan ranking',
        lastModelBindingId: 'Foundry EndpointModelBinding UUID active during the most recent replan ranking',
        createdAt: 'ISO-8601 timestamp when the trip was created',
        updatedAt: 'ISO-8601 timestamp of the most recent trip edit',
      },
      propertyOverrides: {
        lastComputeInvocationId: {
          renderHints: { visibility: 'hidden' },
          classification: { sensitivity: 'INTERNAL', compartments: [] },
        },
        lastModelArtifactDigest: {
          renderHints: { visibility: 'hidden' },
          classification: { sensitivity: 'INTERNAL', compartments: [] },
        },
        lastModelName: {
          renderHints: { visibility: 'hidden' },
          classification: { sensitivity: 'INTERNAL', compartments: [] },
        },
        lastModelVersion: {
          renderHints: { visibility: 'hidden' },
          classification: { sensitivity: 'INTERNAL', compartments: [] },
        },
        lastModelBindingId: {
          renderHints: { visibility: 'hidden' },
          classification: { sensitivity: 'INTERNAL', compartments: [] },
        },
      },
    }),
  ],
  linkTypes: [],
  functionTypes: [
    ...operations.map(([action, input, description]) => ({
      apiName: toFunctionName(action),
      description,
      parameters: jsonSchema(input),
      returns: jsonSchema(ref),
      edits: true,
      dependencies,
    })),
    {
      apiName: multiLegTripFunctionNames.proposalMatchesDigest,
      description: 'Verify that a MultiLegTrip replan proposal matches the live trip revision and canonical SHA-256 termsDigest.',
      parameters: jsonSchema(applyTripReplanProposalInput),
      returns: jsonSchema(z.boolean()),
      dependencies,
    },
    {
      apiName: multiLegTripFunctionNames.validate,
      description:
        'Run pure deterministic timeline continuity, buffer, overlap, city-continuity, and hotel check-in/check-out validation on a MultiLegTrip.',
      parameters: jsonSchema(multiLegTripRefInput),
      returns: jsonSchema(validateMultiLegTripResultSchema),
      dependencies,
    },
    {
      apiName: multiLegTripFunctionNames.simulateDelay,
      description:
        'Simulate shifting or canceling one leg on a MultiLegTrip, cascading impacts across downstream transfers, hotels, dinners, and flights, and return a SHA-256 termsDigest-bound replan proposal without mutating stored data.',
      parameters: jsonSchema(simulateMultiLegTripDelayInput),
      returns: jsonSchema(simulateMultiLegTripDelayResultSchema),
      dependencies,
    },
    {
      apiName: multiLegTripFunctionNames.rankReplans,
      description:
        'Generate up to 5 constraint-checked MultiLegTrip delay/cancellation replanning strategies, score and rank them via the governed Foundry ML ComputeRegistry endpoint, and return ranked SHA-256 termsDigest-bound proposals with full model provenance.',
      parameters: jsonSchema(rankMultiLegTripReplansInput),
      returns: jsonSchema(rankMultiLegTripReplansResultSchema),
      dependencies,
    },
    {
      apiName: multiLegTripFunctionNames.exportIcs,
      description:
        'Generate a unified RFC 5545 .ics VCALENDAR containing one VEVENT per non-canceled leg with CRLF line endings, 75-octet folding, deterministic UIDs, zero PII, and zero external calendar writes.',
      parameters: jsonSchema(exportMultiLegTripIcsInput),
      returns: jsonSchema(exportMultiLegTripIcsResultSchema),
      dependencies,
    },
    {
      apiName: multiLegTripFunctionNames.buildHandoffs,
      description:
        'Build per-leg structured Route 1 handoffs (FlyAI flight/hotel search queries and DiDi ride estimate parameters) so a PA can execute Route 1 without re-typing addresses or times.',
      parameters: jsonSchema(buildMultiLegTripHandoffsInput),
      returns: jsonSchema(buildMultiLegTripHandoffsResultSchema),
      dependencies,
    },
  ],
  actionTypes: operations.map(([apiName, input, description, objectParameters]) => ({
    apiName,
    description,
    parameters: jsonSchema(input),
    function: toFunctionName(apiName),
    objectParameters: { ...objectParameters },
    submissionCriteria:
      apiName === multiLegTripActions.applyReplanProposal
        ? [
            {
              function: multiLegTripFunctionNames.proposalMatchesDigest,
              arguments: {
                trip: { parameter: 'trip' },
                revision: { parameter: 'revision' },
                legId: { parameter: 'legId' },
                newStartAt: { parameter: 'newStartAt' },
                newEndAt: { parameter: 'newEndAt' },
                canceled: { parameter: 'canceled' },
                reason: { parameter: 'reason' },
                lateCheckInThresholdLocal: { parameter: 'lateCheckInThresholdLocal' },
                termsDigest: { parameter: 'termsDigest' },
                strategyKind: { parameter: 'strategyKind' },
                alternativeFlights: { parameter: 'alternativeFlights' },
                estimatedRebookCostCny: { parameter: 'estimatedRebookCostCny' },
                didiEstimateCny: { parameter: 'didiEstimateCny' },
                userPreferences: { parameter: 'userPreferences' },
              },
              message: 'Approve the exact SHA-256 termsDigest computed against the current MultiLegTrip revision',
            },
          ]
        : [],
  })),
};

/** Member consumer Ontology resources granted alongside Route 1 travel and scheduling access. */
export const multiLegTripAccountResources = new Set<string>([
  `Eigos/object/${multiLegTripType}`,
  `Eigos/object/${multiLegTripStatusLogType}`,
  ...Object.values(multiLegTripActions).map((name) => `Eigos/action/${name}`),
  ...Object.values(multiLegTripActions).map((name) => `Eigos/function/${toFunctionName(name)}`),
  ...Object.values(multiLegTripFunctionNames).map((name) => `Eigos/function/${name}`),
]);
