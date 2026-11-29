import { z } from 'zod';
import { geotemporalSeriesRefJsonSchema, geotemporalSeriesRefSchema } from './geospatial.js';
import {
  defineLink,
  defineObject,
  identityMap,
  isoDate,
  isoTimestamp,
  jsonSchema,
  nonNegativeInt,
  positiveInt,
  sha256Digest,
  toFunctionName,
  trimmedText,
} from './primitives.js';
import { objectRefSchema, type OntologyDocument } from './schema.js';
import { timeSeriesRefJsonSchema, timeSeriesRefSchema } from './time-series.js';
import { continuousObservationInterfaceName, nullableTimestamp } from './watch-contract.js';

const iata = z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/);
const fnum = z.string().trim().toUpperCase().regex(/^[A-Z0-9]{2}[0-9]{1,4}[A-Z]?$/);
export const flightNumberKey = (number: string) => number.replace(/^([A-Z0-9]{2})0+(?=[0-9])/, '$1');
const label = trimmedText(160);
export const flightSource = 'VariFlight';
export const flightPositionSource = 'Flightradar24';
export const flightWatchSources = [flightSource, flightPositionSource] as const;
export const flightWatchType = 'FlightWatch';
export const searchFlight = z.strictObject({
  flightNumber: fnum,
  departureDate: isoDate,
  origin: iata.optional(),
  destination: iata.optional(),
});
const flightLeg = searchFlight.extend({ origin: iata, destination: iata });
const flightState = z.enum(['scheduled', 'delayed', 'canceled', 'airborne', 'arrived', 'diverted', 'returned', 'unknown']);
export const flightStatus = flightLeg.extend({
  carrier: label.nullable(),
  codeshareFlightNumber: fnum.nullable(),
  status: flightState,
  providerStatus: label.nullable(),
  originName: label.nullable(),
  destinationName: label.nullable(),
  departureTerminal: label.nullable(),
  arrivalTerminal: label.nullable(),
  gate: label.nullable(),
  scheduledDeparture: isoTimestamp,
  estimatedDeparture: nullableTimestamp,
  actualDeparture: nullableTimestamp,
  scheduledArrival: nullableTimestamp,
  estimatedArrival: nullableTimestamp,
  actualArrival: nullableTimestamp,
});
export const flightStatusRead = z.strictObject({
  provider: z.literal(flightSource),
  observedAt: isoTimestamp,
  flights: z.array(flightStatus).max(32),
});
const changed = z.enum(['status', 'departure_time', 'arrival_time', 'gate', 'departure_terminal']);
export const flightAlert = z.strictObject({
  version: positiveInt,
  createdAt: isoTimestamp,
  changes: z.array(changed).min(1),
  flight: flightStatus,
});
export const flightWatchSettings = flightLeg.extend({
  monitorUntil: isoTimestamp,
  maxChecks: z.number().int().min(2).max(24).default(8),
  sources: z.array(z.enum(flightWatchSources)).min(1).max(2)
    .describe('Omit to use VariFlight, or select one or both providers. Each check can use credits at each selected provider.')
    .optional(),
});
export const flightWatchInput = z.strictObject({ watch: objectRefSchema });
export const flightWatchState = z.enum(['pending', 'monitoring', 'unavailable', 'canceled', 'completed', 'ended']);
const watchReason = z.enum([
  'waiting', 'checked', 'no_match', 'source_unavailable', 'source_changed',
  'check_failed', 'flight_finished', 'check_limit', 'deadline', 'user_canceled',
]);
const nullableLabel = label.nullable();
const authorityId = sha256Digest;
export const bookedFlightWatchRequest = z.strictObject({
  booking: objectRefSchema,
  monitorUntil: isoTimestamp,
  maxChecks: z.number().int().min(2).max(24),
  sources: flightWatchSettings.shape.sources,
});
export const bookedFlightWatchConsent = bookedFlightWatchRequest.extend({
  bookingDigest: authorityId,
  sourceAuthorities: z.strictObject({ VariFlight: authorityId, Flightradar24: authorityId.optional() }),
});
const bookedLeg = z.strictObject({
  booking: objectRefSchema,
  digest: authorityId,
  departure: isoTimestamp,
  arrival: isoTimestamp,
  interestId: z.string().optional(),
});
const liveTracking = z.strictObject({
  provider: z.literal(flightPositionSource),
  state: z.enum(['pending', 'tracked', 'no_match', 'ambiguous', 'source_unavailable', 'source_changed']),
  checkedAt: nullableTimestamp,
}).describe('Latest live match by flight number and airport pair. Scheduled departure dates and operational status come from VariFlight.');
export const flightWatch = z.strictObject({
  id: z.string(),
  name: label,
  settings: flightWatchSettings,
  scheduleId: z.string(),
  sourceAuthority: authorityId.nullable(),
  checks: nonNegativeInt,
  state: flightWatchState,
  reason: watchReason,
  checkedAt: nullableTimestamp,
  nextCheckAt: nullableTimestamp,
  status: flightStatus.nullable(),
  observedAt: nullableTimestamp,
  knownGate: nullableLabel,
  knownTerminal: nullableLabel,
  alert: flightAlert.nullable(),
  alertVersion: nonNegativeInt,
  liveTracking: liveTracking.extend({ authorityId }).nullable().optional(),
  bookedLeg: bookedLeg.optional(),
  trackSeries: geotemporalSeriesRefSchema.optional(),
  altitudeSeries: timeSeriesRefSchema.optional(),
});
export const flightWatchRead = flightWatch.pick({
  state: true, reason: true, checks: true, nextCheckAt: true, checkedAt: true,
  status: true, observedAt: true, alert: true, alertVersion: true,
}).extend({
  watch: objectRefSchema,
  revision: positiveInt,
  monitorUntil: isoTimestamp,
  sources: flightWatchSettings.shape.sources,
  liveTracking: liveTracking.optional(),
});

const actions = [
  {
    name: 'StartFlightWatch', fn: toFunctionName('StartFlightWatch'), input: flightWatchSettings, existing: false,
    description: 'Start bounded updates for one flight and airport pair. Select VariFlight for operational status, Flightradar24 for live aircraft tracking, or both.',
  },
  // Preserve the existing scheduled contract for VariFlight-only watches.
  {
    name: 'CheckFlightWatch', fn: toFunctionName('CheckFlightWatch'), input: flightWatchInput, existing: true,
    description: 'Refresh authorized flight observations through the existing scheduled Worker and record meaningful changes.',
  },
  {
    name: 'RefreshFlightWatch', fn: toFunctionName('RefreshFlightWatch'), input: flightWatchInput, existing: true,
    description: 'Refresh the selected VariFlight and Flightradar24 observations through the original scheduled watch.',
  },
  {
    name: 'CancelFlightWatch', fn: toFunctionName('CancelFlightWatch'), input: flightWatchInput, existing: true,
    description: 'Stop future supplier checks and withdraw any outstanding flight alert.',
  },
] as const;

export const flightDefinition: Pick<OntologyDocument, 'objectTypes' | 'functionTypes' | 'actionTypes' | 'linkTypes'> = {
  objectTypes: [
    defineObject({
      apiName: flightWatchType,
      displayName: 'Flight watch',
      description: 'A user-authorized bounded watch on a selected flight leg with supplier-backed state and versioned changes.',
      schema: flightWatch,
      extraProperties: {
        trackSeries: {
          description: 'Independent geotemporal trajectory series reference (explicit CRS) for live aircraft telemetry.',
          required: false,
          schema: geotemporalSeriesRefJsonSchema,
        },
        altitudeSeries: {
          description: 'Independent numeric time-series reference for aircraft altitude telemetry.',
          required: false,
          schema: timeSeriesRefJsonSchema,
        },
      },
      interfaces: {
        [continuousObservationInterfaceName]: {
          properties: identityMap(['name', 'state', 'scheduleId', 'nextCheckAt', 'checkedAt', 'observedAt']),
          links: {},
          actions: {},
        },
      },
    }),
  ],
  linkTypes: [
    defineLink({
      apiName: 'FliggyFlightBookingWatch',
      description: 'Operational watch authorized for this original ticketed booking and segment',
      from: { type: 'FliggyFlightBooking', name: 'itineraryWatches', cardinality: 'many' },
      to: { type: flightWatchType, name: 'booking', cardinality: 'one' },
    }),
  ],
  functionTypes: [
    {
      apiName: 'prepareBookedFlightWatch',
      description: 'Prepare the exact original Jinghang segment, read budget, monitoring deadline and current supplier authority pins for a later approved operational watch.',
      parameters: jsonSchema(bookedFlightWatchRequest),
      returns: jsonSchema(bookedFlightWatchConsent),
      dependencies: {
        objectTypes: ['FliggyFlightBooking'],
        functions: ['readFliggyFlightBooking', 'readFlightStatus', 'readLiveFlightPosition'],
      },
    },
    {
      apiName: 'startBookedFlightWatch',
      description: 'Start an explicitly approved operational watch for a confirmed ticket on the original Jinghang booking.',
      parameters: jsonSchema(bookedFlightWatchConsent),
      returns: jsonSchema(objectRefSchema),
      edits: true,
      dependencies: {
        objectTypes: ['FliggyFlightBooking', flightWatchType],
        linkTypes: ['FliggyFlightBookingWatch'],
        functions: ['readFliggyFlightBooking', 'readFlightStatus', 'readLiveFlightPosition'],
      },
    },
    {
      apiName: 'readFlightStatus',
      description: 'Read VariFlight operational status for a flight number on a departure-local date. Filter by the IATA airport codes to disambiguate. Each query uses provider credits.',
      parameters: jsonSchema(searchFlight),
      returns: jsonSchema(flightStatusRead),
      source: flightSource,
      dependencies: {},
    },
    ...actions.map(({ fn, input, description }) => ({
      apiName: fn,
      parameters: jsonSchema(input),
      returns: jsonSchema(objectRefSchema),
      description,
      edits: true,
      ...(fn === 'checkFlightWatch' ? { source: flightSource } : {}),
      dependencies: {
        objectTypes: [flightWatchType],
        ...(fn === 'checkFlightWatch' ? { functions: ['readFlightStatus'] } : {}),
        ...(fn === 'refreshFlightWatch' || fn === 'startFlightWatch' ? { functions: ['readFlightStatus', 'readLiveFlightPosition'] } : {}),
      },
    })),
    {
      apiName: 'readFlightWatch',
      description: 'Read authorized flight status, the latest live-tracking check and the versioned alert for a flight watch.',
      parameters: jsonSchema(flightWatchInput),
      returns: jsonSchema(flightWatchRead),
      dependencies: { objectTypes: [flightWatchType] },
    },
  ],
  actionTypes: [
    {
      apiName: 'StartBookedFlightWatch',
      function: 'startBookedFlightWatch',
      description: 'Observe the original ticketed segment under the approved source bindings, deadline and maximum check count.',
      typeClasses: [{ kind: 'observation', name: 'readback' }],
      parameters: jsonSchema(bookedFlightWatchConsent),
      objectParameters: { booking: 'FliggyFlightBooking' },
      submissionCriteria: [],
    },
    ...actions.map(({ name, fn, input, existing, description }) => {
      const objectParameters: Record<string, string> = existing ? { watch: flightWatchType } : {};
      return { apiName: name, function: fn, parameters: jsonSchema(input), description, objectParameters, submissionCriteria: [] };
    }),
  ],
};
