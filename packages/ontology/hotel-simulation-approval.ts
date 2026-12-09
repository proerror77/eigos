import { z } from 'zod';
import {
  defineLink,
  defineObject,
  isoDate,
  isoTimestamp,
  jsonSchema,
  nonNegativeInt,
  positiveInt,
  sha256Digest,
} from './primitives.js';
import { objectRefSchema, type OntologyDocument } from './schema.js';

export const hotelSimulationApprovalType = 'HotelSimulationApproval';
export const hotelSimulationApprovalPlanLink = 'HotelSimulationApprovalPlan';
export const approveHotelSimulationAction = 'ApproveHotelItinerarySimulation';
export const approveHotelSimulationFunction = 'approveHotelItinerarySimulation';

export const hotelApprovalSchema = z.strictObject({
  taskId: z.uuid(),
  scenarioId: z.uuid(),
  revision: positiveInt,
  snapshot: sha256Digest,
  decision: z.literal('approve-simulation'),
});

export const hotelSimulationApprovalFields = z.strictObject({
  id: z.string(),
  name: z.string(),
  taskId: z.uuid(),
  scenarioId: z.uuid(),
  revision: positiveInt,
  snapshot: sha256Digest,
  workflowId: z.uuid(),
  checkIn: isoDate,
  approvedBy: z.string().min(1).max(200),
  approvedAt: isoTimestamp,
  mode: z.literal('synthetic'),
  executed: z.literal(false),
  bookable: z.literal(false),
  estimatedArrival: isoTimestamp,
  slackSeconds: nonNegativeInt,
});

export const hotelSimulationApprovalDefinition: Pick<
  OntologyDocument,
  'objectTypes' | 'linkTypes' | 'functionTypes' | 'actionTypes'
> = {
  objectTypes: [
    defineObject({
      apiName: hotelSimulationApprovalType,
      displayName: 'Hotel simulation approval',
      description:
        'Governed synthetic approval receipt for a reviewed hotel itinerary Scenario, persisted alongside its reusable workflow recipe.',
      schema: hotelSimulationApprovalFields,
    }),
  ],
  linkTypes: [
    defineLink({
      apiName: hotelSimulationApprovalPlanLink,
      description: 'SchedulePlan evaluated by this approved hotel itinerary simulation.',
      from: { type: hotelSimulationApprovalType, name: 'plan', cardinality: 'one' },
      to: { type: 'SchedulePlan', name: 'simulationApprovals', cardinality: 'many' },
    }),
  ],
  functionTypes: [
    {
      apiName: approveHotelSimulationFunction,
      description:
        'Validate a reviewed hotel itinerary simulation Scenario and snapshot, persist the learned workflow recipe, record an immutable approval object and execution trace, and mark the task result simulated.',
      parameters: jsonSchema(hotelApprovalSchema),
      returns: jsonSchema(objectRefSchema),
      edits: true,
      dependencies: {
        objectTypes: [
          hotelSimulationApprovalType,
          'SchedulePlan',
          'ScheduledActivity',
          'CalendarAvailability',
          'ScheduleResource',
          'RollingGoHotelOffer',
          'DidiDrivingEstimate',
          'Place',
          'OntologyScenario',
        ],
        interfaceTypes: ['HotelOffer', 'ServiceOffering', 'ServiceSearchResult', 'DrivingEstimate'],
        linkTypes: [
          hotelSimulationApprovalPlanLink,
          'PlanResource',
          'PlanAvailability',
          'ActivityPlan',
          'ActivityResource',
          'ActivityDependency',
          'ResourceAvailability',
          'RollingGoHotelOfferPlan',
          'FliggyHotelOfferPlan',
          'DrivingOrigin',
          'DrivingDestination',
        ],
        functions: ['readSchedulePlan', 'readServiceOffering', 'readDrivingEstimate'],
      },
    },
  ],
  actionTypes: [
    {
      apiName: approveHotelSimulationAction,
      description:
        'Approve a reviewed synthetic hotel itinerary simulation through the Ontology Action engine, recording edit history and an append-only execution trace.',
      parameters: jsonSchema(hotelApprovalSchema),
      objectParameters: {},
      submissionCriteria: [],
      function: approveHotelSimulationFunction,
    },
  ],
};
