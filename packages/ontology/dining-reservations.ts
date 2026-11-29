import { sandboxAgentCapability } from './agent-profiles.js';
import { z } from 'zod';
import {
  cancelCommitmentInput, commitmentApproval, commitmentContact, commitmentState, observedReceipt,
  tableReservationTerms, termsDigest,
} from './network-contract.js';
import {
  defineLink, defineObject, httpsUrl, identityMap, isoDate, isoTimestamp, jsonSchema as json, localTime,
  sha256Digest, toFunctionName, trimmedText,
} from './primitives.js';
import { restaurantVenueType, restaurantVisitLink, restaurantVisitType } from './restaurant-services.js';
import { objectRefSchema, type OntologyDocument } from './schema.js';

const venueName = trimmedText(160);
const webUrl = httpsUrl(1000);
const bookingId = z.string().min(1).max(120);
export const diningWebSource = 'DiningWebBooking';
export const diningMiniProgramSource = 'PADiningMiniProgram';
export const diningReservationType = 'DiningReservation';
export const diningReservationVenueLink = 'DiningReservationVenue';
export const diningReservationVisitLink = 'DiningReservationVisit';
export const diningWebQuery = z.strictObject({
  restaurant: venueName, city: venueName, date: isoDate, partySize: z.number().int().min(1).max(8),
});
export const diningWebAvailability = z.discriminatedUnion('status', [
  z.strictObject({
    ...diningWebQuery.shape, status: z.literal('observed'), evidence: z.literal('live'),
    officialPage: webUrl, bookingPage: webUrl, timeZone: venueName, observedAt: isoTimestamp,
    availableTimes: z.array(localTime).max(96),
  }),
  z.strictObject({
    status: z.literal('unavailable'), reason: z.enum(['venue-not-connected', 'date-out-of-range', 'page-unavailable']),
  }),
]);

export const diningWebTerms = diningWebQuery.extend({
  time: localTime,
  seating: tableReservationTerms.shape.seating,
});
export const diningMiniProgramQuery = diningWebQuery.extend({ branch: venueName });
export const diningMiniProgramTerms = diningMiniProgramQuery.extend({
  time: localTime,
  seating: tableReservationTerms.shape.seating,
});
export const diningReservationTerms = diningWebTerms.extend({ branch: venueName.optional() });
export const diningPrepareWebInput = diningWebTerms.extend({
  venue: objectRefSchema.optional(),
  visit: objectRefSchema.optional(),
});
export const diningPrepareMiniProgramInput = diningMiniProgramTerms.extend({
  venue: objectRefSchema.optional(),
  visit: objectRefSchema.optional(),
});
export const diningBookingReceipt = z.strictObject({
  ...diningReservationTerms.shape,
  reference: sha256Digest,
  bookingId,
  status: z.enum(['confirmed', 'canceled']).optional(),
  observedAt: isoTimestamp,
  verifiedBy: z.enum(['confirmation-page', 'original-order-lookup']),
  evidence: z.literal('synthetic'),
});
export const diningCommitmentReceipt = observedReceipt.extend({ evidence: z.literal('synthetic') });
export const diningSyntheticReceipt = diningCommitmentReceipt;
export const diningReservationRef = z.strictObject({ reservation: objectRefSchema });
export const diningReservationConfirmInput = diningReservationRef.extend({
  approval: commitmentApproval,
  contact: commitmentContact,
});
export const diningReservationSubmitInput = diningReservationConfirmInput;
export const diningReservationCancelInput = diningReservationRef.extend({
  reason: cancelCommitmentInput.shape.reason,
});
export const diningReservationLegacyData = z.strictObject({
  id: sha256Digest,
  name: venueName,
  terms: diningReservationTerms,
  environment: z.literal('synthetic'),
  channel: z.enum(['web', 'miniprogram']),
  binding: sha256Digest,
  state: z.enum(['prepared', 'unknown', 'confirmed']),
  receipt: diningBookingReceipt.nullable(),
});
export const diningReservationData = diningReservationTerms.extend({
  id: sha256Digest,
  name: venueName,
  termsDigest,
  expiresAt: isoTimestamp.optional(),
  environment: z.literal('synthetic'),
  channel: z.enum(['web', 'miniprogram']),
  binding: sha256Digest,
  state: commitmentState,
  bookingId: bookingId.optional(),
  verifiedBy: z.enum(['confirmation-page', 'original-order-lookup']).optional(),
  receipts: z.array(diningCommitmentReceipt).max(20),
});
export const diningReservationReadResult = diningReservationData.omit({ binding: true }).extend({
  venue: objectRefSchema.optional(),
  visit: objectRefSchema.optional(),
});

export const diningMiniProgramTarget = z.strictObject({
  name: venueName, publisher: venueName, timeZone: venueName,
});
export const diningMiniProgramRead = diningMiniProgramQuery.extend({ miniProgram: diningMiniProgramTarget });
const miniUnavailable = z.enum(['venue-not-connected', 'date-out-of-range', 'login-required', 'page-unavailable', 'unsupported-screen']);
export const diningMiniProgramObservation = z.discriminatedUnion('status', [
  diningMiniProgramRead.extend({
    status: z.literal('observed'), evidence: z.literal('pa_reported'), observedAt: isoTimestamp,
    availableTimes: z.array(localTime).max(96),
  }),
  z.strictObject({ status: z.literal('unavailable'), reason: miniUnavailable }),
]);
const miniObserved = diningMiniProgramObservation.options[0];
const diningMiniProgramAvailability = z.discriminatedUnion('status', [
  miniObserved.extend({ paRequestId: z.uuid() }), diningMiniProgramObservation.options[1],
]);
export const diningMiniProgramTestRequest = z.strictObject({
  environment: z.literal('synthetic'), testId: sha256Digest, reference: sha256Digest,
  terms: diningMiniProgramTerms,
});
export const diningMiniProgramTestCancelRequest = diningMiniProgramTestRequest.extend({
  reason: cancelCommitmentInput.shape.reason,
});
export const diningMiniProgramTestAttempt = z.strictObject({ status: z.enum(['attempted', 'unknown']) });
export const diningMiniProgramTestLookup = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('found'), receipt: diningBookingReceipt }),
  z.strictObject({ status: z.literal('unresolved') }),
]);
export const diningMiniProgramCapabilities = {
  availability: 'dining.miniprogram.availability',
  submitTest: 'dining.miniprogram.test.submit',
  cancelTest: 'dining.miniprogram.test.cancel',
  lookupTest: 'dining.miniprogram.test.lookup',
} as const;

export const diningReservationMachinery: NonNullable<OntologyDocument['objectTypes'][number]['machinery']> = {
  states: commitmentState.options.map(name => ({ name, terminal: name === 'canceled' || name === 'fulfilled' })),
  transitions: [
    { from: null, to: 'offered', action: 'PrepareDiningTestReservation' },
    { from: null, to: 'offered', action: 'PrepareDiningMiniProgramTestReservation' },
    { from: 'offered', to: 'confirmed', action: 'SubmitDiningTestReservation' },
    { from: 'offered', to: 'unknown', action: 'SubmitDiningTestReservation' },
    { from: 'unknown', to: 'confirmed', action: 'RefreshDiningTestReservation' },
    { from: 'confirmed', to: 'canceled', action: 'CancelDiningTestReservation' },
    { from: 'confirmed', to: 'unknown', action: 'CancelDiningTestReservation' },
    { from: 'unknown', to: 'canceled', action: 'RefreshDiningTestReservation' },
    { from: 'offered', to: 'expired' },
  ],
};

const edit = (apiName: string, parameters: z.ZodType, description: string, existing = false) => ({
  apiName, description, parameters: json(parameters),
  objectParameters: existing ? { reservation: diningReservationType } as Record<string, string> : {},
  function: toFunctionName(apiName), submissionCriteria: [], typeClasses: [sandboxAgentCapability],
});
const edits = [
  edit('PrepareDiningTestReservation', diningPrepareWebInput, 'Prepare exact terms for an explicitly requested synthetic restaurant web reservation.'),
  edit('PrepareDiningMiniProgramTestReservation', diningPrepareMiniProgramInput, 'Prepare exact terms for a synthetic WeChat mini-program reservation at the matching configured branch.'),
  edit('SubmitDiningTestReservation', diningReservationConfirmInput, 'Submit an approved synthetic reservation through its recorded channel. Look up its original reference if the response is lost.', true),
  edit('CancelDiningTestReservation', diningReservationCancelInput, 'Cancel a confirmed synthetic reservation through its recorded channel and verify cancellation by original-order lookup.', true),
  edit('RefreshDiningTestReservation', diningReservationRef, 'Look up an already attempted synthetic reservation or cancellation using its original reference and record a verified receipt.', true),
];

const netTableReservationProperties = [
  'state', 'termsDigest', 'expiresAt', 'receipts',
  'restaurant', 'city', 'branch', 'date', 'time', 'partySize', 'seating',
] as const;
const linkedDependencies = {
  objectTypes: [diningReservationType, restaurantVenueType, restaurantVisitType],
  linkTypes: [diningReservationVenueLink, diningReservationVisitLink, restaurantVisitLink],
};

export const submitDiningTestReservationV2Definition: OntologyDocument['functionTypes'][number] & { version: string } = {
  apiName: 'submitDiningTestReservation',
  version: '2.0.0',
  description: 'Submit an approved synthetic reservation through its recorded channel. Look up its original reference if the response is lost.',
  parameters: json(diningReservationConfirmInput),
  returns: json(objectRefSchema),
  edits: true,
  typeClasses: [sandboxAgentCapability],
  dependencies: { objectTypes: [diningReservationType] },
};

export const readDiningReservationV2Definition: OntologyDocument['functionTypes'][number] & { version: string } = {
  apiName: 'readDiningReservation',
  version: '2.0.0',
  typeClasses: [sandboxAgentCapability],
  parameters: json(diningReservationRef),
  dependencies: linkedDependencies,
  returns: json(diningReservationReadResult),
  description: 'Read this reservation’s recorded state, exact terms, linked venue/visit, and verified merchant receipts.',
};

/** Historical v50 unversioned dining reservation Function contracts preserved for seamless release upgrades. */
export const diningReservationLegacyFunctionTypes: OntologyDocument['functionTypes'] = [
  {
    apiName: 'submitDiningTestReservation',
    description: 'Submit a prepared synthetic reservation through its recorded channel. Look up its original reference if the response is lost.',
    parameters: json(diningReservationRef),
    returns: json(objectRefSchema),
    edits: true,
    typeClasses: [sandboxAgentCapability],
    dependencies: { objectTypes: [diningReservationType] },
  },
  {
    apiName: 'readDiningReservation',
    typeClasses: [sandboxAgentCapability],
    parameters: json(diningReservationRef),
    dependencies: { objectTypes: [diningReservationType] },
    returns: json(diningReservationLegacyData.omit({ binding: true })),
    description: 'Read this reservation’s recorded state, exact terms and verified merchant receipt.',
  },
];

export const diningReservations: Pick<OntologyDocument, 'objectTypes' | 'linkTypes' | 'functionTypes' | 'actionTypes'> = {
  objectTypes: [
    defineObject({
      apiName: diningReservationType,
      typeClasses: [sandboxAgentCapability],
      displayName: '餐厅订位',
      description: 'Exact dining reservation terms and merchant-confirmed outcome for the synthetic reservation pilot, implementing NetTableReservation.',
      schema: diningReservationData,
      interfaces: {
        NetTableReservation: {
          properties: identityMap(netTableReservationProperties),
          links: {},
          actions: {
            confirm: {
              action: 'SubmitDiningTestReservation',
              parameters: { commitment: 'reservation', approval: 'approval', contact: 'contact' },
            },
            cancel: {
              action: 'CancelDiningTestReservation',
              parameters: { commitment: 'reservation', reason: 'reason' },
            },
            reconcile: {
              action: 'RefreshDiningTestReservation',
              parameters: { commitment: 'reservation' },
            },
          },
        },
      },
    }),
  ],
  linkTypes: [
    defineLink({
      apiName: diningReservationVenueLink,
      description: 'The source venue associated with this synthetic dining reservation.',
      from: { type: diningReservationType, name: 'venue', cardinality: 'one' },
      to: { type: restaurantVenueType, name: 'diningReservations', cardinality: 'many' },
    }),
    defineLink({
      apiName: diningReservationVisitLink,
      description: 'The dated availability observation used to prepare this synthetic dining reservation.',
      from: { type: diningReservationType, name: 'visit', cardinality: 'one' },
      to: { type: restaurantVisitType, name: 'diningReservations', cardinality: 'many' },
    }),
  ],
  functionTypes: [
    {
      apiName: 'readDiningWebAvailability', source: diningWebSource, parameters: json(diningWebQuery),
      returns: json(diningWebAvailability), dependencies: {},
      description: 'Discover an online booking entry from the configured restaurant’s official homepage and read live openings for the exact local date and party size. Pass the restaurant and city, without a booking URL.',
    },
    {
      apiName: 'readDiningMiniProgramAvailability', source: diningMiniProgramSource, parameters: json(diningMiniProgramQuery),
      returns: json(diningMiniProgramAvailability), dependencies: {},
      description: 'Ask the original PA to read available table times in the configured official WeChat mini program for the exact restaurant branch, local date and number of guests.',
    },
    ...edits
      .filter(action => action.apiName !== 'SubmitDiningTestReservation')
      .map(action => ({
        apiName: action.function, description: action.description, parameters: action.parameters, returns: json(objectRefSchema),
        ...(action.apiName === 'PrepareDiningMiniProgramTestReservation' ? { source: diningMiniProgramSource } :
          action.apiName === 'PrepareDiningTestReservation' ? { source: diningWebSource } : {}),
        edits: true, typeClasses: [sandboxAgentCapability],
        dependencies: action.apiName === 'PrepareDiningTestReservation' || action.apiName === 'PrepareDiningMiniProgramTestReservation'
          ? linkedDependencies : { objectTypes: [diningReservationType] },
      })),
    submitDiningTestReservationV2Definition,
    readDiningReservationV2Definition,
  ],
  actionTypes: edits,
};
