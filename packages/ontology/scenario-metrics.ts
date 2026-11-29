import { z } from 'zod';
import { jsonSchema } from './primitives.js';
import { objectRefSchema, type OntologyDocument } from './schema.js';

export const scenarioMetricTypeClass = { kind: 'evaluation', name: 'scenario_metric' } as const;

export const evaluateSchedulePlanMetricsInputSchema = z.strictObject({
  plan: objectRefSchema,
});

export const schedulePlanMetricsResultSchema = z.strictObject({
  plan: objectRefSchema,
  evaluatedAt: z.iso.datetime({ offset: true }),
  valid: z.boolean(),
  violationCount: z.number().int().min(0),
  activityCount: z.number().int().min(0),
  totalScheduledMinutes: z.number().min(0),
  makespanMinutes: z.number().min(0),
  minGapMinutes: z.number().nullable(),
  avgGapMinutes: z.number().nullable(),
  totalFreeMinutes: z.number().min(0),
  utilizationRatio: z.number().min(0),
  earliestStart: z.iso.datetime({ offset: true }).nullable(),
  latestEnd: z.iso.datetime({ offset: true }).nullable(),
  riskTier: z.enum(['optimal', 'tight', 'infeasible']),
});

export const evaluateTripBufferMetricsInputSchema = z.strictObject({
  trip: objectRefSchema,
});

export const tripBufferMetricsResultSchema = z.strictObject({
  trip: objectRefSchema,
  evaluatedAt: z.iso.datetime({ offset: true }),
  state: z.string(),
  waitMinutes: z.number().min(0),
  entryMinutes: z.number().min(0),
  travelMinutes: z.number().min(0),
  totalLeadMinutes: z.number().min(0),
  arrivalSlackMinutes: z.number(),
  routeFresh: z.boolean(),
  planConfirmed: z.boolean(),
  riskScore: z.number().min(0).max(100),
});

export const scenarioMetricsDefinition: Pick<OntologyDocument, 'functionTypes'> = {
  functionTypes: [
    {
      apiName: 'evaluateSchedulePlanMetrics',
      description: 'Compute quantitative feasibility, slack buffer, makespan, and calendar utilization metrics for a SchedulePlan across live or Scenario overlays.',
      typeClasses: [scenarioMetricTypeClass],
      parameters: jsonSchema(evaluateSchedulePlanMetricsInputSchema),
      returns: jsonSchema(schedulePlanMetricsResultSchema),
      dependencies: {
        objectTypes: [
          'SchedulePlan',
          'ScheduledActivity',
          'CalendarAvailability',
          'ScheduleResource',
          'EventTrip',
          'LumaEvent',
          'DidiDrivingEstimate',
          'AmapDrivingEstimate',
        ],
        linkTypes: [
          'ActivityPlan',
          'ActivityResource',
          'ActivityDependency',
          'PlanResource',
          'PlanAvailability',
          'ResourceAvailability',
          'TripPlan',
          'TripEvent',
          'TripTravel',
          'TripActivities',
        ],
      },
    },
    {
      apiName: 'evaluateTripBufferMetrics',
      description: 'Compute quantitative arrival slack, lead time, route freshness, and departure risk score for an EventTrip across live or Scenario overlays.',
      typeClasses: [scenarioMetricTypeClass],
      parameters: jsonSchema(evaluateTripBufferMetricsInputSchema),
      returns: jsonSchema(tripBufferMetricsResultSchema),
      dependencies: {
        objectTypes: [
          'EventTrip',
          'SchedulePlan',
          'LumaEvent',
          'DidiDrivingEstimate',
          'AmapDrivingEstimate',
        ],
        linkTypes: ['TripPlan', 'TripEvent', 'TripTravel'],
      },
    },
  ],
};
