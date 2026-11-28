import { Conflict, digest } from '../../core/identity.js';
import {
  itineraryDecisionEvaluateFunction,
  itineraryDecisionMatchFunction,
  itineraryDecisionObservationFunction,
  itineraryDecisionObservationInput,
  itineraryDecisionObservationSchema,
  itineraryDecisionObservationType,
  itineraryDecisionPlanLink,
} from '../../ontology/itinerary-decisions.js';
import type { ObjectRef } from '../../ontology/schema.js';
import type { FunctionHandler } from '../../runtime/functions.js';
import type { SourceProjection } from '../../runtime/sources.js';

/**
 * Pure declarative functions backing EIGOS v52's `ItineraryContinuityDecisionPolicy`.
 * Zero custom ScenarioDecisionSupport glue is required — Foundry's DecisionLoopEngine
 * orchestrates recall, atomic capture, auto-mounted P2 ObservationInterests, and merge validation.
 */
export function itineraryDecisionFunctions(): ReadonlyMap<string, FunctionHandler> {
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
        const review = raw.review as {
          objects?: { ref: ObjectRef; after: Record<string, unknown> | null }[];
          links?: { type: string; from: ObjectRef; to: ObjectRef; removed: boolean }[];
        };
        const links = review.links ?? [];
        // Keep the existing HotelTransferDecision sandbox pilot distinct when a RollingGoHotelOfferPlan is attached.
        if (links.some(link => !link.removed && link.type === 'RollingGoHotelOfferPlan')) {
          return { matched: false };
        }
        const activityChange = (review.objects ?? []).find(
          item => item.ref.type === 'ScheduledActivity' && item.after && typeof item.after.start === 'string',
        );
        if (!activityChange?.after) return { matched: false };
        const planLink = links.find(
          link => !link.removed && link.type === 'ActivityPlan' && link.from.type === 'ScheduledActivity' && link.from.id === activityChange.ref.id,
        );
        const linkedPlans = planLink ? [planLink.to] : (await objects.follow(activityChange.ref, 'plan')).map(p => p.ref);
        const planRef = linkedPlans[0];
        if (!planRef) return { matched: false };
        const plan = await objects.read(planRef);
        const start = String(activityChange.after.start);
        const date = /^\d{4}-\d{2}-\d{2}/.test(start) ? start.slice(0, 10) : undefined;
        const timeZone = String(plan.properties.timeZone ?? 'UTC');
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
        const decision = raw.decision as { judgment?: { expectedMetrics?: { expectedBufferMinutes?: number } } };
        const observation = raw.observation as { actualBufferMinutes: number; handoffSucceeded: boolean };
        const expectedBuffer = Number(decision.judgment?.expectedMetrics?.expectedBufferMinutes ?? 0);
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
