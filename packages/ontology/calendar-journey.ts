import { z } from 'zod';
import { mapRouteResult, weatherResult } from './maps.js';
import {
  defineLink,
  defineObject,
  evidenceOf,
  identityMap,
  isoTimestamp,
  jsonSchema,
  nonNegativeInt,
  positiveInt,
  sha256Digest,
  trimmedText,
} from './primitives.js';
import { objectRefSchema, type OntologyDocument } from './schema.js';
import { continuousObservationInterfaceName, nullableTimestamp } from './watch-contract.js';

const label = trimmedText(250);
const identity = trimmedText(1024);
export const journeyType = 'CalendarJourney';
export const journeyCalendarCapability = 'calendar.journey.read';
export const calendarEventKey = z.strictObject({ calendarId: identity, eventId: identity });
const eventVersion = calendarEventKey.extend({ revision: identity });
const activeEvent = eventVersion.extend({
  status: z.literal('confirmed'), name: label, start: isoTimestamp, end: isoTimestamp,
  location: label.nullable(),
});
const calendarEvent = z.discriminatedUnion('status', [
  activeEvent,
  calendarEventKey.extend({ status: z.literal('canceled'), revision: identity.optional() }),
]);
export const journeyCalendarRequest = z.strictObject({
  origin: calendarEventKey, destination: calendarEventKey,
});
export const journeyCalendarReply = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('available'), observedAt: isoTimestamp, evidence: evidenceOf(['pa_reported', 'synthetic']),
    origin: calendarEvent, destination: calendarEvent,
  }),
  z.strictObject({ status: z.literal('denied') }),
  z.strictObject({ status: z.literal('unavailable') }),
]);
export const journeyCalendarObservation = z.discriminatedUnion('status', [
  journeyCalendarReply.options[0].extend({ evidence: evidenceOf(['pa_reported', 'synthetic', 'live_readonly']) }),
  journeyCalendarReply.options[1], journeyCalendarReply.options[2],
]);
export const journeySettings = journeyCalendarRequest.extend({
  monitorUntil: isoTimestamp, mode: z.enum(['driving', 'walking']),
  preparationMinutes: z.number().int().min(0).max(60).default(5),
  entryMinutes: z.number().int().min(0).max(90).default(10),
  rainBufferMinutes: z.number().int().min(0).max(30).default(5),
});
export const journeyInput = z.strictObject({ journey: objectRefSchema });

const reminderState = z.enum(['scheduled', 'due', 'risk']);
const reminderCause = z.enum(['initial', 'calendar_changed', 'route_estimate_changed', 'weather_buffer_changed', 'status_changed']);
export const calendarJourneyState = z.enum(['pending', 'scheduled', 'due', 'risk', 'unavailable', 'canceled', 'ended']);
const reason = z.enum([
  'pending', 'route_checked', 'calendar_conflict', 'departure_due', 'late_arrival',
  'calendar_unavailable', 'calendar_denied', 'check_failed', 'location_unavailable', 'route_unavailable',
  'calendar_canceled', 'monitor_canceled', 'event_started', 'outside_monitor_window', 'source_changed',
]);
export const journeyReminder = z.strictObject({
  version: positiveInt, prepareAt: isoTimestamp, state: reminderState,
  cause: reminderCause, eventKey: z.string(),
});
export const journeyTiming = z.strictObject({
  prepareAt: isoTimestamp, departAt: isoTimestamp, arriveBy: isoTimestamp, weatherBufferMinutes: nonNegativeInt,
  durationSeconds: nonNegativeInt,
});
const properties = z.strictObject({
  id: z.string(), name: label, settings: journeySettings, scheduleId: z.string(),
  mapAuthority: sha256Digest, state: calendarJourneyState, reason,
  checkedAt: nullableTimestamp, validUntil: nullableTimestamp, nextCheckAt: nullableTimestamp,
  calendar: journeyCalendarObservation.nullable(), route: mapRouteResult.nullable(), weather: weatherResult.nullable(),
  timing: journeyTiming.nullable(), reminder: journeyReminder.nullable(), reminderVersion: nonNegativeInt,
});
export const calendarJourney = properties;
export const journeyReadResult = z.strictObject({
  journey: objectRefSchema, revision: positiveInt,
  state: calendarJourneyState.or(z.literal('expired')), reason, checkedAt: nullableTimestamp,
  nextCheckAt: nullableTimestamp, validUntil: nullableTimestamp, timing: journeyTiming.nullable(),
  reminder: journeyReminder.omit({ eventKey: true }).nullable(), reminderVersion: nonNegativeInt,
  calendarEvidence: evidenceOf(['pa_reported', 'synthetic', 'live_readonly']).nullable(),
  routeFetchedAt: nullableTimestamp, weatherCondition: label.nullable(),
  destination: z.strictObject({ name: label, start: isoTimestamp }).nullable(),
});

export const journeyReplayInput = journeyInput.extend({
  sequence: z.string().regex(/^[1-9][0-9]{0,17}$/),
});
export const journeyPolicyProposalType = 'CalendarJourneyPolicyReview';
export const journeyReplayResult = z.strictObject({
  evidence: z.enum(['pa_reported', 'live_readonly', 'synthetic', 'unavailable']),
  evidenceDigest: sha256Digest,
  observedState: calendarJourneyState,
  decisionMatchesHistory: z.boolean(),
  baselineReminderChanges: nonNegativeInt,
  candidateReminderChanges: nonNegativeInt,
  observedReminderChanges: nonNegativeInt,
  leadTimeDeltaSeconds: z.number().int().nullable(),
  keepsSafety: z.boolean(),
});
const policyReviewProperties = journeyReplayResult.extend({
  id: label, name: label, policy: z.literal('retain_earlier'), sequence: journeyReplayInput.shape.sequence,
});

const actions = [
  { action: 'StartCalendarJourney', fn: 'startCalendarJourney', schema: journeySettings, existing: false,
    description: 'Explicitly authorize read-only monitoring of two selected events until monitorUntil. Does not edit the calendar or place orders.' },
  { action: 'CheckCalendarJourney', fn: 'checkCalendarJourney', schema: journeyInput, existing: true,
    description: 'A scheduled Worker check reads the original PA calendar events, refreshes route and weather, and commits a replacement travel reminder.' },
  { action: 'CancelCalendarJourney', fn: 'cancelCalendarJourney', schema: journeyInput, existing: true,
    description: 'Stop monitoring and withdraw the current travel reminder.' },
] as const;

export const calendarJourneyDefinition: Pick<OntologyDocument, 'objectTypes' | 'linkTypes' | 'functionTypes' | 'actionTypes'> = {
  objectTypes: [defineObject({
    apiName: journeyType, displayName: 'Calendar journey',
    description: 'One trip between selected calendar events, with authorized observations and a versioned departure reminder.',
    schema: properties,
    interfaces: {
      [continuousObservationInterfaceName]: {
        properties: identityMap(['name', 'state', 'scheduleId', 'nextCheckAt', 'checkedAt']),
        links: {},
        actions: {},
      },
    },
  }), defineObject({
    apiName: journeyPolicyProposalType, displayName: 'Calendar journey policy review',
    description: 'An offline policy comparison staged for review; does not update the original trip or deliver a reminder.',
    schema: policyReviewProperties,
  })],
  linkTypes: [defineLink({
    apiName: 'CalendarJourneyPolicyReviewEvidence', description: 'Original journey used for the policy review',
    from: { type: journeyPolicyProposalType, name: 'journey', cardinality: 'one' },
    to: { type: journeyType, name: 'policyReviews', cardinality: 'many' },
  })],
  functionTypes: [
    { apiName: 'evaluateCalendarJourneyHistory', description: 'Replay a recorded check and compare the current and proposed reminder policies.',
      parameters: jsonSchema(journeyReplayInput), returns: jsonSchema(journeyReplayResult), dependencies: { objectTypes: [journeyType] } },
    { apiName: 'stageCalendarJourneyPolicyReview', description: 'Stage the results of a historical policy comparison for review.',
      parameters: jsonSchema(journeyReplayInput), returns: jsonSchema(objectRefSchema), edits: true,
      dependencies: { objectTypes: [journeyType, journeyPolicyProposalType], linkTypes: ['CalendarJourneyPolicyReviewEvidence'] } },
    ...actions.map(({ fn, schema, description }) => ({
      apiName: fn, description, parameters: jsonSchema(schema), returns: jsonSchema(objectRefSchema), edits: true,
      ...(fn === 'checkCalendarJourney' ? { source: 'PACalendar' } : {}),
      dependencies: { objectTypes: [journeyType],
        ...(fn === 'checkCalendarJourney' ? { functions: ['estimateMapRoute', 'readWeather'] } : {}) },
    })),
    { apiName: 'readCalendarJourney', description: 'Read the current trip timing and reminder version. Expired, canceled and superseded reminders are withdrawn.',
      source: 'PACalendar', parameters: jsonSchema(journeyInput), returns: jsonSchema(journeyReadResult),
      dependencies: { objectTypes: [journeyType] } },
  ],
  actionTypes: [...actions.map(({ action, fn, schema, existing, description }) => {
    const objectParameters: Record<string, string> = existing ? { journey: journeyType } : {};
    return { apiName: action, description, parameters: jsonSchema(schema), objectParameters, function: fn, submissionCriteria: [] };
  }), {
    apiName: 'StageCalendarJourneyPolicyReview', description: 'Propose a historical policy evaluation to a Scenario for review.',
    parameters: jsonSchema(journeyReplayInput), objectParameters: { journey: journeyType },
    function: 'stageCalendarJourneyPolicyReview', submissionCriteria: [],
  }],
};
