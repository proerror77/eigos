import { z } from 'zod';
import {
  cents,
  defineObject,
  evidenceOf,
  identityMap,
  isoDate,
  isoTimestamp,
  jsonSchema,
  localTime,
  sha256Digest,
  toFunctionName,
} from './primitives.js';
import { travelBookingInterfaceName, travelBookingPropertyNames } from './order-contracts.js';
import { objectRefSchema, type OntologyDocument } from './schema.js';
import { observationStatus } from './watch-contract.js';

export const fliggyHotelTradeSource = 'FliggyHotelDistribution';
export const fliggyHotelBookingType = 'FliggyHotelBooking';
const id = z.string().regex(/^[1-9]\d{0,29}$/);
export const hotelRateInput = z.strictObject({
  standardHotelId: id,
  checkIn: isoDate,
  checkOut: isoDate,
});
export const hotelRate = z.strictObject({
  itemId: id,
  ratePlanId: id,
  hotelName: z.string(),
  roomName: z.string(),
  displayAmountMinor: cents,
  currency: z.literal('CNY'),
  cancellationDescription: z.string().optional(),
});
export const hotelSelection = hotelRateInput.extend({
  itemId: id,
  ratePlanId: id,
  arrivalTime: localTime,
  checkOutTime: localTime,
  rooms: z.number().int().min(1).max(8),
  adultsPerRoom: z.number().int().min(1).max(4),
  profileId: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
});
export const fliggyHotelBookingInput = z.strictObject({ selection: hotelSelection, bookingKey: z.uuid() });
export const fliggyHotelBookingRef = z.strictObject({ booking: objectRefSchema });
export const fliggyHotelBookingApproval = fliggyHotelBookingRef.extend({
  approvedDigest: sha256Digest,
  amountMinor: cents,
});
export const fliggyHotelBookingState = z.enum([
  'previewed', 'awaiting_payment', 'pending_confirmation', 'confirmed', 'completed',
  'refund_pending', 'refund_rejected', 'closed', 'canceled', 'unknown',
]);

const publicFacts = {
  id: z.string(),
  name: z.string(),
  selection: hotelSelection,
  outOrderId: z.string(),
  merchantOrderId: id.nullable(),
  merchantHotelId: id,
  totalRoomPrice: cents,
  amountMinor: cents,
  currency: z.literal('CNY'),
  cancellation: z.object({
    cancel_policy_type: z.number().int(),
    policy_info: z.array(z.object({ hour: z.number().optional(), value: z.number().optional() })).optional(),
  }),
  approvalDigest: z.string(),
  expiresAt: isoTimestamp,
  observedAt: isoTimestamp,
  state: fliggyHotelBookingState,
  evidence: evidenceOf(['synthetic', 'provider']),
  independentRead: z.boolean(),
};
export const fliggyHotelPublic = z.object(publicFacts);
const storedFacts = { ...publicFacts, authority: z.string(), profileDigest: z.string() };
export const fliggyHotelBooking = z.object(storedFacts);

export const hotelBookingActions = [
  ['PrepareFliggyHotelBooking', toFunctionName('PrepareFliggyHotelBooking'), fliggyHotelBookingInput,
    'Validate an exact Fliggy distribution hotel rate and record the payable total and cancellation terms.'],
  ['CreateFliggyHotelBooking', toFunctionName('CreateFliggyHotelBooking'), fliggyHotelBookingApproval,
    'Create the reviewed booking with one stable distributor order number, after explicit PA approval.'],
  ['RefreshFliggyHotelBooking', toFunctionName('RefreshFliggyHotelBooking'), fliggyHotelBookingRef,
    'Independently read or reconcile the original order by distributor order number.'],
  ['ConfirmFliggyHotelPayment', toFunctionName('ConfirmFliggyHotelPayment'), fliggyHotelBookingApproval,
    'Notify Fliggy of independently recorded buyer payment for the original hotel order.'],
  ['CancelFliggyHotelBooking', toFunctionName('CancelFliggyHotelBooking'), fliggyHotelBookingApproval,
    'Cancel the original hotel order if its reviewed policy allows free cancellation.'],
] as const;

export const fliggyHotelDefinition: Pick<OntologyDocument, 'objectTypes' | 'functionTypes' | 'actionTypes'> = {
  objectTypes: [
    defineObject({
      apiName: fliggyHotelBookingType,
      displayName: 'Fliggy hotel booking',
      description: 'An exact distribution rate, purchaser approval and independently read original order state.',
      bitemporal: true,
      shape: storedFacts,
      extraProperties: {
        cancellationObservation: {
          description: 'Outcome of bounded original-order cancellation checks, independent of refund settlement.',
          required: false,
          schema: jsonSchema(observationStatus),
        },
      },
      interfaces: {
        [travelBookingInterfaceName]: {
          properties: identityMap(travelBookingPropertyNames),
          links: {},
          actions: {
            refresh: { action: 'RefreshFliggyHotelBooking', parameters: { booking: 'booking' } },
          },
        },
      },
    }),
  ],
  functionTypes: [
    ...hotelBookingActions.map(([, apiName, input, description]) => ({
      apiName,
      description,
      parameters: jsonSchema(input),
      returns: jsonSchema(objectRefSchema),
      edits: true,
      source: fliggyHotelTradeSource,
      dependencies: { objectTypes: [fliggyHotelBookingType] },
    })),
    {
      apiName: 'readFliggyHotelRates',
      description: 'Read distribution hotel rooms, item IDs and rate-plan IDs for one exact standard hotel ID and stay.',
      parameters: jsonSchema(hotelRateInput),
      returns: jsonSchema(z.object({ rates: z.array(hotelRate).max(20), complete: z.literal(false) })),
      source: fliggyHotelTradeSource,
      dependencies: {},
    },
    {
      apiName: 'readFliggyHotelBooking',
      description: 'Read the hotel preview or original order without exposing guest details.',
      parameters: jsonSchema(fliggyHotelBookingRef),
      returns: jsonSchema(fliggyHotelPublic),
      source: fliggyHotelTradeSource,
      dependencies: { objectTypes: [fliggyHotelBookingType] },
    },
  ],
  actionTypes: hotelBookingActions.map(([apiName, fn, input, description]) => ({
    apiName,
    description,
    parameters: jsonSchema(input),
    function: fn,
    objectParameters: ('booking' in input.shape ? { booking: fliggyHotelBookingType } : {}) as Record<string, string>,
    ...(apiName === 'RefreshFliggyHotelBooking' ? { typeClasses: [{ kind: 'observation', name: 'readback' }] } : {}),
    submissionCriteria: [],
  })),
};
