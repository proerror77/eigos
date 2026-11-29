import { z } from 'zod';
import { Conflict, NotFound, PermissionDenied, digest } from '../../core/identity.js';
import {
  eventTripDecisionEvaluateFunction,
  eventTripDecisionMatchFunction,
  eventTripDecisionObservationFunction,
  eventTripDecisionObservationInput,
  eventTripDecisionObservationSchema,
  eventTripDecisionObservationType,
  eventTripDecisionTripLink,
} from '../../ontology/event-trip-decisions.js';
import { objectRefSchema, type ObjectData } from '../../ontology/schema.js';
import { Access } from '../../runtime/access.js';
import type { Database } from '../../runtime/database.js';
import type { FunctionHandler } from '../../runtime/functions.js';
import { Objects } from '../../runtime/objects.js';
import type { SourceProjection } from '../../runtime/sources.js';

const reviewObjectSchema = z.object({
  ref: objectRefSchema,
  after: z.record(z.string(), z.unknown()).nullable().optional(),
});

const matchInputSchema = z.object({
  policy: z.string().optional(),
  owner: z.string().min(1).optional(),
  reviewer: z.string().min(1).optional(),
  review: z.object({
    id: z.string().optional(),
    revision: z.number().optional(),
    snapshot: z.string().optional(),
    objects: z.array(reviewObjectSchema).default([]),
    links: z.array(z.record(z.string(), z.unknown())).default([]),
  }),
});

const evaluateInputSchema = z.object({
  decision: z.object({
    judgment: z.object({
      expectedMetrics: z.object({
        expectedLeadMinutes: z.number().finite().optional(),
        expectedArrivalBufferMinutes: z.number().finite().optional(),
      }).passthrough().optional(),
    }).passthrough().optional(),
  }).passthrough(),
  observation: z.object({
    actualLeadMinutes: z.number().finite(),
    actualArrivalBufferMinutes: z.number().finite(),
    arrivedOnTime: z.boolean(),
  }).passthrough(),
});

export function eventTripDecisionFunctions(db?: Database): ReadonlyMap<string, FunctionHandler> {
  return new Map<string, FunctionHandler>([
    [
      eventTripDecisionObservationFunction,
      async (raw, { objects }) => {
        const { observation } = eventTripDecisionObservationInput.parse(raw);
        if (observation.type !== eventTripDecisionObservationType) {
          throw new Conflict('An EventTrip outcome observation is required');
        }
        return eventTripDecisionObservationSchema.parse((await objects.read(observation)).properties);
      },
    ],
    [
      eventTripDecisionMatchFunction,
      async (raw, { objects }) => {
        const parsed = matchInputSchema.parse(raw);
        const tripChange = parsed.review.objects.find(
          item => item.ref.type === 'EventTrip' && item.after && Object.keys(item.after).length > 0,
        );
        if (!tripChange?.after) return { matched: false };
        const liveTrip = await objects.read(tripChange.ref).catch(error => {
          if (error instanceof NotFound) return undefined;
          throw error;
        });
        const merged: Record<string, unknown> = { ...(liveTrip?.properties ?? {}), ...tripChange.after };
        if (typeof merged.eventStart !== 'string' || typeof merged.departAt !== 'string') {
          return { matched: false };
        }

        const assertVisible = (reviewerAccess: Access, item: ObjectData, fields: readonly string[]) => {
          reviewerAccess.readRow(objects.model, item.ref.type, item.properties);
          if (fields.some(field => item.properties[field] == null || !reviewerAccess.cell(objects.model, item.ref.type, field, item.properties))) {
            throw new PermissionDenied('Decision evidence requires visible properties');
          }
        };

        if (db && parsed.reviewer && parsed.reviewer !== objects.access.principal.owner) {
          const client = objects instanceof Objects ? objects.client : undefined;
          const reviewerAccess = await Access.load(db, { owner: parsed.reviewer, scopes: [] }, client);
          assertVisible(
            reviewerAccess,
            { ref: tripChange.ref, revision: liveTrip?.revision ?? 1, properties: merged },
            ['eventStart', 'departAt', 'venueAddress'],
          );
        }

        const eventStart = String(merged.eventStart);
        const venueKey = String(merged.venueAddress ?? tripChange.ref.id).trim().toLowerCase();
        const date = /^\d{4}-\d{2}-\d{2}/.test(eventStart) ? eventStart.slice(0, 10) : undefined;
        const departMs = Date.parse(String(merged.departAt));
        const startMs = Date.parse(eventStart);
        const plannedLeadMinutes = Number.isFinite(departMs) && Number.isFinite(startMs)
          ? Math.round((startMs - departMs) / 60_000)
          : undefined;
        return {
          matched: true,
          matchKey: digest(['event-trip-departure', venueKey]),
          name: `EventTrip departure ${String(merged.name ?? tripChange.ref.id)}${date ? ' ' + date : ''}`,
          ...(date ? { date } : {}),
          evidence: 'provider_webhook',
          extraLinks: [{ type: eventTripDecisionTripLink, to: tripChange.ref }],
          context: {
            trip: tripChange.ref,
            eventStart,
            departAt: merged.departAt,
            venueAddress: merged.venueAddress,
            ...(plannedLeadMinutes !== undefined ? { plannedLeadMinutes } : {}),
          },
        };
      },
    ],
    [
      eventTripDecisionEvaluateFunction,
      async raw => {
        const { decision, observation } = evaluateInputSchema.parse(raw);
        const expectedBuffer = decision.judgment?.expectedMetrics?.expectedArrivalBufferMinutes ?? 0;
        return {
          actualLeadMinutes: observation.actualLeadMinutes,
          actualArrivalBufferMinutes: observation.actualArrivalBufferMinutes,
          bufferDeltaMinutes: observation.actualArrivalBufferMinutes - expectedBuffer,
          arrivedOnTime: observation.arrivedOnTime,
        };
      },
    ],
  ]);
}

export const eventTripDecisionObservationProjection: SourceProjection = {
  async assertCurrent() {
    throw new Conflict('Submit EventTrip outcome observations through Indexing or an Inbound Listener');
  },
  async apply() {
    throw new Conflict('Submit EventTrip outcome observations through Indexing or an Inbound Listener');
  },
};
