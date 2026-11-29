import { z } from 'zod';
import { sandboxAgentCapability } from './agent-profiles.js';
import { decisionOutcomeObservationInterfaceName, decisionRecordInterfaceName } from './decision-definition.js';
import {
  defineLink,
  defineObject,
  identityMap,
  isoDate,
  isoTimestamp,
  jsonSchema,
  positiveInt,
  sha256Digest,
  trimmedText,
} from './primitives.js';
import { decisionAssessment, scenarioDecisionSchema, transferLessonReference } from './scenario-decision.js';
import { objectRefSchema, type OntologyDocument } from './schema.js';

export const transferDecisionType = 'HotelTransferDecision';
export const transferObservationType = 'HotelTransferObservation';
export const transferObservationSource = 'SyntheticHotelTransferObservations';
export const transferObservationFunction = 'readHotelTransferObservation';
export const transferPlanLink = 'HotelTransferDecisionPlan';
export const transferOfferLink = 'HotelTransferDecisionOffer';
export const transferFliggyOfferLink = 'HotelTransferDecisionFliggyOffer';
export const transferScenarioLink = 'HotelTransferDecisionScenario';
export const transferEvidenceLink = 'HotelTransferDecisionObservation';

export const transferOfferLinks = [
  { apiName: transferOfferLink, role: 'offer', target: 'RollingGoHotelOffer', description: 'Dated RollingGo hotel offer that supported the decision.' },
  { apiName: transferFliggyOfferLink, role: 'fliggyOffer', target: 'FliggyHotelOffer', description: 'Dated Fliggy hotel offer that supported the decision.' },
] as const;

export const transferJudgmentSchema = scenarioDecisionSchema.extend({
  expectedBufferMinutes: z.number(),
});
export const transferRetrospectSchema = z.strictObject({
  assessment: decisionAssessment,
  lesson: trimmedText(1000),
  appliesWhen: trimmedText(1000),
});
export const transferResultSchema = transferRetrospectSchema.extend({
  actualTravelMinutes: z.number(),
  actualBufferMinutes: z.number(),
  observationRevision: positiveInt,
  observationDigest: sha256Digest,
  reviewer: z.string(),
  reviewedAt: isoTimestamp,
});
export const transferObservationInput = z.strictObject({ observation: objectRefSchema });
export const reviewTransferInput = transferRetrospectSchema.extend({
  decision: objectRefSchema,
  revision: positiveInt,
  observation: objectRefSchema,
});
export const transferObservation = z.strictObject({
  id: z.string().min(1).max(200),
  decisionId: z.string().min(1).max(200),
  departedAt: isoTimestamp,
  arrivedAt: isoTimestamp,
  observedAt: isoTimestamp,
  evidence: z.literal('synthetic'),
});
const tag = { typeClasses: [sandboxAgentCapability] };

export const hotelTransferDefinition: Pick<OntologyDocument, 'objectTypes' | 'linkTypes' | 'actionTypes' | 'functionTypes' | 'dataSources'> = {
  objectTypes: [
    defineObject({
      ...tag,
      apiName: transferDecisionType,
      displayName: '酒店接驳决策',
      description: 'A synthetic itinerary decision bound to a confirmed Scenario review.',
      interfaces: {
        [decisionRecordInterfaceName]: {
          properties: {
            ...identityMap(['id', 'name', 'date', 'matchKey', 'release', 'scenarioId', 'scenarioRevision', 'snapshot', 'reviewer', 'approvedAt', 'verifyBy', 'judgment', 'adoptedLesson']),
            outcome: 'result',
          },
          links: { observation: 'observation' },
          actions: {},
        },
      },
      shape: {
        id: z.string(),
        name: z.string(),
        date: isoDate,
        matchKey: z.string(),
        release: z.string(),
        scenarioId: z.uuid(),
        scenarioRevision: positiveInt,
        snapshot: z.string(),
        reviewer: z.string(),
        approvedAt: isoTimestamp,
        departure: isoTimestamp,
        arriveBy: isoTimestamp,
        verifyBy: isoTimestamp,
        evidence: z.literal('synthetic'),
        judgment: transferJudgmentSchema,
        result: transferResultSchema.optional(),
        adoptedLesson: transferLessonReference.optional(),
      },
      descriptions: {
        scenarioId: 'Immutable Scenario UUID provenance retained after ephemeral OntologyScenario TTL expiry; live navigation uses HotelTransferDecisionScenario.',
      },
    }),
    defineObject({
      ...tag,
      apiName: transferObservationType,
      displayName: '合成接驳回执',
      description: 'An independent authenticated synthetic feed observation of a transfer.',
      titleProperty: 'id',
      interfaces: {
        [decisionOutcomeObservationInterfaceName]: {
          properties: identityMap(['id', 'decisionId', 'observedAt', 'evidence']),
          links: {},
          actions: {},
        },
      },
      schema: transferObservation,
      descriptions: {
        decisionId: 'Producer-supplied correlation key matching the HotelTransferDecision primary key; verified before linking via HotelTransferDecisionObservation because Indexing projects object properties only.',
      },
    }),
  ],
  linkTypes: [
    defineLink({
      apiName: transferPlanLink,
      description: 'Original itinerary associated with the decision.',
      from: { type: transferDecisionType, name: 'plan', cardinality: 'one' },
      to: { type: 'SchedulePlan', name: 'transferDecisions', cardinality: 'many' },
    }),
    defineLink({
      apiName: transferScenarioLink,
      description: 'Persisted Scenario whose reviewed revision produced this decision.',
      from: { type: transferDecisionType, name: 'scenario', cardinality: 'one' },
      to: { type: 'OntologyScenario', name: 'transferDecisions', cardinality: 'many' },
    }),
    ...transferOfferLinks.map(({ apiName, role, target, description }) =>
      defineLink({
        apiName,
        description,
        from: { type: transferDecisionType, name: role, cardinality: 'one' },
        to: { type: target, name: 'transferDecisions', cardinality: 'many' },
      }),
    ),
    defineLink({
      apiName: transferEvidenceLink,
      description: 'Independent observation used in the retrospective.',
      from: { type: transferDecisionType, name: 'observation', cardinality: 'one' },
      to: { type: transferObservationType, name: 'decision', cardinality: 'one' },
    }),
  ],
  functionTypes: [
    {
      ...tag,
      apiName: transferObservationFunction,
      description: 'Read an indexed synthetic transfer observation.',
      parameters: jsonSchema(transferObservationInput),
      returns: jsonSchema(transferObservation),
      source: transferObservationSource,
      dependencies: { objectTypes: [transferObservationType] },
    },
    {
      ...tag,
      apiName: 'reviewHotelTransferOutcome',
      description: 'Confirm a lesson after comparing a reviewed transfer decision with its independent observation.',
      parameters: jsonSchema(reviewTransferInput),
      returns: jsonSchema(objectRefSchema),
      edits: true,
      dependencies: {
        objectTypes: [
          transferDecisionType,
          transferObservationType,
          'SchedulePlan',
          ...transferOfferLinks.map(link => link.target),
        ],
        interfaceTypes: ['HotelOffer'],
        linkTypes: [
          transferPlanLink,
          ...transferOfferLinks.map(link => link.apiName),
          transferEvidenceLink,
        ],
        dataSources: [transferObservationSource],
      },
    },
  ],
  actionTypes: [
    {
      ...tag,
      apiName: 'ReviewHotelTransferOutcome',
      description: 'Record the actual outcome and confirm a lesson for this synthetic transfer.',
      parameters: jsonSchema(reviewTransferInput),
      objectParameters: { decision: transferDecisionType, observation: transferObservationType },
      submissionCriteria: [],
      function: 'reviewHotelTransferOutcome',
    },
  ],
  dataSources: [
    {
      apiName: transferObservationSource,
      objectType: transferObservationType,
      function: transferObservationFunction,
      properties: identityMap(Object.keys(transferObservation.shape)),
    },
  ],
};
