import { z } from 'zod';
import { Conflict, PermissionDenied, digest } from '../../core/identity.js';
import {
  itineraryDecisionEvaluateFunction,
  itineraryDecisionMatchFunction,
  itineraryDecisionObservationFunction,
  itineraryDecisionObservationInput,
  itineraryDecisionObservationSchema,
  itineraryDecisionObservationType,
  itineraryDecisionPlanLink,
} from '../../ontology/itinerary-decisions.js';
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

const reviewLinkSchema = z.object({
  type: z.string().min(1),
  from: objectRefSchema,
  to: objectRefSchema,
  removed: z.boolean().default(false),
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
    links: z.array(reviewLinkSchema).default([]),
  }),
});

const evaluateInputSchema = z.object({
  decision: z.object({
    judgment: z.object({
      expectedMetrics: z.object({
        expectedBufferMinutes: z.number().finite().optional(),
      }).passthrough().optional(),
    }).passthrough().optional(),
  }).passthrough(),
  observation: z.object({
    actualBufferMinutes: z.number().finite(),
    handoffSucceeded: z.boolean(),
  }).passthrough(),
});

function formatDateInTimeZone(isoTimestamp: string, timeZone: string): string | undefined {
  const ms = Date.parse(isoTimestamp);
  if (!Number.isFinite(ms)) return undefined;
  try {
    return new Intl.DateTimeFormat('sv-SE', { timeZone, dateStyle: 'short' }).format(new Date(ms));
  } catch {
    return /^\d{4}-\d{2}-\d{2}/.test(isoTimestamp) ? isoTimestamp.slice(0, 10) : undefined;
  }
}

/**
 * Pure declarative functions backing EIGOS v52's `ItineraryContinuityDecisionPolicy`.
 * Zero custom ScenarioDecisionSupport glue is required — Foundry's DecisionLoopEngine
 * orchestrates recall, atomic capture, auto-mounted P2 ObservationInterests, and merge validation.
 */
export function itineraryDecisionFunctions(db?: Database): ReadonlyMap<string, FunctionHandler> {
  return new Map<string, FunctionHandler>([
    [
      itineraryDecisionObservationFunction,
      async (raw, { objects }) => {
        const { observation } = itineraryDecisionObservationInput.parse(raw);
        if (observation.type !== itineraryDecisionObservationType) {
          throw new Conflict('An itinerary continuity observation is required');
        }
        return itineraryDecisionObservationSchema.parse((await objects.read(observation)).properties);
      },
    ],
    [
      itineraryDecisionMatchFunction,
      async (raw, { objects }) => {
        const parsed = matchInputSchema.parse(raw);
        const { review } = parsed;
        const links = review.links;
        // Keep the HotelTransferDecision sandbox pilot (any HotelOffer attached to SchedulePlan)
        // and EventTripDepartureDecisionPolicy distinct.
        if (
          links.some(link => !link.removed && link.to.type === 'SchedulePlan'
            && objects.model.implements(link.from.type, 'HotelOffer')) ||
          review.objects.some(item => item.ref.type === 'EventTrip' && item.after)
        ) {
          return { matched: false };
        }
        const activityChange = review.objects.find(
          item => item.ref.type === 'ScheduledActivity' && item.after && typeof item.after.start === 'string',
        );
        if (!activityChange?.after) return { matched: false };
        const planLink = links.find(
          link => !link.removed && link.type === 'ActivityPlan' && link.from.type === 'ScheduledActivity' && link.from.id === activityChange.ref.id,
        );
        const linkedPlans = planLink ? [planLink.to] : (await objects.follow(activityChange.ref, 'plan')).map(p => p.ref);
        const planRef = linkedPlans[0];
        if (!planRef) return { matched: false };

        // Honor proposed SchedulePlan edits in the same Scenario review when present.
        const stagedPlan = review.objects.find(
          item => item.ref.type === planRef.type && item.ref.id === planRef.id && item.after,
        );
        const plan = stagedPlan?.after
          ? { ref: planRef, revision: 1, properties: stagedPlan.after }
          : await objects.read(planRef);

        const assertVisible = (reviewerAccess: Access, item: ObjectData, fields: readonly string[]) => {
          reviewerAccess.readRow(objects.model, item.ref.type, item.properties);
          if (fields.some(field => item.properties[field] == null || !reviewerAccess.cell(objects.model, item.ref.type, field, item.properties))) {
            throw new PermissionDenied('Decision evidence requires visible properties');
          }
        };

        if (db && parsed.reviewer && parsed.reviewer !== objects.access.principal.owner) {
          const client = objects instanceof Objects ? objects.client : undefined;
          const reviewerAccess = await Access.load(db, { owner: parsed.reviewer, scopes: [] }, client);
          reviewerAccess.definition(objects.model, 'link', 'ActivityPlan');
          assertVisible(reviewerAccess, plan, ['timeZone']);
          assertVisible(
            reviewerAccess,
            { ref: activityChange.ref, revision: 1, properties: activityChange.after },
            ['start', ...(activityChange.after.name != null ? ['name'] : [])],
          );
        }

        const start = String(activityChange.after.start);
        const timeZone = typeof plan.properties.timeZone === 'string' && plan.properties.timeZone.trim()
          ? plan.properties.timeZone.trim()
          : 'UTC';
        const date = formatDateInTimeZone(start, timeZone);
        const activityKey = String(activityChange.after.name ?? activityChange.ref.id);
        return {
          matched: true,
          matchKey: digest(['itinerary-continuity', timeZone, activityKey]),
          name: `Itinerary continuity ${activityKey}${date ? ' ' + date : ''}`,
          ...(date ? { date } : {}),
          evidence: 'provider_webhook',
          extraLinks: [{ type: itineraryDecisionPlanLink, to: planRef }],
          context: {
            plan: planRef,
            activity: activityChange.ref,
            timeZone,
            start,
            end: activityChange.after.end,
          },
        };
      },
    ],
    [
      itineraryDecisionEvaluateFunction,
      async raw => {
        const { decision, observation } = evaluateInputSchema.parse(raw);
        const expectedBuffer = decision.judgment?.expectedMetrics?.expectedBufferMinutes ?? 0;
        return {
          actualBufferMinutes: observation.actualBufferMinutes,
          bufferDeltaMinutes: observation.actualBufferMinutes - expectedBuffer,
          handoffSucceeded: observation.handoffSucceeded,
        };
      },
    ],
  ]);
}

export const itineraryDecisionObservationProjection: SourceProjection = {
  async assertCurrent() {
    throw new Conflict('Submit itinerary continuity observations through Indexing or an Inbound Listener');
  },
  async apply() {
    throw new Conflict('Submit itinerary continuity observations through Indexing or an Inbound Listener');
  },
};
