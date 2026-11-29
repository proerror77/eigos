import { z } from 'zod';
import { commitmentState } from './network-contract.js';
import { objectRefSchema, type OntologyDocument } from './schema.js';
import { json, time } from './service-contracts.js';

export const flightWebhookEventType = 'FlightWebhookEvent';
export const hotelWebhookEventType = 'HotelWebhookEvent';
export const merchantCallbackEventType = 'MerchantCallbackEvent';

export const flightWebhookSource = 'FlightWebhookFeed';
export const hotelWebhookSource = 'HotelWebhookFeed';
export const merchantCallbackSource = 'MerchantCallbackFeed';

export const flightWebhookEventSchema = z.strictObject({
  id: z.string().min(1).max(200),
  name: z.string().min(1).max(200),
  flightNumber: z.string().trim().min(2).max(16),
  departureDate: z.iso.date(),
  origin: z.string().trim().length(3),
  destination: z.string().trim().length(3),
  status: z.enum(['scheduled', 'delayed', 'cancelled', 'airborne', 'arrived', 'diverted', 'returned', 'unknown']),
  gate: z.string().max(40).nullable().optional(),
  terminal: z.string().max(40).nullable().optional(),
  observedAt: time,
  evidence: z.literal('provider_webhook'),
});

export const hotelWebhookEventSchema = z.strictObject({
  id: z.string().min(1).max(200),
  name: z.string().min(1).max(200),
  bookingId: z.string().min(1).max(200),
  outOrderId: z.string().min(1).max(200),
  status: z.enum([
    'awaiting_payment', 'pending_confirmation', 'confirmed', 'completed',
    'refund_pending', 'refund_rejected', 'closed', 'cancelled', 'unknown',
  ]),
  observedAt: time,
  evidence: z.literal('provider_webhook'),
});

export const merchantCallbackEventSchema = z.strictObject({
  id: z.string().min(1).max(200),
  name: z.string().min(1).max(200),
  bookingId: z.string().min(1).max(200),
  merchantId: z.string().min(1).max(200),
  commitmentState,
  merchantRef: z.string().min(1).max(200),
  termsDigest: z.string().regex(/^[a-f0-9]{64}$/),
  observedAt: time,
  evidence: z.literal('provider_webhook'),
});

const eventRefInput = z.strictObject({ event: objectRefSchema });

const fields = (shape: Record<string, z.ZodType>) =>
  Object.fromEntries(
    Object.entries(shape).map(([name, schema]) => [
      name,
      { description: name, schema: json(schema), required: !schema.isOptional() },
    ]),
  );

/**
 * Standard business Inbound Listener feeds & normalizer Functions (P1).
 * Listener configuration requires explicit `ingest_listener` permission on
 * `Eigos/listener/<datasource>` separate from `ingest_source` on `Eigos/datasource/<datasource>`.
 */
export const listenerDefinition: Pick<
  OntologyDocument,
  'objectTypes' | 'functionTypes' | 'dataSources'
> = {
  objectTypes: [
    {
      apiName: flightWebhookEventType,
      displayName: '航班推送事件',
      description: 'Normalized operational flight status event ingested via an authenticated Inbound Listener.',
      primaryKey: 'id',
      titleProperty: 'name',
      interfaces: {},
      properties: fields(flightWebhookEventSchema.shape),
    },
    {
      apiName: hotelWebhookEventType,
      displayName: '酒店回执推送事件',
      description: 'Bi-temporal hotel status/cancellation webhook event; late-arriving receipts never overwrite newer cancellations.',
      primaryKey: 'id',
      titleProperty: 'name',
      bitemporal: true,
      interfaces: {},
      properties: fields(hotelWebhookEventSchema.shape),
    },
    {
      apiName: merchantCallbackEventType,
      displayName: '商户承诺回调事件',
      description: 'Normalized merchant A2A commitment status callback ingested via an authenticated Inbound Listener.',
      primaryKey: 'id',
      titleProperty: 'name',
      interfaces: {},
      properties: fields(merchantCallbackEventSchema.shape),
    },
  ],
  functionTypes: [
    {
      apiName: 'readFlightWebhookEvent',
      description: 'Read a normalized flight status webhook event.',
      parameters: json(eventRefInput),
      returns: json(flightWebhookEventSchema),
      source: flightWebhookSource,
      dependencies: { objectTypes: [flightWebhookEventType] },
    },
    {
      apiName: 'normalizeFlightWebhook',
      description: 'Normalize a raw supplier flight status webhook payload into FlightWebhookFeed rows.',
      parameters: { type: 'object', additionalProperties: true },
      returns: { type: 'object', additionalProperties: true },
      dependencies: {},
    },
    {
      apiName: 'readHotelWebhookEvent',
      description: 'Read a normalized bi-temporal hotel status webhook event.',
      parameters: json(eventRefInput),
      returns: json(hotelWebhookEventSchema),
      source: hotelWebhookSource,
      dependencies: { objectTypes: [hotelWebhookEventType] },
    },
    {
      apiName: 'normalizeHotelWebhook',
      description: 'Normalize a raw supplier hotel booking/cancellation webhook payload into HotelWebhookFeed rows.',
      parameters: { type: 'object', additionalProperties: true },
      returns: { type: 'object', additionalProperties: true },
      dependencies: {},
    },
    {
      apiName: 'readMerchantCallbackEvent',
      description: 'Read a normalized merchant commitment callback event.',
      parameters: json(eventRefInput),
      returns: json(merchantCallbackEventSchema),
      source: merchantCallbackSource,
      dependencies: { objectTypes: [merchantCallbackEventType] },
    },
    {
      apiName: 'normalizeMerchantCallback',
      description: 'Normalize a raw merchant A2A status callback payload into MerchantCallbackFeed rows.',
      parameters: { type: 'object', additionalProperties: true },
      returns: { type: 'object', additionalProperties: true },
      dependencies: {},
    },
  ],
  dataSources: [
    {
      apiName: flightWebhookSource,
      objectType: flightWebhookEventType,
      function: 'readFlightWebhookEvent',
      properties: Object.fromEntries(Object.keys(flightWebhookEventSchema.shape).map(k => [k, k])),
    },
    {
      apiName: hotelWebhookSource,
      objectType: hotelWebhookEventType,
      function: 'readHotelWebhookEvent',
      properties: Object.fromEntries(Object.keys(hotelWebhookEventSchema.shape).map(k => [k, k])),
    },
    {
      apiName: merchantCallbackSource,
      objectType: merchantCallbackEventType,
      function: 'readMerchantCallbackEvent',
      properties: Object.fromEntries(Object.keys(merchantCallbackEventSchema.shape).map(k => [k, k])),
    },
  ],
};

export const businessListenerResources = [
  `Eigos/listener/${flightWebhookSource}`,
  `Eigos/listener/${hotelWebhookSource}`,
  `Eigos/listener/${merchantCallbackSource}`,
] as const;
