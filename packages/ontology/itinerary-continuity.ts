import { z } from 'zod';
import {
  defineLink,
  defineObject,
  evidenceOf,
  identityMap,
  isoDate,
  isoTimestamp,
  jsonSchema,
  positiveInt,
  sha256Digest,
  toFunctionName,
  trimmedText,
} from './primitives.js';
import { objectRefSchema as ref, type OntologyDocument } from './schema.js';
import { continuousObservationInterfaceName, nullableTimestamp } from './watch-contract.js';

export const itineraryType = 'ItineraryContinuity';
export const itineraryCheckAction = 'CheckItineraryContinuity';
export const itineraryInput = z.strictObject({ continuity: ref });
const evidence = evidenceOf(['pa_reported', 'synthetic']);
const place = z.strictObject({ type: z.literal('Place'), id: ref.shape.id });
const observationTime = { observedAt: isoTimestamp, validUntil: isoTimestamp };
export const flightItineraryObservation = z.strictObject({
  ...observationTime,
  state: z.enum(['expected', 'canceled']),
  arrival: nullableTimestamp,
  pickup: place,
});
export const hotelItineraryObservation = z.strictObject({
  ...observationTime,
  state: z.enum(['available', 'canceled']),
  latestArrival: nullableTimestamp,
  destination: place,
});
export const startItineraryInput = z.strictObject({
  plan: ref,
  flight: ref,
  transfer: ref,
  hotel: ref,
  pickup: place,
  destination: place,
  flightWatch: ref.optional(),
  flightBooking: ref.optional(),
  hotelBooking: ref.optional(),
  rideOrder: ref.optional(),
  calendarJourney: z.strictObject({ journey: ref, revision: positiveInt }).optional(),
  airportExitMinutes: z.number().int().min(0).max(360),
  latestHotelArrival: isoTimestamp,
  deadline: isoTimestamp,
  checkEveryMinutes: z.number().int().min(1).max(1440),
});
export const reportItineraryInput = itineraryInput.extend({
  evidence,
  flight: flightItineraryObservation.optional(),
  hotel: hotelItineraryObservation.optional(),
}).refine(input => input.flight || input.hotel, 'Provide at least one itinerary observation');
export const itineraryFlightReport = flightItineraryObservation.extend({ evidence });
export const itineraryHotelReport = hotelItineraryObservation.extend({ evidence });
export const bindItinerarySourceInput = itineraryInput.extend({ source: ref, revision: positiveInt });
export const itineraryAutomation = z.strictObject({
  ruleId: z.uuid(),
  ruleRevision: positiveInt,
  workflowId: z.uuid(),
});
export const itineraryRevisionInput = itineraryInput.extend({ revision: positiveInt });
export const applyItineraryProposalInput = itineraryRevisionInput.extend({
  assessmentDigest: sha256Digest,
  confirmNoActiveRide: z.literal(true),
});
export const itineraryProposalCriterion = 'itineraryTransferProposalIsCurrent';
export const itineraryPlanEdit = z.strictObject({
  assessmentDigest: z.string(),
  transfer: ref,
  revision: positiveInt,
  appliedAt: isoTimestamp,
  pickup: place,
  destination: place,
});
export const itineraryRouteInput = itineraryInput.extend({ travel: ref });
/** Non-link metadata captured when binding original itinerary sources (source relationships live on Links). */
export const itinerarySources = z.strictObject({
  originalHotelCheckIn: isoDate.optional(),
});
export const acknowledgeItineraryInput = itineraryInput.extend({
  assessmentDigest: sha256Digest,
  note: trimmedText(1000),
  evidence,
});
export const itineraryAssessment = z.strictObject({
  digest: z.string(),
  pickupAt: nullableTimestamp,
  arrivalAt: nullableTimestamp,
  pickup: place,
  destination: place,
  latestHotelArrival: nullableTimestamp,
  orderLinked: z.boolean(),
  flightEvidence: z.enum(['planned', 'pa_reported', 'synthetic', 'provider']),
  hotelEvidence: z.enum(['planned', 'pa_reported', 'synthetic', 'provider']),
  issues: z.array(z.string()),
  rideOrderState: z.enum(['unrecorded', 'original_active', 'original_canceled', 'unknown']),
  transferDisposition: z.enum(['keep', 'propose', 'review_original_order', 'verify_route', 'waiting']),
  hotelDisposition: z.enum(['keep', 'confirm_late_arrival', 'verify_booking', 'waiting']),
});
export const itineraryManualHandoff = z.strictObject({
  assessmentDigest: z.string(),
  note: z.string(),
  evidence,
  recordedAt: isoTimestamp,
});
const fields = {
  id: z.string(),
  name: z.string(),
  state: z.enum(['watching', 'attention', 'expired', 'stopped']),
  airportExitMinutes: startItineraryInput.shape.airportExitMinutes,
  latestHotelArrival: isoTimestamp,
  deadline: isoTimestamp,
  checkEveryMinutes: startItineraryInput.shape.checkEveryMinutes,
  sources: itinerarySources,
  scheduleId: z.string(),
  nextCheckAt: nullableTimestamp,
  checkedAt: nullableTimestamp,
  flightObservation: itineraryFlightReport.optional(),
  hotelObservation: itineraryHotelReport.optional(),
  assessment: itineraryAssessment.optional(),
  handoff: itineraryManualHandoff.optional(),
  automation: itineraryAutomation.optional(),
  planEdit: itineraryPlanEdit.optional(),
};
const targets = [
  ['ItineraryContinuityPlan', 'plan', 'SchedulePlan', 'itineraryContinuity', 'Original schedule plan followed by this itinerary continuity'],
  ['ItineraryContinuityFlight', 'flight', 'ScheduledActivity', 'flightContinuity', 'Scheduled flight activity on the original plan'],
  ['ItineraryContinuityTransfer', 'transfer', 'ScheduledActivity', 'transferContinuity', 'Scheduled inbound transfer activity on the original plan'],
  ['ItineraryContinuityHotel', 'hotel', 'ScheduledActivity', 'hotelContinuity', 'Scheduled hotel arrival activity on the original plan'],
  ['ItineraryContinuityPickup', 'pickup', 'Place', 'pickupContinuity', 'Original pickup location for the inbound transfer'],
  ['ItineraryContinuityDestination', 'destination', 'Place', 'destinationContinuity', 'Original hotel destination location for the inbound transfer'],
  ['ItineraryContinuityFlightWatch', 'flightWatch', 'FlightWatch', 'itineraryContinuity', 'Authorized flight watch supplying operational arrival evidence'],
  ['ItineraryContinuityFlightBooking', 'flightBooking', 'FliggyFlightBooking', 'itineraryContinuity', 'Original flight order linked to the same itinerary'],
  ['ItineraryContinuityHotelBooking', 'hotelBooking', 'FliggyHotelBooking', 'itineraryContinuity', 'Original hotel booking linked to the same itinerary'],
  ['ItineraryContinuityRideOrder', 'rideOrder', 'DidiRideOrder', 'itineraryContinuity', 'Original ride order linked to the inbound transfer'],
  ['ItineraryContinuityRoute', 'routeEstimate', 'DidiDrivingEstimate', 'itineraryContinuity', 'Fresh driving estimate matching the current pickup and destination'],
] as const;
const operations = [
  ['StartItineraryContinuity', startItineraryInput, 'Follow an original plan with linked flight, hotel and transfer activities.', {
    plan: 'SchedulePlan', flight: 'ScheduledActivity', transfer: 'ScheduledActivity', hotel: 'ScheduledActivity',
    pickup: 'Place', destination: 'Place',
  }],
  [itineraryCheckAction, itineraryInput, 'Reassess the original itinerary and its next deadline using current evidence.'],
  ['ReportItineraryObservations', reportItineraryInput, 'Record PA evidence on an existing flight or hotel activity.'],
  ['EnableItineraryAutomation', itineraryRevisionInput, 'Authorize field-change monitoring on an existing itinerary.'],
  ['ApplyItineraryTransferProposal', applyItineraryProposalInput, 'Approve and update the original internal transfer activity without placing an order.'],
  ['BindItinerarySource', bindItinerarySourceInput, 'Bind original service evidence to the existing itinerary activity.'],
  ['SetItineraryTransferRoute', itineraryRouteInput, 'Bind a fresh route estimate to the exact current pickup and destination.'],
  ['AcknowledgeItineraryHandoff', acknowledgeItineraryInput, 'Record a manual handoff against the exact current assessment.'],
  ['StopItineraryContinuity', itineraryInput, 'Stop future checks on the same itinerary.'],
] as const;

export const itineraryDefinition: Pick<OntologyDocument, 'objectTypes' | 'linkTypes' | 'functionTypes' | 'actionTypes'> = {
  objectTypes: [
    defineObject({
      apiName: itineraryType,
      displayName: '行程连续跟进',
      description: 'Dependencies, evidence and the current disposition of one inbound transfer on its original schedule.',
      shape: fields,
      descriptions: {
        sources: 'Non-link source metadata (such as original hotel check-in date); authoritative source references are stored as Links',
      },
      interfaces: {
        [continuousObservationInterfaceName]: {
          properties: identityMap(['name', 'state', 'scheduleId', 'nextCheckAt', 'checkedAt']),
          links: {},
          actions: {},
        },
      },
    }),
  ],
  linkTypes: targets.map(([apiName, name, type, reverse, description]) =>
    defineLink({
      apiName,
      description,
      from: { type: itineraryType, name, cardinality: 'one' },
      to: { type, name: reverse, cardinality: 'many' },
    }),
  ),
  functionTypes: [
    ...operations.map(([action, input, description]) => ({
      apiName: toFunctionName(action),
      description,
      parameters: jsonSchema(input),
      returns: jsonSchema(ref),
      edits: true,
      dependencies: {
        objectTypes: [
          itineraryType,
          ...new Set(targets.map(([, , type]) => type)),
          'ScheduleResource',
          'CalendarAvailability',
          ...(action === 'StartItineraryContinuity' ? ['CalendarJourney'] : []),
        ],
        linkTypes: [
          'DrivingOrigin', 'DrivingDestination', 'ActivityPlan', 'ActivityDependency',
          'PlanResource', 'PlanAvailability', 'ResourceAvailability', 'ActivityResource',
          ...targets.map(([name]) => name),
          ...(action === 'StartItineraryContinuity' ? ['CalendarJourneyPlan'] : []),
        ],
      },
    })),
    {
      apiName: itineraryProposalCriterion,
      description: 'Check whether the reviewed transfer proposal is still current.',
      parameters: jsonSchema(applyItineraryProposalInput),
      returns: jsonSchema(z.boolean()),
      dependencies: { objectTypes: [itineraryType] },
    },
  ],
  actionTypes: operations.map(([apiName, input, description, parameters]) => ({
    apiName,
    description,
    parameters: jsonSchema(input),
    function: toFunctionName(apiName),
    objectParameters: (parameters ?? { continuity: itineraryType }) as Record<string, string>,
    submissionCriteria: apiName === 'ApplyItineraryTransferProposal' ? [{
      function: itineraryProposalCriterion,
      arguments: {
        continuity: { parameter: 'continuity' },
        revision: { parameter: 'revision' },
        assessmentDigest: { parameter: 'assessmentDigest' },
        confirmNoActiveRide: { parameter: 'confirmNoActiveRide' },
      },
      message: 'Approve the latest evaluated itinerary revision',
    }] : [],
  })),
};
