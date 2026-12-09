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
import {
  commitmentApproval,
  commitmentContact,
  commitmentState,
  hotelStayTerms,
  observedReceipt,
  termsDigest,
} from './network-contract.js';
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
export const fliggyHotelStayConfirmInput = fliggyHotelBookingRef.extend({
  approval: commitmentApproval,
  contact: commitmentContact,
});
export const fliggyHotelStayCancelInput = fliggyHotelBookingRef.extend({
  reason: z.string().trim().min(1).max(200),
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
  ['ConfirmFliggyHotelStay', toFunctionName('ConfirmFliggyHotelStay'), fliggyHotelStayConfirmInput,
    'Confirm a reviewed Fliggy hotel booking through the EigosNetwork HotelStay contract, validating approved termsDigest and recording an observed receipt.'],
  ['CancelFliggyHotelStay', toFunctionName('CancelFliggyHotelStay'), fliggyHotelStayCancelInput,
    'Cancel a Fliggy hotel booking through the EigosNetwork HotelStay contract if its reviewed policy allows free cancellation.'],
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
        commitmentState: {
          description: 'Normalized EigosNetwork Commitment lifecycle state projected from Fliggy hotel order state.',
          required: false,
          schema: jsonSchema(commitmentState),
        },
        termsDigest: {
          description: 'SHA-256 digest of exact reviewed hotel stay terms bound to approvals and receipts.',
          required: false,
          schema: jsonSchema(termsDigest),
        },
        receipts: {
          description: 'Chronological observed EigosNetwork commitment receipts for this hotel stay.',
          required: false,
          schema: jsonSchema(z.array(observedReceipt).max(20)),
        },
        hotelName: {
          description: 'Hotel property name aligned with EigosNetwork HotelStay.',
          required: false,
          schema: jsonSchema(hotelStayTerms.shape.hotelName),
        },
        city: {
          description: 'Hotel city name aligned with EigosNetwork HotelStay.',
          required: false,
          schema: jsonSchema(hotelStayTerms.shape.city),
        },
        checkIn: {
          description: 'Local check-in date (YYYY-MM-DD) aligned with EigosNetwork HotelStay.',
          required: false,
          schema: jsonSchema(hotelStayTerms.shape.checkIn),
        },
        checkOut: {
          description: 'Local check-out date (YYYY-MM-DD) aligned with EigosNetwork HotelStay.',
          required: false,
          schema: jsonSchema(hotelStayTerms.shape.checkOut),
        },
        rooms: {
          description: 'Number of booked rooms aligned with EigosNetwork HotelStay.',
          required: false,
          schema: jsonSchema(hotelStayTerms.shape.rooms),
        },
        guests: {
          description: 'Total guest count aligned with EigosNetwork HotelStay.',
          required: false,
          schema: jsonSchema(hotelStayTerms.shape.guests),
        },
        roomType: {
          description: 'Room category or rate plan label aligned with EigosNetwork HotelStay.',
          required: false,
          schema: jsonSchema(hotelStayTerms.shape.roomType.unwrap()),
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
        NetHotelStay: {
          properties: {
            state: 'commitmentState',
            termsDigest: 'termsDigest',
            expiresAt: 'expiresAt',
            receipts: 'receipts',
            hotelName: 'hotelName',
            city: 'city',
            checkIn: 'checkIn',
            checkOut: 'checkOut',
            rooms: 'rooms',
            guests: 'guests',
            roomType: 'roomType',
            amountMinor: 'amountMinor',
            currency: 'currency',
          },
          links: {},
          actions: {
            confirm: {
              action: 'ConfirmFliggyHotelStay',
              parameters: { commitment: 'booking', approval: 'approval', contact: 'contact' },
            },
            cancel: {
              action: 'CancelFliggyHotelStay',
              parameters: { commitment: 'booking', reason: 'reason' },
            },
            reconcile: {
              action: 'RefreshFliggyHotelBooking',
              parameters: { commitment: 'booking' },
            },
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
