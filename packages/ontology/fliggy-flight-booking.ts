import { z } from 'zod';
import {
  cents,
  defineObject,
  evidenceOf,
  identityMap,
  isoDate,
  isoTimestamp,
  jsonSchema,
  sha256Digest,
  toFunctionName,
} from './primitives.js';
import { travelBookingInterfaceName, travelBookingPropertyNames } from './order-contracts.js';
import { objectRefSchema, type OntologyDocument } from './schema.js';
import { observationStatus } from './watch-contract.js';

export const fliggyFlightBookingType = 'FliggyFlightBooking';
export const fliggyFlightTradeSource = 'FliggyFlightJinghang';
const airportCode = z.string().regex(/^[A-Z]{3}$/);
const item = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);
export const partnerFlightSearch = z.strictObject({
  origin: airportCode, destination: airportCode, departureDate: isoDate,
});
const segment = z.strictObject({
  dep_airport: airportCode, arr_airport: airportCode, marketing_flight_no: z.string().min(2).max(12),
  dep_time: z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/),
  arr_time: z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/),
});
export const partnerFlightQuote = z.strictObject({
  itemId: item, segment, cabin: z.string().min(1).max(8),
  fareYuan: cents, fuelYuan: cents, constructionYuan: cents, taxYuan: cents, amountMinor: cents,
  refundTerms: z.string().min(1).max(12000), currency: z.literal('CNY'),
});
export const prepareFlightBookingInput = z.strictObject({
  search: partnerFlightSearch, itemId: item, bookingKey: z.uuid(),
  profileId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
});
export const flightBookingRef = z.strictObject({ booking: objectRefSchema });
export const approveFlightBookingInput = flightBookingRef.extend({
  approvedDigest: sha256Digest,
  amountMinor: cents,
});
const facts = {
  id: z.string(), name: z.string(), search: partnerFlightSearch, quote: partnerFlightQuote,
  profileId: prepareFlightBookingInput.shape.profileId, approvalDigest: z.string(), outOrderNo: z.string(),
  merchantOrderId: z.string().nullable(), supplierStatus: z.string().nullable(), paid: z.boolean(),
  issued: z.boolean(), closed: z.boolean(), expiresAt: isoTimestamp, observedAt: isoTimestamp,
  evidence: evidenceOf(['synthetic', 'provider']), independentRead: z.boolean(),
};
export const fliggyFlightPublic = z.object(facts);
export const flightIssuanceState = z.enum(['unpaid', 'payment_unverified', 'awaiting_issuance', 'issued', 'closed']);
const storedFacts = { ...facts, authority: z.string(), profileDigest: z.string() };
export const fliggyFlightBooking = z.object(storedFacts).extend({
  issuanceState: flightIssuanceState.optional(), issuanceObservation: observationStatus.optional(),
});
const actions = [
  ['PrepareFliggyFlightBooking', prepareFlightBookingInput,
    'Verify a dated adult domestic nonstop Jinghang offer and prepare exact review terms.'],
  ['CreateFliggyFlightBooking', approveFlightBookingInput,
    'Create one original Jinghang order with explicit PA approval of the itinerary and amount.'],
  ['PayFliggyFlightBooking', approveFlightBookingInput,
    'Pay the original reviewed Jinghang order from the configured partner payment account.'],
  ['CloseFliggyFlightBooking', approveFlightBookingInput,
    'Close a reviewed unpaid Jinghang order after explicit PA approval.'],
  ['RefreshFliggyFlightBooking', flightBookingRef,
    'Read or reconcile the original Jinghang order and confirm payment and ticket issuance independently.'],
] as const;
export const fliggyFlightBookingDefinition: Pick<OntologyDocument, 'objectTypes' | 'functionTypes' | 'actionTypes'> = {
  objectTypes: [defineObject({
    apiName: fliggyFlightBookingType, displayName: 'Fliggy domestic flight booking',
    description: 'An approved Jinghang fare with independently read order, payment and issuance evidence.',
    schema: fliggyFlightBooking,
    descriptions: {
      issuanceState: 'Issuance progress of the original Jinghang order based on verified payment and ticket evidence',
      issuanceObservation: 'Status of bounded, read-only checks following the original payment dispatch',
    },
    interfaces: {
      [travelBookingInterfaceName]: {
        properties: identityMap(travelBookingPropertyNames),
        links: {},
        actions: {
          refresh: { action: 'RefreshFliggyFlightBooking', parameters: { booking: 'booking' } },
        },
      },
    },
  })],
  functionTypes: [
    ...actions.map(([actionName, input, description]) => ({
      apiName: toFunctionName(actionName), description, parameters: jsonSchema(input), returns: jsonSchema(objectRefSchema), edits: true,
      source: fliggyFlightTradeSource, dependencies: { objectTypes: [fliggyFlightBookingType] },
    })),
    { apiName: 'readFliggyFlightQuotes', description: 'Read domestic nonstop adult fares from Jinghang with supplier item identity and displayed conditions.',
      parameters: jsonSchema(partnerFlightSearch), returns: jsonSchema(z.object({ quotes: z.array(partnerFlightQuote).max(20), complete: z.literal(false) })),
      source: fliggyFlightTradeSource, dependencies: {} },
    { apiName: 'readFliggyFlightBooking', description: 'Read the original flight booking evidence without exposing passenger information.',
      parameters: jsonSchema(flightBookingRef), returns: jsonSchema(fliggyFlightPublic),
      source: fliggyFlightTradeSource, dependencies: { objectTypes: [fliggyFlightBookingType] } },
  ],
  actionTypes: actions.map(([apiName, input, description]) => ({
    apiName, description, parameters: jsonSchema(input), function: toFunctionName(apiName),
    ...(apiName === 'RefreshFliggyFlightBooking' ? { typeClasses: [{ kind: 'observation', name: 'readback' }] } : {}),
    objectParameters: ('booking' in input.shape ? { booking: fliggyFlightBookingType } : {}) as Record<string, string>,
    submissionCriteria: [],
  })),
};
