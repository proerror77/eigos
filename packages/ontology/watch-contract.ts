import { z } from 'zod';
import {
  defineProperties,
  isoTimestamp,
  type InterfaceTypeDefinition,
} from './primitives.js';

export const continuousObservationInterfaceName = 'ContinuousObservation';

/** Nullable ISO-8601 timestamp with explicit timezone offset for scheduled watch check/observation timestamps. */
export const nullableTimestamp = isoTimestamp.nullable();

/** Bounded follow-up observation status shared by post-action booking reconciliation processes. */
export const observationStatus = z.enum(['watching', 'finished', 'source_unavailable', 'timed_out']);

export const continuousObservationShape = {
  name: z.string(),
  state: z.string(),
  scheduleId: z.string(),
  nextCheckAt: nullableTimestamp,
  checkedAt: nullableTimestamp,
  observedAt: nullableTimestamp,
};

/**
 * Shared contract for bounded, schedule-backed continuous observation processes
 * (`FlightWatch`, `DidiRideWatch`, `ItineraryContinuity`, `CalendarJourney`).
 */
export const continuousObservationInterface: InterfaceTypeDefinition = {
  apiName: continuousObservationInterfaceName,
  description:
    'A bounded, schedule-backed continuous observation tracking external state or schedule dependencies with explicit lifecycle state and next check time.',
  properties: defineProperties(continuousObservationShape, {
    descriptions: {
      name: 'Human-readable observation name',
      state: 'Current lifecycle state of the continuous observation',
      scheduleId: 'Persistent scheduled-action identifier driving bounded checks',
      nextCheckAt: 'Scheduled time of the next check, or null once stopped/completed/ended',
      checkedAt: 'Last time a scheduled or direct check ran, or null before the first check',
      observedAt: 'Last time external source evidence was observed, or null if not yet observed',
    },
  }),
  optionalProperties: ['checkedAt', 'observedAt'],
  links: {},
  actions: {},
};
