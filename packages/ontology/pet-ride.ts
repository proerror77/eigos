import { z } from 'zod';
import {
  defineLink,
  defineObject,
  isoTimestamp,
  jsonSchema,
  minorAmountString,
  sha256Digest,
  toFunctionName,
  trimmedText,
} from './primitives.js';
import { objectRefSchema, type OntologyDocument } from './schema.js';

export const petRideType = 'PetRideHandoff';
export const petRideRouteLink = 'PetRideHandoffRoute';
export const petRideSource = 'DidiPetRideSandbox';
export const petRideState = z.enum(['prepared', 'unavailable', 'declined', 'expired', 'unknown', 'recorded']);
const text = trimmedText(240);
const environment = z.literal('synthetic');
const vehicle = z.enum(['pet_premier', 'pet_express']);
export const petRideTerms = z.strictObject({
  environment,
  city: text,
  pickup: text,
  destination: text,
  pets: z.array(z.strictObject({
    species: text,
    weightKg: z.number().positive().max(150),
    carrier: z.boolean(),
  })).min(1).max(4),
  vehicle,
});
export const preparePetRideInput = petRideTerms.extend({
  route: objectRefSchema.optional(),
});

export const petRideRef = z.strictObject({ handoff: objectRefSchema });
export const petRidePA = {
  quote: 'pet_ride.synthetic.quote',
  approve: 'pet_ride.synthetic.approve',
  submit: 'pet_ride.synthetic.submit',
  lookup: 'pet_ride.synthetic.lookup',
} as const;

const identity = { evidence: environment, reference: sha256Digest };
export const petRideQuote = z.strictObject({
  ...identity,
  status: z.literal('available'),
  termsDigest: sha256Digest,
  vehicle,
  estimateMinor: minorAmountString,
  currency: z.literal('CNY'),
  observedAt: isoTimestamp,
  expiresAt: isoTimestamp,
});
export const petRideQuoteReply = z.discriminatedUnion('status', [
  petRideQuote,
  z.strictObject({ ...identity, status: z.literal('unavailable'), termsDigest: sha256Digest }),
]);
export const petRideApproval = z.strictObject({
  ...identity, quoteDigest: sha256Digest, decision: z.enum(['approve', 'decline']),
});
export const petRideSubmitReply = z.strictObject({
  ...identity, quoteDigest: sha256Digest, status: z.enum(['submitted', 'unknown']), orderId: text.optional(),
});
export const petRideReceipt = z.strictObject({
  ...identity,
  quoteDigest: sha256Digest,
  orderId: text,
  orderState: z.enum(['matching', 'driver_assigned', 'driver_arrived', 'in_trip', 'completed', 'canceled']),
  observedAt: isoTimestamp,
  verifiedBy: z.literal('original-order-lookup'),
});
export const petRideLookupReply = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('found'), receipt: petRideReceipt }),
  z.strictObject({ ...identity, status: z.literal('unresolved'), quoteDigest: sha256Digest }),
]);
export const petRideData = z.strictObject({
  id: sha256Digest,
  name: text,
  sourceTaskId: z.uuid(),
  terms: petRideTerms,
  state: petRideState,
  quote: petRideQuote.nullable(),
  submittedOrderId: text.nullable(),
  receipt: petRideReceipt.nullable(),
});

const petRideObject = defineObject({
  apiName: petRideType,
  displayName: '携宠出行测试',
  description: 'A synthetic PA ride handoff with exact terms and independently read original order evidence.',
  schema: petRideData,
  interfaces: {
    PetRide: {
      properties: { state: 'state' },
      links: {},
      actions: { recordReceipt: { action: 'RecordPetRideReceipt', parameters: { handoff: 'handoff' } } },
    },
  },
});

export const petRideDefinition: Pick<
  OntologyDocument,
  'objectTypes' | 'interfaceTypes' | 'linkTypes' | 'functionTypes' | 'actionTypes'
> = {
  objectTypes: [petRideObject],
  interfaceTypes: [{
    apiName: 'PetRide',
    description: 'A pet ride tested through the original PA, with an independently observed order outcome.',
    properties: { state: petRideObject.properties.state! },
    optionalProperties: [],
    links: {},
    actions: { recordReceipt: { parameters: jsonSchema(petRideRef), objectParameters: { handoff: 'PetRide' }, required: true } },
  }],
  linkTypes: [
    defineLink({
      apiName: petRideRouteLink,
      description: 'Optional resolved route associated with this pet ride handoff.',
      from: { type: petRideType, name: 'route', cardinality: 'one' },
      to: { type: 'Route', name: 'petRideHandoffs', cardinality: 'many' },
    }),
  ],
  actionTypes: [
    { apiName: 'PreparePetRideHandoff', description: 'Record exact pet and route terms on the original PA task for an explicitly requested synthetic trial.',
      parameters: jsonSchema(preparePetRideInput), objectParameters: {}, function: toFunctionName('PreparePetRideHandoff'), submissionCriteria: [] },
    { apiName: 'RecordPetRideReceipt', description: 'In a synthetic trial obtain the PA quote, wait for approval, submit once and read back the original test order. When state is unknown, only reconcile the original order.',
      parameters: jsonSchema(petRideRef), objectParameters: { handoff: petRideType }, function: toFunctionName('RecordPetRideReceipt'), submissionCriteria: [] },
  ],
  functionTypes: [
    { apiName: 'preparePetRideHandoff', description: 'Prepare one synthetic handoff on the original PA task.',
      parameters: jsonSchema(preparePetRideInput), returns: jsonSchema(objectRefSchema), edits: true, source: petRideSource,
      dependencies: { objectTypes: [petRideType, 'Route'], linkTypes: [petRideRouteLink] } },
    { apiName: 'recordPetRideReceipt', description: 'Record the original PA test order after exact quote approval and independent readback.',
      parameters: jsonSchema(petRideRef), returns: jsonSchema(objectRefSchema), edits: true, source: petRideSource,
      dependencies: { objectTypes: [petRideType] } },
    { apiName: 'readPetRideHandoff', description: 'Read the synthetic handoff, quote, and original order evidence.',
      parameters: jsonSchema(petRideRef), returns: jsonSchema(petRideData), dependencies: { objectTypes: [petRideType] } },
  ],
};
