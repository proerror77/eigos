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

export const eventTripDecisionType = 'EventTripDecision';
export const eventTripDecisionObservationType = 'EventTripOutcomeObservation';
export const eventTripDecisionObservationSource = 'SyntheticEventTripDecisionObservations';
export const eventTripDecisionObservationFunction = 'readEventTripDecisionObservation';
export const eventTripDecisionMatchFunction = 'matchEventTripDecision';
export const eventTripDecisionEvaluateFunction = 'evaluateEventTripDecisionOutcome';
export const eventTripDecisionTripLink = 'EventTripDecisionTrip';
export const eventTripDecisionObservationLink = 'EventTripDecisionObservation';
export const eventTripDecisionAdoptedLink = 'EventTripDecisionAdoptedFrom';
export const eventTripDecisionPolicyName = 'EventTripDepartureDecisionPolicy';

export const eventTripDecisionObservationSchema = z.strictObject({
  id: z.string().min(1).max(200),
  decisionId: z.string().min(1).max(200),
  observedAt: time,
  evidence: decisionEvidenceSchema,
  actualLeadMinutes: z.number(),
  actualArrivalBufferMinutes: z.number(),
  arrivedOnTime: z.boolean(),
  metrics: z.record(z.string(), z.unknown()).optional(),
});

export const eventTripDecisionObservationInput = z.strictObject({ observation: objectRefSchema });

const fields = (shape: Record<string, z.ZodType>) =>
  Object.fromEntries(
    Object.entries(shape).map(([name, schema]) => [
      name,
      { description: name, schema: json(schema), required: !schema.isOptional() },
    ]),
  );

export const eventTripDecisionDefinition: Pick<
  OntologyDocument,
  'objectTypes' | 'linkTypes' | 'functionTypes' | 'dataSources' | 'decisionPolicies'
> = {
  objectTypes: [
    {
      apiName: eventTripDecisionType,
      displayName: '活动出行出发决策记录',
      description: 'Declarative DecisionRecord capturing EventTrip departure lead-time judgments and verified arrival lessons.',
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
      apiName: eventTripDecisionObservationType,
      displayName: '活动出行到达结果回执',
      description: 'Independent arrival outcome observation verifying an EventTripDecision.',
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
      properties: fields(eventTripDecisionObservationSchema.shape),
    },
  ],
  linkTypes: [
    {
      apiName: eventTripDecisionTripLink,
      description: 'EventTrip associated with this departure lead-time decision.',
      from: { type: eventTripDecisionType, name: 'trip', cardinality: 'one' },
      to: { type: 'EventTrip', name: 'departureDecisions', cardinality: 'many' },
    },
    {
      apiName: eventTripDecisionObservationLink,
      description: 'Independent arrival observation verifying this EventTrip decision.',
      from: { type: eventTripDecisionType, name: 'observation', cardinality: 'one' },
      to: { type: eventTripDecisionObservationType, name: 'decision', cardinality: 'one' },
    },
    {
      apiName: eventTripDecisionAdoptedLink,
      description: 'Prior verified EventTrip decision whose departure lesson was adopted.',
      from: { type: eventTripDecisionType, name: 'adoptedFrom', cardinality: 'one' },
      to: { type: eventTripDecisionType, name: 'adoptions', cardinality: 'many' },
    },
  ],
  functionTypes: [
    {
      apiName: eventTripDecisionObservationFunction,
      description: 'Read an indexed EventTrip departure decision observation.',
      parameters: json(eventTripDecisionObservationInput),
      returns: json(eventTripDecisionObservationSchema),
      source: eventTripDecisionObservationSource,
      dependencies: { objectTypes: [eventTripDecisionObservationType] },
    },
    {
      apiName: eventTripDecisionMatchFunction,
      description: 'Match a reviewed EventTrip Scenario proposal for declarative DecisionLoopEngine recall.',
      parameters: { type: 'object' },
      returns: { type: 'object' },
      dependencies: { objectTypes: ['EventTrip'] },
    },
    {
      apiName: eventTripDecisionEvaluateFunction,
      description: 'Evaluate actual EventTrip arrival buffer against approved departure lead-time judgment.',
      parameters: { type: 'object' },
      returns: { type: 'object' },
      dependencies: { objectTypes: [eventTripDecisionType, eventTripDecisionObservationType] },
    },
  ],
  dataSources: [
    {
      apiName: eventTripDecisionObservationSource,
      objectType: eventTripDecisionObservationType,
      function: eventTripDecisionObservationFunction,
      properties: Object.fromEntries(Object.keys(eventTripDecisionObservationSchema.shape).map(key => [key, key])),
    },
  ],
  decisionPolicies: [
    {
      apiName: eventTripDecisionPolicyName,
      description: 'Declarative closed-loop decision memory for EventTrip departure lead-time reviews.',
      decisionType: eventTripDecisionType,
      observationType: eventTripDecisionObservationType,
      observationSource: eventTripDecisionObservationSource,
      observationLink: 'observation',
      adoptedFromLink: 'adoptedFrom',
      matchFunction: eventTripDecisionMatchFunction,
      evaluateOutcomeFunction: eventTripDecisionEvaluateFunction,
      maxPriorLessons: 3,
      verifyWindowSeconds: 86_400,
      autoObserve: {
        process: 'EventTripDecisionStateLog',
        complete: ['ready_for_review', 'verified'],
        stop: ['expired'],
        maxSilenceSeconds: 43_200,
      },
      sandboxOnly: false,
    },
  ],
};
