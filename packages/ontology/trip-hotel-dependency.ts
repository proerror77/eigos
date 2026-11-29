import { z } from 'zod';
import {
  defineLink,
  defineObject,
  isoTimestamp,
  jsonSchema,
  positiveInt,
  toFunctionName,
} from './primitives.js';
import { objectRefSchema, type OntologyDocument } from './schema.js';

export const hotelBookingType = 'FliggyHotelBooking';
export const hotelCancellationLog = 'FliggyHotelBookingStateLog';
export const hotelDependencyLink = 'TripHotelBooking';
export const tripHotelReviewType = 'TripHotelDependencyReview';
export const tripHotelCurrent = 'tripHotelDependencyIsCurrent';
export const executeHotelDependentTrip = 'ExecuteHotelDependentTrip';
export const hotelDependencyCriterion = {
  function: tripHotelCurrent,
  arguments: { trip: { parameter: 'trip' } },
  message: 'The linked hotel booking requires trip review and renewed authorization',
};

export const bindTripHotelInput = z.strictObject({
  trip: objectRefSchema,
  plan: objectRefSchema,
  booking: objectRefSchema,
  revision: positiveInt,
});
export const reviewTripHotelInput = z.strictObject({
  trip: objectRefSchema,
  booking: objectRefSchema,
  transition: objectRefSchema,
});
export const replanTripHotelInput = z.strictObject({
  trip: objectRefSchema,
  dependencyReview: objectRefSchema,
  travel: objectRefSchema,
  revision: positiveInt,
});

const reviewProperties = {
  id: z.string(),
  name: z.string(),
  reviewedAt: isoTimestamp,
  transition: objectRefSchema,
  orderState: z.enum(['not_submitted', 'original_order', 'dispatch_unresolved']),
  readback: z.enum(['not_needed', 'verified', 'unavailable', 'original_identity_required']),
  requiresAuthorization: z.boolean(),
  suspendedScheduleId: z.string().optional(),
  authorizationState: z.enum(['not_required', 'awaiting_authorization', 'awaiting_original_order', 'authorized', 'superseded']),
  plannedTripRevision: positiveInt.optional(),
  authorizationRequestId: z.string().optional(),
};

export const tripHotelDependencyDefinition: Pick<OntologyDocument, 'objectTypes' | 'linkTypes' | 'functionTypes' | 'actionTypes'> = {
  objectTypes: [
    defineObject({
      apiName: tripHotelReviewType,
      displayName: '接送依赖复核',
      description: 'Disposition of an existing trip after a confirmed change to its hotel booking. Anchored on the affected EventTrip (whose plan and ride order are immutable) while retaining a historical link to the canceled booking.',
      shape: reviewProperties,
      descriptions: {
        transition: 'Reference to the committed FliggyHotelBookingStateLog transition (virtual process log) that triggered this review.',
      },
    }),
  ],
  linkTypes: [
    defineLink({
      apiName: hotelDependencyLink,
      description: 'The original booking on which this trip depends.',
      from: { type: 'EventTrip', name: 'hotelBooking', cardinality: 'one' },
      to: { type: hotelBookingType, name: 'dependentTrips', cardinality: 'many' },
    }),
    defineLink({
      apiName: 'TripHotelReviewTrip',
      description: 'The affected trip (anchors the plan and any original ride order through EventTrip).',
      from: { type: tripHotelReviewType, name: 'trip', cardinality: 'one' },
      to: { type: 'EventTrip', name: 'hotelDependencyReviews', cardinality: 'many' },
    }),
    defineLink({
      apiName: 'TripHotelReviewBooking',
      description: 'Immutable historical snapshot link to the original canceled booking whose transition triggered this review (preserved even after EventTrip.hotelBooking is rebound to a replacement).',
      from: { type: tripHotelReviewType, name: 'booking', cardinality: 'one' },
      to: { type: hotelBookingType, name: 'tripDependencyReviews', cardinality: 'many' },
    }),
  ],
  functionTypes: [
    {
      apiName: tripHotelCurrent,
      description: 'Check the current booking that an original trip depends on.',
      parameters: jsonSchema(z.strictObject({ trip: objectRefSchema })),
      returns: jsonSchema(z.boolean()),
      dependencies: { objectTypes: ['EventTrip', hotelBookingType], linkTypes: [hotelDependencyLink] },
    },
    {
      apiName: toFunctionName('BindTripHotelBooking'),
      description: 'Declare the approved booking dependency of one original plan and trip.',
      parameters: jsonSchema(bindTripHotelInput),
      returns: jsonSchema(objectRefSchema),
      edits: true,
      dependencies: { objectTypes: ['EventTrip', 'SchedulePlan', hotelBookingType], linkTypes: ['TripPlan', hotelDependencyLink] },
    },
    {
      apiName: toFunctionName('ReplanTripHotelDependency'),
      description: 'Revalidate travel timing on the original affected trip before renewed approval.',
      parameters: jsonSchema(replanTripHotelInput),
      returns: jsonSchema(objectRefSchema),
      edits: true,
      dependencies: {
        objectTypes: ['EventTrip', 'SchedulePlan', tripHotelReviewType],
        interfaceTypes: ['DrivingEstimate'],
        linkTypes: [hotelDependencyLink, 'TripPlan', 'TripTravel', 'TripEvent', 'TripActivities', 'TripHotelReviewTrip'],
      },
    },
    {
      apiName: toFunctionName('ReviewTripHotelDependency'),
      source: 'Didi',
      description: 'Recheck original ride execution and hold a stale pending dispatch.',
      parameters: jsonSchema(reviewTripHotelInput),
      returns: jsonSchema(objectRefSchema),
      edits: true,
      dependencies: {
        objectTypes: [tripHotelReviewType, 'EventTrip', 'SchedulePlan', 'DidiRideOrder', hotelBookingType, hotelCancellationLog],
        linkTypes: [hotelDependencyLink, 'TripPlan', 'TripOrder', 'TripHotelReviewTrip', 'TripHotelReviewBooking'],
      },
    },
  ],
  actionTypes: [
    {
      apiName: 'BindTripHotelBooking',
      description: 'Bind the original hotel booking that the trip depends on.',
      parameters: jsonSchema(bindTripHotelInput),
      objectParameters: { trip: 'EventTrip', plan: 'SchedulePlan', booking: hotelBookingType },
      submissionCriteria: [],
      function: toFunctionName('BindTripHotelBooking'),
    },
    {
      apiName: 'ReplanTripHotelDependency',
      description: 'Update the original trip using a fresh route and the current schedule constraints.',
      parameters: jsonSchema(replanTripHotelInput),
      objectParameters: { trip: 'EventTrip', travel: 'DrivingEstimate', dependencyReview: tripHotelReviewType },
      submissionCriteria: [hotelDependencyCriterion],
      function: toFunctionName('ReplanTripHotelDependency'),
    },
    {
      apiName: 'ReviewTripHotelDependency',
      description: 'Record the impact of a confirmed hotel cancellation on this trip.',
      parameters: jsonSchema(reviewTripHotelInput),
      objectParameters: { trip: 'EventTrip', booking: hotelBookingType, transition: hotelCancellationLog },
      submissionCriteria: [],
      function: toFunctionName('ReviewTripHotelDependency'),
      typeClasses: [{ kind: 'observation', name: 'readback' }],
    },
  ],
};
