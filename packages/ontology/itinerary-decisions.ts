import { z } from 'zod';
import {
  decisionEvidenceSchema,
  decisionJudgmentSchema,
  decisionLessonRefSchema,
  decisionOutcomeObservationInterfaceName,
  decisionOutcomeSchema,
  decisionRecordInterfaceName,
  decisionStateSchema,
} from './decision-definition.js';
import { objectRefSchema, type OntologyDocument } from './schema.js';
import { json, time } from './service-contracts.js';

export const itineraryDecisionType = 'ItineraryContinuityDecision';
export const itineraryDecisionObservationType = 'ItineraryContinuityObservation';
export const itineraryDecisionObservationSource = 'SyntheticItineraryDecisionObservations';
export const itineraryDecisionObservationFunction = 'readItineraryDecisionObservation';
export const itineraryDecisionMatchFunction = 'matchItineraryContinuityDecision';
export const itineraryDecisionEvaluateFunction = 'evaluateItineraryDecisionOutcome';
export const itineraryDecisionPlanLink = 'ItineraryContinuityDecisionPlan';
export const itineraryDecisionObservationLink = 'ItineraryContinuityDecisionObservation';
export const itineraryDecisionAdoptedLink = 'ItineraryContinuityDecisionAdoptedFrom';
export const itineraryDecisionPolicyName = 'ItineraryContinuityDecisionPolicy';

export const itineraryDecisionObservationSchema = z.strictObject({
  id: z.string().min(1).max(200),
  decisionId: z.string().min(1).max(200),
  observedAt: time,
  evidence: decisionEvidenceSchema,
  actualBufferMinutes: z.number(),
  handoffSucceeded: z.boolean(),
  metrics: z.record(z.string(), z.unknown()).optional(),
});

export const itineraryDecisionObservationInput = z.strictObject({ observation: objectRefSchema });

const fields = (shape: Record<string, z.ZodType>) =>
  Object.fromEntries(
    Object.entries(shape).map(([name, schema]) => [
      name,
      { description: name, schema: json(schema), required: !schema.isOptional() },
    ]),
  );

export const itineraryDecisionDefinition: Pick<
  OntologyDocument,
  'objectTypes' | 'linkTypes' | 'functionTypes' | 'dataSources' | 'decisionPolicies'
> = {
  objectTypes: [
    {
      apiName: itineraryDecisionType,
      displayName: '行程连续性决策记录',
      description: 'Declarative DecisionRecord captured on reviewed SchedulePlan / ItineraryContinuity adjustments.',
      primaryKey: 'id',
      titleProperty: 'name',
      interfaces: {
        [decisionRecordInterfaceName]: {
          properties: {
            id: 'id',
            name: 'name',
            decisionKind: 'decisionKind',
            matchKey: 'matchKey',
            date: 'date',
            release: 'release',
            scenarioId: 'scenarioId',
            scenarioRevision: 'scenarioRevision',
            snapshot: 'snapshot',
            reviewer: 'reviewer',
            approvedAt: 'approvedAt',
            verifyBy: 'verifyBy',
            state: 'state',
            judgment: 'judgment',
            adoptedLesson: 'adoptedLesson',
            outcome: 'outcome',
          },
          links: {
            observation: 'observation',
            adoptedFrom: 'adoptedFrom',
          },
          actions: {},
        },
      },
      properties: fields({
        id: z.string(),
        name: z.string(),
        decisionKind: z.string(),
        matchKey: z.string(),
        date: z.iso.date().optional(),
        release: z.string(),
        scenarioId: z.uuid(),
        scenarioRevision: z.number().int().positive(),
        snapshot: z.string(),
        reviewer: z.string(),
        approvedAt: time,
        verifyBy: time,
        state: decisionStateSchema,
        judgment: decisionJudgmentSchema,
        adoptedLesson: decisionLessonRefSchema.optional(),
        outcome: decisionOutcomeSchema.optional(),
      }),
    },
    {
      apiName: itineraryDecisionObservationType,
      displayName: '行程连续性结果回执',
      description: 'Independent outcome observation pushed via Inbound Webhook / Indexing to verify an ItineraryContinuityDecision.',
      primaryKey: 'id',
      titleProperty: 'id',
      interfaces: {
        [decisionOutcomeObservationInterfaceName]: {
          properties: {
            id: 'id',
            decisionId: 'decisionId',
            observedAt: 'observedAt',
            evidence: 'evidence',
            metrics: 'metrics',
          },
          links: {},
          actions: {},
        },
      },
      properties: fields(itineraryDecisionObservationSchema.shape),
    },
  ],
  linkTypes: [
    {
      apiName: itineraryDecisionPlanLink,
      description: 'SchedulePlan associated with this continuity decision.',
      from: { type: itineraryDecisionType, name: 'plan', cardinality: 'one' },
      to: { type: 'SchedulePlan', name: 'continuityDecisions', cardinality: 'many' },
    },
    {
      apiName: itineraryDecisionObservationLink,
      description: 'Independent observation verifying this continuity decision.',
      from: { type: itineraryDecisionType, name: 'observation', cardinality: 'one' },
      to: { type: itineraryDecisionObservationType, name: 'decision', cardinality: 'one' },
    },
    {
      apiName: itineraryDecisionAdoptedLink,
      description: 'Prior verified continuity decision whose lesson was adopted.',
      from: { type: itineraryDecisionType, name: 'adoptedFrom', cardinality: 'one' },
      to: { type: itineraryDecisionType, name: 'adoptions', cardinality: 'many' },
    },
  ],
  functionTypes: [
    {
      apiName: itineraryDecisionObservationFunction,
      description: 'Read an indexed itinerary continuity decision observation.',
      parameters: json(itineraryDecisionObservationInput),
      returns: json(itineraryDecisionObservationSchema),
      source: itineraryDecisionObservationSource,
      dependencies: { objectTypes: [itineraryDecisionObservationType] },
    },
    {
      apiName: itineraryDecisionMatchFunction,
      description: 'Match a reviewed SchedulePlan / ItineraryContinuity Scenario for declarative DecisionLoopEngine recall.',
      parameters: { type: 'object' },
      returns: { type: 'object' },
      dependencies: { objectTypes: ['SchedulePlan', 'ScheduledActivity'] },
    },
    {
      apiName: itineraryDecisionEvaluateFunction,
      description: 'Evaluate actual continuity buffer and handoff success against the approved decision judgment.',
      parameters: { type: 'object' },
      returns: { type: 'object' },
      dependencies: { objectTypes: [itineraryDecisionType, itineraryDecisionObservationType] },
    },
  ],
  dataSources: [
    {
      apiName: itineraryDecisionObservationSource,
      objectType: itineraryDecisionObservationType,
      function: itineraryDecisionObservationFunction,
      properties: Object.fromEntries(Object.keys(itineraryDecisionObservationSchema.shape).map(key => [key, key])),
    },
  ],
  decisionPolicies: [
    {
      apiName: itineraryDecisionPolicyName,
      description: 'Declarative closed-loop decision memory for itinerary continuity and transfer buffer reviews.',
      decisionType: itineraryDecisionType,
      observationType: itineraryDecisionObservationType,
      observationSource: itineraryDecisionObservationSource,
      observationLink: 'observation',
      adoptedFromLink: 'adoptedFrom',
      matchFunction: itineraryDecisionMatchFunction,
      evaluateOutcomeFunction: itineraryDecisionEvaluateFunction,
      maxPriorLessons: 3,
      verifyWindowSeconds: 86_400,
      autoObserve: {
        process: 'ItineraryContinuityDecisionStateLog',
        complete: ['ready_for_review', 'verified'],
        stop: ['expired'],
        maxSilenceSeconds: 43_200,
      },
      sandboxOnly: false,
    },
  ],
};
