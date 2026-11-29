import { z } from 'zod';
import {
  canonicalEvidence,
  cents,
  defineProperties,
  isoTimestamp,
  jsonSchema,
  type InterfaceTypeDefinition,
  type OntologySlice,
} from './primitives.js';
import { objectRefSchema } from './schema.js';

export const foodServiceOrderInterfaceName = 'FoodServiceOrder';
export const travelBookingInterfaceName = 'TravelBooking';

export const foodServiceOrderRefInput = z.strictObject({ order: objectRefSchema });
export const travelBookingRefInput = z.strictObject({ booking: objectRefSchema });

export const foodServiceOrderShape = {
  name: z.string(),
  state: z.string(),
  observedAt: isoTimestamp,
  expiresAt: isoTimestamp,
  merchantAmountMinor: cents.nullable(),
  merchantOrderId: z.string().nullable(),
  evidence: canonicalEvidence,
};

export const foodServiceOrderPropertyNames = Object.keys(foodServiceOrderShape) as readonly (keyof typeof foodServiceOrderShape)[];

/**
 * Provider-neutral food and beverage order contract implemented by
 * `LuckinPickupOrder` and `McDonaldsDeliveryOrder`.
 */
export const foodServiceOrderInterface: InterfaceTypeDefinition = {
  apiName: foodServiceOrderInterfaceName,
  description:
    'Provider-neutral food and beverage order preview, PA-approved submission, and observed fulfillment state.',
  properties: defineProperties(foodServiceOrderShape, {
    descriptions: {
      name: 'Human-readable order summary',
      state: 'Current lifecycle state of the food service order',
      observedAt: 'ISO-8601 instant when the preview or order status was last observed',
      expiresAt: 'ISO-8601 instant after which the preview expires',
      merchantAmountMinor: 'Confirmed merchant order amount in minor currency units, or null before submission',
      merchantOrderId: 'Original supplier order identifier, or null before submission',
      evidence: 'Provenance classification of the recorded order evidence',
    },
  }),
  optionalProperties: [],
  links: {},
  actions: {
    submit: {
      parameters: jsonSchema(foodServiceOrderRefInput),
      objectParameters: { order: foodServiceOrderInterfaceName },
      required: true,
    },
    refresh: {
      parameters: jsonSchema(foodServiceOrderRefInput),
      objectParameters: { order: foodServiceOrderInterfaceName },
      required: true,
    },
  },
};

export const travelBookingShape = {
  name: z.string(),
  merchantOrderId: z.string().nullable(),
  observedAt: isoTimestamp,
  expiresAt: isoTimestamp,
  evidence: canonicalEvidence,
  independentRead: z.boolean(),
};

export const travelBookingPropertyNames = Object.keys(travelBookingShape) as readonly (keyof typeof travelBookingShape)[];

/**
 * Provider-neutral travel booking contract implemented by
 * `FliggyHotelBooking` and `FliggyFlightBooking`.
 */
export const travelBookingInterface: InterfaceTypeDefinition = {
  apiName: travelBookingInterfaceName,
  description:
    'Provider-neutral travel booking preview and independently read original supplier order identity.',
  properties: defineProperties(travelBookingShape, {
    descriptions: {
      name: 'Human-readable booking summary',
      merchantOrderId: 'Original supplier booking identifier, or null before order creation',
      observedAt: 'ISO-8601 instant when the booking preview or supplier order was last observed',
      expiresAt: 'ISO-8601 instant after which the reviewed rate or fare expires',
      evidence: 'Provenance classification of the booking observation',
      independentRead: 'Whether the current booking facts come from an independent supplier order readback',
    },
  }),
  optionalProperties: [],
  links: {},
  actions: {
    refresh: {
      parameters: jsonSchema(travelBookingRefInput),
      objectParameters: { booking: travelBookingInterfaceName },
      required: true,
    },
  },
};

export const orderContractsSlice: OntologySlice = {
  interfaceTypes: [foodServiceOrderInterface, travelBookingInterface],
};
