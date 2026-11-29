import { z } from 'zod';
import { Conflict } from '../../core/identity.js';
import {
  flightWebhookEventSchema,
  flightWebhookEventType,
  flightWebhookSource,
  hotelWebhookEventSchema,
  hotelWebhookEventType,
  hotelWebhookSource,
  merchantCallbackEventSchema,
  merchantCallbackEventType,
  merchantCallbackSource,
} from '../../ontology/listeners.js';
import { objectRefSchema } from '../../ontology/schema.js';
import type { FunctionHandler } from '../../runtime/functions.js';
import type { SourceProjection } from '../../runtime/sources.js';

const eventRefInput = z.strictObject({ event: objectRefSchema });

const rawFlightWebhookSchema = z.object({
  externalEventId: z.string().min(1).max(200),
  flightNumber: z.string().trim().min(2).max(16),
  departureDate: z.iso.date(),
  origin: z.string().trim().length(3),
  destination: z.string().trim().length(3),
  status: flightWebhookEventSchema.shape.status,
  gate: z.string().max(40).nullable().optional(),
  terminal: z.string().max(40).nullable().optional(),
  observedAt: z.iso.datetime({ offset: true }),
});

const rawHotelWebhookSchema = z.object({
  bookingId: z.string().min(1).max(200),
  outOrderId: z.string().min(1).max(200),
  status: hotelWebhookEventSchema.shape.status,
  observedAt: z.iso.datetime({ offset: true }),
  name: z.string().min(1).max(200).optional(),
});

const rawMerchantCallbackSchema = z.object({
  bookingId: z.string().min(1).max(200),
  merchantId: z.string().min(1).max(200),
  commitmentState: merchantCallbackEventSchema.shape.commitmentState,
  merchantRef: z.string().min(1).max(200),
  termsDigest: z.string().regex(/^[a-f0-9]{64}$/),
  observedAt: z.iso.datetime({ offset: true }),
});

const webhookPayloadEnvelope = z.object({ payload: z.unknown() });
const unwrapPayload = (raw: Record<string, unknown>) => {
  const env = webhookPayloadEnvelope.safeParse(raw);
  return env.success ? env.data.payload : raw;
};

export function listenerFunctions(): ReadonlyMap<string, FunctionHandler> {
  return new Map<string, FunctionHandler>([
    [
      'readFlightWebhookEvent',
      async (raw, { objects }) => {
        const { event } = eventRefInput.parse(raw);
        if (event.type !== flightWebhookEventType) throw new Conflict('Reference a FlightWebhookEvent');
        return flightWebhookEventSchema.parse((await objects.read(event)).properties);
      },
    ],
    [
      'normalizeFlightWebhook',
      async raw => {
        const input = rawFlightWebhookSchema.parse(unwrapPayload(raw));
        const row = flightWebhookEventSchema.parse({
          id: input.externalEventId,
          name: `${input.flightNumber.toUpperCase()} ${input.status}`,
          flightNumber: input.flightNumber.toUpperCase(),
          departureDate: input.departureDate,
          origin: input.origin.toUpperCase(),
          destination: input.destination.toUpperCase(),
          status: input.status,
          ...(input.gate !== undefined ? { gate: input.gate } : {}),
          ...(input.terminal !== undefined ? { terminal: input.terminal } : {}),
          observedAt: input.observedAt,
          evidence: 'provider_webhook',
        });
        return { rows: [row], observedAt: input.observedAt };
      },
    ],
    [
      'readHotelWebhookEvent',
      async (raw, { objects }) => {
        const { event } = eventRefInput.parse(raw);
        if (event.type !== hotelWebhookEventType) throw new Conflict('Reference a HotelWebhookEvent');
        return hotelWebhookEventSchema.parse((await objects.read(event)).properties);
      },
    ],
    [
      'normalizeHotelWebhook',
      async raw => {
        const input = rawHotelWebhookSchema.parse(unwrapPayload(raw));
        // Primary key is `bookingId` so successive webhooks update the same bi-temporal entity
        // and late-arriving receipts trigger `bitemporal_backfill` without overwriting newer cancellations.
        const row = hotelWebhookEventSchema.parse({
          id: input.bookingId,
          name: input.name ?? `Hotel ${input.outOrderId} ${input.status}`,
          bookingId: input.bookingId,
          outOrderId: input.outOrderId,
          status: input.status,
          observedAt: input.observedAt,
          evidence: 'provider_webhook',
        });
        return { rows: [row], observedAt: input.observedAt };
      },
    ],
    [
      'readMerchantCallbackEvent',
      async (raw, { objects }) => {
        const { event } = eventRefInput.parse(raw);
        if (event.type !== merchantCallbackEventType) throw new Conflict('Reference a MerchantCallbackEvent');
        return merchantCallbackEventSchema.parse((await objects.read(event)).properties);
      },
    ],
    [
      'normalizeMerchantCallback',
      async raw => {
        const input = rawMerchantCallbackSchema.parse(unwrapPayload(raw));
        const row = merchantCallbackEventSchema.parse({
          id: input.bookingId,
          name: `Merchant ${input.merchantId} ${input.commitmentState}`,
          bookingId: input.bookingId,
          merchantId: input.merchantId,
          commitmentState: input.commitmentState,
          merchantRef: input.merchantRef,
          termsDigest: input.termsDigest,
          observedAt: input.observedAt,
          evidence: 'provider_webhook',
        });
        return { rows: [row], observedAt: input.observedAt };
      },
    ],
  ]);
}

const producerOnlyProjection: SourceProjection = {
  async assertCurrent() {
    throw new Conflict('Submit webhook events through an authorized Inbound Listener or Indexing stream');
  },
  async apply() {
    throw new Conflict('Submit webhook events through an authorized Inbound Listener or Indexing stream');
  },
};

export const listenerProjections = new Map<string, SourceProjection>([
  [flightWebhookSource, producerOnlyProjection],
  [hotelWebhookSource, producerOnlyProjection],
  [merchantCallbackSource, producerOnlyProjection],
]);
