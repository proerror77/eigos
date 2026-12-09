import { z } from 'zod';
import {
  currencyCode,
  defineLink,
  defineObject,
  defineProperties,
  evidenceOf,
  identityMap,
  isoTimestamp as time,
  jsonSchema as json,
  serviceEvidence as evidence,
  sha256Digest,
  shortText,
} from './primitives.js';
import {
  commitmentApproval,
  commitmentContact,
  commitmentState,
  observedReceipt,
  rideCommitmentTerms,
  termsDigest,
} from './network-contract.js';
import { objectRefSchema as ref, type OntologyDocument } from './schema.js';

export const driveInput = z.strictObject({ origin: ref, destination: ref });
export const tripInput = z.strictObject({
  plan: ref,
  event: ref,
  travel: ref,
  sourceTaskId: z.uuid().optional(),
  waitMinutes: z.number().int().min(0).max(120).default(10),
  entryMinutes: z.number().int().min(0).max(120).default(10),
});
export const tripRef = z.strictObject({ trip: ref });
export const didiOrderRef = z.strictObject({ order: ref });
export const refreshDidiRideOrderStatusAction = 'RefreshDidiRideOrderStatus';
export const refreshDidiRideOrderStatusFunction = 'refreshDidiRideOrderStatus';
export const didiOrderEvidence = evidenceOf(['live', 'provider_mock', 'synthetic', 'pa_reported']);
export const cancelRideInput = didiOrderRef.extend({
  confirmCancellation: z.literal(true),
  reason: z.string().trim().min(1).max(500).optional(),
});
export const confirmDidiRideCommitmentAction = 'ConfirmDidiRideCommitment';
export const confirmDidiRideCommitmentFunction = 'confirmDidiRideCommitment';
export const cancelDidiRideCommitmentAction = 'CancelDidiRideCommitment';
export const cancelDidiRideCommitmentFunction = 'cancelDidiRideCommitment';
export const confirmDidiRideCommitmentInput = didiOrderRef.extend({
  approval: commitmentApproval,
  contact: commitmentContact,
});
export const cancelDidiRideCommitmentInput = didiOrderRef.extend({
  reason: z.string().trim().min(1).max(200),
});
export const rideCancellationReceipt = z.strictObject({
  confirmedAt: time,
  evidence: z.enum(['provider_response', 'original_order_readback']),
  receiptDigest: z.string().length(64),
});
export const didiOrderRead = z.strictObject({
  order: ref,
  orderId: z.string().min(1).max(500),
  status: z.string(),
  independentRead: z.boolean(),
  evidence: didiOrderEvidence,
  observedAt: time,
  cancellation: z.enum(['unrequested', 'unresolved', 'confirmed']),
  cancellationReceipt: rideCancellationReceipt.nullable(),
});
export const permitSchema = z.strictObject({
  category: shortText,
  maxEstimateMinor: z.string().regex(/^(0|[1-9]\d{0,11})$/),
  currency: currencyCode,
  earliestCall: time,
  latestCall: time,
  acceptVariableFinalFare: z.literal(true),
  venueConfirmed: z.literal(true),
  registration: ref,
});
export const authorizeTripInput = tripRef.extend({ revision: z.number().int().positive(), permit: permitSchema });
export const registrationInput = z.strictObject({ event: ref, ticketId: shortText, sourceTaskId: z.uuid().optional() });
export const registrationRef = z.strictObject({ registration: ref });
export const registrationAuthorization = registrationRef.extend({
  revision: z.number().int().positive(),
  expiresAt: time,
});
export const registrationReply = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.enum(['confirmed', 'pending_approval', 'waitlisted', 'rejected']),
    eventId: shortText,
    ticketId: shortText,
    registrationId: shortText,
    participantRef: shortText,
    accountRef: shortText,
    amountMinor: z.literal('0'),
    independentRead: z.literal(true),
    observedAt: time,
    proofDigest: sha256Digest,
  }),
  z.strictObject({ status: z.enum(['unsupported', 'unavailable', 'denied', 'unknown']), reason: shortText }),
]);
const base = { id: z.string(), name: z.string() };
const object = (apiName: string, shape: Record<string, z.ZodType>, description: string) =>
  defineObject({ apiName, description, shape: { ...base, ...shape } });
const functions = [
  ['observeDidiDrivingTime', driveInput, 'Read current DiDi driving duration for provider-resolved endpoints.', 'Didi'],
  ['planEventTrip', tripInput, 'Reserve travel and attendance time in a scenario using a fresh driving observation.'],
  [
    'authorizeEventTrip',
    authorizeTripInput,
    'The PA explicitly authorizes one trip, bounded timing, selected category and maximum estimated fare. Final fare is variable.',
  ],
  [
    'executeEventTrip',
    tripRef,
    'Refresh event, route and PA availability; replan within the permit; dispatch at the calculated time.',
    'Didi',
  ],
  [
    'cancelEventTrip',
    tripRef,
    'Stop pending scheduled execution. Does not cancel an already dispatched provider order.',
  ],
  [
    'prepareEventRegistration',
    registrationInput,
    'Prepare an exact zero-charge participant ticket registration for PA authorization.',
  ],
  [
    'authorizeEventRegistration',
    registrationAuthorization,
    'Authorize this exact participant registration, never an organizer guest-list edit.',
  ],
  [
    'executeEventRegistration',
    registrationRef,
    'Ask the original PA to execute or read back the authorized participant registration.',
  ],
  [
    'refreshEventRegistration',
    registrationRef,
    'Read the original participant registration again, including pending approval or waitlist transitions. Never submit another registration.',
    'Luma',
  ],
  [
    'refreshDidiRideOrder',
    tripRef,
    'Independently read the original provider order; no unscoped account-order query.',
    'Didi',
  ],
] as const;
export const travelDefinition: OntologyDocument = {
  id: 'EigosTravel',
  version: '1',
  objectTypes: [
    object(
      'DidiDrivingEstimate',
      {
        durationSeconds: z.number().int().positive(),
        distanceMeters: z.number().int().nonnegative(),
        bindingId: z.string(),
        authorityId: z.string(),
        observedAt: time,
        expiresAt: time,
        evidence,
        receiptDigest: z.string(),
      },
      'A current route duration; an estimate, not an arrival guarantee.',
    ),
    object(
      'EventTrip',
      {
        eventStart: time,
        eventEnd: time,
        callAt: time,
        departAt: time,
        arriveAt: time,
        waitMinutes: z.number(),
        entryMinutes: z.number(),
        state: z.enum(['proposed', 'authorized', 'dispatched', 'canceled']),
        permit: permitSchema.nullable(),
        scheduleId: z.string().nullable(),
        sourceTaskId: z.string().nullable(),
        eventIdentity: z.string(),
        eventBindingId: z.string(),
        sourceAuthority: z.string(),
        venueAddress: z.string(),
        nextCheckAt: time.nullable(),
      },
      'A plan linking an event, calendar allocation, travel estimate and authorized timed ride.',
    ),
    object(
      'EventRegistration',
      {
        ticketId: z.string(),
        eventId: z.string(),
        state: z.enum(['proposed', 'authorized', 'confirmed', 'pending_approval', 'waitlisted', 'rejected', 'unknown']),
        expiresAt: time.nullable(),
        scheduleId: z.string().nullable(),
        sourceTaskId: z.string().nullable(),
        registrationId: z.string().nullable(),
        participantRef: z.string().nullable(),
        evidence: z.enum(['none', 'pa_reported']),
        observedAt: time.nullable(),
        proofDigest: z.string().nullable(),
        independentRead: z.boolean(),
      },
      'Participant registration. A proposed operation or PA-reported result is distinct from a direct provider receipt.',
    ),
    object(
      'DidiRideOrder',
      {
        orderId: z.string(),
        status: z.string(),
        state: z.enum(['created', 'reported', 'unknown']),
        independentRead: z.boolean(),
        evidence: didiOrderEvidence,
        observedAt: time,
        contentDigest: z.string(),
        bindingId: z.string(),
        sourceAuthority: sha256Digest.optional(),
        cancellationReceipt: rideCancellationReceipt.optional(),
        commitmentState: commitmentState.optional(),
        termsDigest: termsDigest.optional(),
        expiresAt: time.optional(),
        receipts: z.array(observedReceipt).max(20).optional(),
        originName: rideCommitmentTerms.shape.originName.optional(),
        destinationName: rideCommitmentTerms.shape.destinationName.optional(),
        city: rideCommitmentTerms.shape.city.optional(),
        pickupAt: rideCommitmentTerms.shape.pickupAt,
        vehicleClass: rideCommitmentTerms.shape.vehicleClass,
        estimatedAmountMinor: rideCommitmentTerms.shape.estimatedAmountMinor,
        currency: rideCommitmentTerms.shape.currency,
      },
      'The exact original ride order and latest independent status report. Creation does not mean arrival or completion.',
    ),
  ],
  interfaceTypes: [
    {
      apiName: 'AttendableEvent',
      description: 'An event that can be selected for participant registration and travel planning.',
      properties: defineProperties({
        name: z.string(),
        start: time,
        end: time,
        timeZone: z.string(),
        status: z.enum(['active', 'canceled', 'unknown']),
        locationPrecision: z.enum(['exact', 'coarse', 'online', 'unknown']),
        registrationOpen: z.boolean(),
        approvalRequired: z.boolean(),
      }),
      optionalProperties: [],
      links: {
        registrations: { target: 'EventRegistration', cardinality: 'many', required: true },
        trips: { target: 'EventTrip', cardinality: 'many', required: true },
      },
      actions: {
        register: {
          parameters: json(registrationInput),
          objectParameters: { event: 'AttendableEvent' },
          required: true,
        },
      },
    },
    {
      apiName: 'DrivingEstimate',
      description: 'Provider-neutral road travel duration and endpoints; choose a concrete routing implementation.',
      properties: defineProperties({
        name: z.string(),
        durationSeconds: z.number().int(),
        distanceMeters: z.number().int(),
        observedAt: time,
        expiresAt: time,
        evidence,
      }),
      optionalProperties: [],
      links: {
        origin: { target: 'Location', cardinality: 'one', required: true },
        destination: { target: 'Location', cardinality: 'one', required: true },
      },
      actions: {
        observe: {
          parameters: json(driveInput),
          objectParameters: { origin: 'Location', destination: 'Location' },
          required: true,
        },
      },
    },
    {
      apiName: 'RideOrder',
      description: 'Original ride order identity and observed status, independent of supplier.',
      properties: defineProperties({
        name: z.string(),
        orderId: z.string(),
        status: z.string(),
        state: z.string(),
        observedAt: time,
        independentRead: z.boolean(),
        evidence: didiOrderEvidence,
      }),
      optionalProperties: [],
      links: {},
      actions: {
        refresh: {
          parameters: json(didiOrderRef),
          objectParameters: { order: 'RideOrder' },
          required: false,
        },
      },
    },
  ],
  linkTypes: [
    defineLink({ apiName: 'DrivingOrigin', from: { type: 'DidiDrivingEstimate', name: 'origin' }, to: { type: 'Place', name: 'drivingOrigins' } }),
    defineLink({ apiName: 'DrivingDestination', from: { type: 'DidiDrivingEstimate', name: 'destination' }, to: { type: 'Place', name: 'drivingDestinations' } }),
    defineLink({ apiName: 'TripEvent', from: { type: 'EventTrip', name: 'event' }, to: { type: 'LumaEvent', name: 'trips' } }),
    defineLink({ apiName: 'TripPlan', from: { type: 'EventTrip', name: 'plan' }, to: { type: 'SchedulePlan', name: 'trips' } }),
    defineLink({ apiName: 'TripTravel', from: { type: 'EventTrip', name: 'travel' }, to: { type: 'DidiDrivingEstimate', name: 'trips' } }),
    defineLink({ apiName: 'TripActivities', from: { type: 'EventTrip', name: 'activities', cardinality: 'many' }, to: { type: 'ScheduledActivity', name: 'trip', cardinality: 'one' } }),
    defineLink({ apiName: 'RegistrationEvent', from: { type: 'EventRegistration', name: 'event' }, to: { type: 'LumaEvent', name: 'registrations' } }),
    defineLink({ apiName: 'TripRegistration', from: { type: 'EventTrip', name: 'registration' }, to: { type: 'EventRegistration', name: 'trips' } }),
    defineLink({ apiName: 'TripOrder', from: { type: 'EventTrip', name: 'order' }, to: { type: 'DidiRideOrder', name: 'trips' } }),
  ],
  functionTypes: [
    ...functions.map(([apiName, input, description, source]) => ({
      apiName,
      description,
      parameters: json(input),
      returns: json(ref),
      edits: true,
      ...(source ? { source } : {}),
    })),
    {
      apiName: 'readDrivingEstimate',
      description: 'Read the current routing observation and exact endpoints from its implementation.',
      parameters: json(z.strictObject({ travel: ref })),
      returns: json(z.record(z.string(), z.unknown())),
    },
    {
      apiName: 'readEventTrip',
      description: 'Read the trip and correlated scheduled task without confusing a submitted plan with fulfillment.',
      parameters: json(tripRef),
      returns: json(z.record(z.string(), z.unknown())),
    },
    {
      apiName: 'readEventRegistration',
      description: 'Read the participant registration and its original execution task.',
      parameters: json(registrationRef),
      returns: json(z.record(z.string(), z.unknown())),
    },
  ],
  actionTypes: functions.map(([name, input, description]) => {
    const objectParameters: Record<string, string> =
      name === 'observeDidiDrivingTime'
        ? { origin: 'Location', destination: 'Location' }
        : name === 'planEventTrip'
          ? { plan: 'SchedulePlan', event: 'AttendableEvent', travel: 'DrivingEstimate' }
          : name === 'prepareEventRegistration'
            ? { event: 'AttendableEvent' }
            : name.includes('Registration')
              ? { registration: 'EventRegistration' }
              : { trip: 'EventTrip' };
    return {
      apiName: name[0]!.toUpperCase() + name.slice(1),
      description,
      parameters: json(input),
      objectParameters,
      submissionCriteria: [],
      function: name,
    };
  }),
  dataSources: [],
};
travelDefinition.objectTypes.find((type) => type.apiName === 'DidiDrivingEstimate')!.interfaces.DrivingEstimate = {
  properties: identityMap(['name', 'durationSeconds', 'distanceMeters', 'observedAt', 'expiresAt', 'evidence']),
  links: { origin: 'origin', destination: 'destination' },
  actions: {
    observe: { action: 'ObserveDidiDrivingTime', parameters: { origin: 'origin', destination: 'destination' } },
  },
};

const didiRideOrder = travelDefinition.objectTypes.find(type => type.apiName === 'DidiRideOrder')!;
// CancelableRideOrder extends RideOrder; compileTypes() derives DidiRideOrder.interfaces.RideOrder automatically.
didiRideOrder.interfaces.CancelableRideOrder = {
  properties: identityMap(['name', 'orderId', 'status', 'state', 'observedAt', 'independentRead', 'evidence']),
  links: {},
  actions: {
    cancel: { action: 'CancelDidiRideOrder', parameters: {
      order: 'order', confirmCancellation: 'confirmCancellation', reason: 'reason',
    } },
    refresh: { action: refreshDidiRideOrderStatusAction, parameters: { order: 'order' } },
  },
};
didiRideOrder.interfaces.NetRideCommitment = {
  properties: {
    state: 'commitmentState',
    termsDigest: 'termsDigest',
    expiresAt: 'expiresAt',
    receipts: 'receipts',
    originName: 'originName',
    destinationName: 'destinationName',
    city: 'city',
    pickupAt: 'pickupAt',
    vehicleClass: 'vehicleClass',
    estimatedAmountMinor: 'estimatedAmountMinor',
    currency: 'currency',
  },
  links: {},
  actions: {
    confirm: {
      action: confirmDidiRideCommitmentAction,
      parameters: { commitment: 'order', approval: 'approval', contact: 'contact' },
    },
    cancel: {
      action: cancelDidiRideCommitmentAction,
      parameters: { commitment: 'order', reason: 'reason' },
    },
    reconcile: {
      action: refreshDidiRideOrderStatusAction,
      parameters: { commitment: 'order' },
    },
  },
};

const originalDidiOrderDependencies = {
  objectTypes: ['DidiRideOrder', 'EventTrip'], linkTypes: ['TripOrder'], interfaceTypes: ['RideOrder'],
};
const cancelDidiRideOrder = {
  apiName: 'cancelDidiRideOrder',
  description: 'Cancel the exact linked DiDi order after explicit PA confirmation. Recover the original attempt if its outcome is uncertain.',
  parameters: json(cancelRideInput),
  returns: json(ref),
  edits: true,
  source: 'Didi',
  dependencies: originalDidiOrderDependencies,
};
const refreshDidiRideOrderStatus = {
  apiName: refreshDidiRideOrderStatusFunction,
  description: 'Independently read the latest DiDi status of an existing linked DidiRideOrder (timed trip or immediate ride). No unscoped account-order query.',
  parameters: json(didiOrderRef),
  returns: json(ref),
  edits: true,
  source: 'Didi',
  dependencies: originalDidiOrderDependencies,
};
const confirmDidiRideCommitment = {
  apiName: confirmDidiRideCommitmentFunction,
  description: 'Confirm an approved EigosNetwork RideCommitment against the original linked DiDi order via independent readback and record an observed receipt.',
  parameters: json(confirmDidiRideCommitmentInput),
  returns: json(ref),
  edits: true,
  source: 'Didi',
  dependencies: originalDidiOrderDependencies,
};
const cancelDidiRideCommitment = {
  apiName: cancelDidiRideCommitmentFunction,
  description: 'Cancel an original linked DiDi order through the EigosNetwork RideCommitment contract and record an observed cancellation receipt.',
  parameters: json(cancelDidiRideCommitmentInput),
  returns: json(ref),
  edits: true,
  source: 'Didi',
  dependencies: originalDidiOrderDependencies,
};
export const didiOrderDefinitions: Pick<OntologyDocument, 'interfaceTypes' | 'functionTypes' | 'actionTypes'> = {
  interfaceTypes: [{
    apiName: 'CancelableRideOrder',
    extends: ['RideOrder'],
    description: 'Original ride order that the PA can explicitly ask its supplier to cancel.',
    properties: {},
    optionalProperties: [],
    links: {},
    actions: {
      cancel: { parameters: json(cancelRideInput), objectParameters: { order: 'CancelableRideOrder' }, required: true },
    },
  }],
  functionTypes: [
    cancelDidiRideOrder,
    refreshDidiRideOrderStatus,
    confirmDidiRideCommitment,
    cancelDidiRideCommitment,
    {
      apiName: 'readDidiRideOrder',
      description: 'Read the linked original order and the verified or unresolved cancellation outcome.',
      parameters: json(didiOrderRef),
      returns: json(didiOrderRead),
      dependencies: originalDidiOrderDependencies,
    },
  ],
  actionTypes: [{
    apiName: 'CancelDidiRideOrder',
    description: cancelDidiRideOrder.description,
    parameters: cancelDidiRideOrder.parameters,
    objectParameters: { order: 'DidiRideOrder' },
    submissionCriteria: [],
    function: cancelDidiRideOrder.apiName,
  }, {
    apiName: refreshDidiRideOrderStatusAction,
    description: refreshDidiRideOrderStatus.description,
    parameters: refreshDidiRideOrderStatus.parameters,
    objectParameters: { order: 'DidiRideOrder' },
    submissionCriteria: [],
    typeClasses: [{ kind: 'observation', name: 'readback' }],
    function: refreshDidiRideOrderStatus.apiName,
  }, {
    apiName: confirmDidiRideCommitmentAction,
    description: confirmDidiRideCommitment.description,
    parameters: confirmDidiRideCommitment.parameters,
    objectParameters: { order: 'DidiRideOrder' },
    submissionCriteria: [],
    function: confirmDidiRideCommitment.apiName,
  }, {
    apiName: cancelDidiRideCommitmentAction,
    description: cancelDidiRideCommitment.description,
    parameters: cancelDidiRideCommitment.parameters,
    objectParameters: { order: 'DidiRideOrder' },
    submissionCriteria: [],
    function: cancelDidiRideCommitment.apiName,
  }],
};
