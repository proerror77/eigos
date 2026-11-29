import { z } from 'zod';
import { itineraryAssessment, itineraryAutomation, itineraryManualHandoff, itineraryPlanEdit } from './itinerary-continuity.js';
import { defineLink, isoTimestamp, jsonSchema, positiveInt } from './primitives.js';
import { objectRefSchema as ref, type OntologyDocument } from './schema.js';
import { nullableTimestamp } from './watch-contract.js';

export const calendarJourneyPlanLink = 'CalendarJourneyPlan';
export const attachCalendarJourneyInput = z.strictObject({
  plan: ref,
  journey: ref,
  revision: positiveInt,
});
export const scheduleJourneyInput = z.strictObject({ plan: ref });
const linkedObject = z.object({ ref, revision: positiveInt, properties: z.record(z.string(), z.unknown()) });
const namedRef = z.object({ ref, name: z.string().optional() });
const overview = z.object({
  plan: namedRef.extend({ revision: positiveInt }),
  activities: z.array(linkedObject),
  calendarAvailability: z.array(z.object({
    ref,
    evidence: z.string().optional(),
    complete: z.boolean().optional(),
    observedAt: isoTimestamp.optional(),
    expiresAt: isoTimestamp.optional(),
  })),
  calendarJourneys: z.array(namedRef.extend({ state: z.string().optional(), nextCheckAt: nullableTimestamp.optional() })),
  flightWatches: z.array(namedRef.extend({ state: z.string().optional() })),
  trips: z.array(z.object({ ref, state: z.string().optional() })),
  originalOrders: z.array(namedRef.extend({
    state: z.string().nullable(),
    evidence: z.string().nullable(),
    independentRead: z.boolean().nullable(),
    canceled: z.boolean(),
  })),
  followups: z.array(z.object({
    ref,
    revision: positiveInt,
    state: z.string().optional(),
    nextCheckAt: nullableTimestamp.optional(),
    automation: itineraryAutomation.nullable(),
    assessment: itineraryAssessment.nullable(),
    planEdit: itineraryPlanEdit.nullable(),
    handoff: itineraryManualHandoff.nullable(),
    history: z.array(linkedObject),
  })),
  hotelReviews: z.array(linkedObject),
  restricted: z.array(z.string()),
});

export const scheduleJourneyDefinition: Pick<OntologyDocument, 'linkTypes' | 'actionTypes' | 'functionTypes'> = {
  linkTypes: [
    defineLink({
      apiName: calendarJourneyPlanLink,
      description: 'The original plan followed by this calendar journey.',
      from: { type: 'CalendarJourney', name: 'plan', cardinality: 'one' },
      to: { type: 'SchedulePlan', name: 'calendarJourneys', cardinality: 'many' },
    }),
  ],
  functionTypes: [
    {
      apiName: 'attachCalendarJourneyToPlan',
      description: 'Attach an owned calendar journey to its original plan.',
      parameters: jsonSchema(attachCalendarJourneyInput),
      returns: jsonSchema(ref),
      edits: true,
      dependencies: { objectTypes: ['SchedulePlan', 'CalendarJourney'], linkTypes: [calendarJourneyPlanLink] },
    },
    {
      apiName: 'readScheduleJourney',
      description: 'Read the linked activities, calendar evidence, original orders and itinerary follow-up from one plan.',
      parameters: jsonSchema(scheduleJourneyInput),
      returns: jsonSchema(overview),
      dependencies: {
        objectTypes: [
          'SchedulePlan', 'CalendarJourney', 'ScheduledActivity', 'EventTrip', 'ItineraryContinuity',
          'FliggyHotelBooking', 'FliggyFlightBooking', 'DidiRideOrder', 'EventRegistration', 'FlightWatch',
          'TripHotelDependencyReview', 'ItineraryContinuityStateLog', 'CalendarAvailability',
        ],
        linkTypes: [
          calendarJourneyPlanLink, 'PlanAvailability', 'ActivityPlan', 'TripPlan', 'TripOrder', 'TripRegistration', 'TripHotelBooking',
          'ItineraryContinuityPlan', 'ItineraryContinuityRideOrder', 'ItineraryContinuityHotelBooking', 'ItineraryContinuityFlightBooking',
          'ItineraryContinuityFlightWatch', 'FliggyFlightBookingWatch', 'TripHotelReviewTrip', 'ItineraryContinuityStateLogProcess',
        ],
      },
    },
  ],
  actionTypes: [
    {
      apiName: 'AttachCalendarJourneyToPlan',
      description: 'Attach the authorized calendar monitor to the selected original plan.',
      parameters: jsonSchema(attachCalendarJourneyInput),
      objectParameters: { plan: 'SchedulePlan', journey: 'CalendarJourney' },
      submissionCriteria: [],
      function: 'attachCalendarJourneyToPlan',
    },
  ],
};
