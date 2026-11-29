import { Conflict } from '../../core/identity.js';
import {
  evaluateSchedulePlanMetricsInputSchema,
  evaluateTripBufferMetricsInputSchema,
  schedulePlanMetricsResultSchema,
  tripBufferMetricsResultSchema,
} from '../../ontology/scenario-metrics.js';
import type { Database } from '../../runtime/database.js';
import { withScenarioEvaluation, type FunctionContext, type FunctionHandler } from '../../runtime/functions.js';
import { Objects } from '../../runtime/objects.js';
import { freePlanWindows, readPlan, validate } from './functions.js';

const ms = (value: unknown): number => (typeof value === 'string' ? Date.parse(value) : NaN);
const round2 = (value: number): number => Math.round(value * 100) / 100;
const round4 = (value: number): number => Math.round(value * 10_000) / 10_000;

export function scenarioMetricsFunctions(db: Database): ReadonlyMap<string, FunctionHandler> {
  const proposedTimes = async (context: FunctionContext): Promise<Set<string>> => {
    const objects = context.objects;
    if (!objects.model.scenario) return new Set<string>();
    const rows = (
      await db.query(
        `SELECT id FROM ${db.schema}.scenario_objects
         WHERE scenario_id=$1 AND owner=$2 AND type='ScheduledActivity' AND properties IS NOT NULL
           AND (base_properties IS NULL OR properties->'start' IS DISTINCT FROM base_properties->'start' OR properties->'end' IS DISTINCT FROM base_properties->'end')`,
        [objects.model.scenario, objects.access.principal.owner],
        objects instanceof Objects ? objects.client : undefined,
      )
    ).rows;
    return new Set(rows.map(row => String(row.id)));
  };

  const evaluatePlan = withScenarioEvaluation(async (raw, context) => {
    const { plan } = evaluateSchedulePlanMetricsInputSchema.parse(raw);
    const now = context.scenarioEvaluation?.evaluatedAt ?? Date.now();
    const state = await readPlan(context.objects, plan, now);
    const validation = await validate(context.objects, plan, undefined, await proposedTimes(context), now);

    const spans = state.activities
      .map(activity => ({
        start: ms(activity.properties.start),
        end: ms(activity.properties.end),
        startIso: String(activity.properties.start),
        endIso: String(activity.properties.end),
      }))
      .sort((a, b) => a.start - b.start || a.end - b.end);

    const totalScheduledMinutes = round2(
      spans.reduce((sum, item) => sum + Math.max(0, (item.end - item.start) / 60_000), 0),
    );
    const earliestStart = spans.length ? new Date(spans[0]!.start).toISOString() : null;
    const latestEndMs = spans.reduce((acc, item) => Math.max(acc, item.end), -Infinity);
    const latestEnd = spans.length && Number.isFinite(latestEndMs) ? new Date(latestEndMs).toISOString() : null;
    const makespanMinutes = spans.length ? round2(Math.max(0, (latestEndMs - spans[0]!.start) / 60_000)) : 0;

    const gaps: number[] = [];
    for (let index = 1; index < spans.length; index++) {
      gaps.push((spans[index]!.start - spans[index - 1]!.end) / 60_000);
    }
    const minGapMinutes = gaps.length ? round2(Math.min(...gaps)) : null;
    const avgGapMinutes = gaps.length ? round2(gaps.reduce((sum, g) => sum + g, 0) / gaps.length) : null;

    const free = freePlanWindows(state, []);
    const totalFreeMinutes = round2(
      free.reduce((sum, window) => sum + Math.max(0, (ms(window.end) - ms(window.start)) / 60_000), 0),
    );
    const availableCapacity = totalScheduledMinutes + totalFreeMinutes;
    const utilizationRatio = availableCapacity > 0
      ? round4(Math.min(1, totalScheduledMinutes / availableCapacity))
      : 0;

    const riskTier = !validation.valid
      ? 'infeasible'
      : minGapMinutes !== null && minGapMinutes < 20
        ? 'tight'
        : 'optimal';

    return schedulePlanMetricsResultSchema.parse({
      plan,
      evaluatedAt: new Date(now).toISOString(),
      valid: validation.valid,
      violationCount: validation.violations.length,
      activityCount: spans.length,
      totalScheduledMinutes,
      makespanMinutes,
      minGapMinutes,
      avgGapMinutes,
      totalFreeMinutes,
      utilizationRatio,
      earliestStart,
      latestEnd,
      riskTier,
    });
  });

  const evaluateTrip = withScenarioEvaluation(async (raw, context) => {
    const { trip } = evaluateTripBufferMetricsInputSchema.parse(raw);
    if (trip.type !== 'EventTrip') throw new Conflict('An EventTrip reference is required');
    const now = context.scenarioEvaluation?.evaluatedAt ?? Date.now();
    const tripObj = await context.objects.read(trip);
    const [plans, travels] = await Promise.all([
      context.objects.follow(trip, 'plan'),
      context.objects.follow(trip, 'travel'),
    ]);
    const p = tripObj.properties;
    const waitMinutes = Number(p.waitMinutes ?? 0);
    const entryMinutes = Number(p.entryMinutes ?? 0);
    const travel = travels[0];
    const durationSeconds = Number(travel?.properties.durationSeconds ?? 0);
    const travelMinutes = round2(durationSeconds / 60);
    const totalLeadMinutes = round2(waitMinutes + entryMinutes + travelMinutes);

    const callMs = ms(p.callAt);
    const eventStartMs = ms(p.eventStart);
    const rawWindowMinutes = Number.isFinite(callMs) && Number.isFinite(eventStartMs)
      ? (eventStartMs - callMs) / 60_000
      : totalLeadMinutes;
    const arrivalSlackMinutes = round2(rawWindowMinutes - travelMinutes - waitMinutes);

    const expiresAtMs = ms(travel?.properties.expiresAt);
    const routeFresh = Boolean(travel && Number.isFinite(expiresAtMs) && expiresAtMs > now);
    const planConfirmed = plans.some(plan => plan.properties.state === 'confirmed');

    let riskScore = 10;
    if (!planConfirmed) riskScore += 25;
    if (!routeFresh) riskScore += 30;
    if (arrivalSlackMinutes < 0) riskScore += 35;
    else if (arrivalSlackMinutes < 15) riskScore += 20;
    else if (arrivalSlackMinutes < 25) riskScore += 10;
    riskScore = Math.min(100, Math.max(0, round2(riskScore)));

    return tripBufferMetricsResultSchema.parse({
      trip,
      evaluatedAt: new Date(now).toISOString(),
      state: String(p.state ?? 'unknown'),
      waitMinutes: round2(waitMinutes),
      entryMinutes: round2(entryMinutes),
      travelMinutes,
      totalLeadMinutes,
      arrivalSlackMinutes,
      routeFresh,
      planConfirmed,
      riskScore,
    });
  });

  return new Map<string, FunctionHandler>([
    ['evaluateSchedulePlanMetrics', evaluatePlan],
    ['evaluateTripBufferMetrics', evaluateTrip],
  ]);
}
