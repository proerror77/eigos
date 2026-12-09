import { Conflict, InvalidInput, digest } from '../../core/identity.js';
import {
  DEFAULT_MIN_BUFFER_AFTER_MINUTES,
  applyTripReplanProposalInput,
  buildMultiLegTripHandoffsInput,
  cancelMultiLegTripInput,
  createMultiLegTripInput,
  exportMultiLegTripIcsInput,
  multiLegTripActions,
  multiLegTripFunctionNames,
  multiLegTripRecordSchema,
  multiLegTripRefInput,
  multiLegTripType,
  simulateMultiLegTripDelayInput,
  tripLegInputSchema,
  upsertTripLegInput,
  type BuildMultiLegTripHandoffsResult,
  type DidiRideEstimateHandoff,
  type ExportMultiLegTripIcsResult,
  type FlyaiFlightSearchHandoff,
  type FlyaiHotelSearchHandoff,
  type MultiLegTripRecord,
  type MultiLegTripStatus,
  type RestaurantBookingHandoff,
  type TripLeg,
  type TripLegHandoff,
  type TripLegHandoffEntry,
  type TripLegInput,
  type TripRemediation,
  type TripReplanProposal,
  type TripWarning,
  type ValidateMultiLegTripResult,
} from '../../ontology/multi-leg-trip.js';
import { toFunctionName } from '../../ontology/primitives.js';
import type { ObjectData, ObjectRef } from '../../ontology/schema.js';
import type { FunctionHandler } from '../../runtime/functions.js';

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const DEFAULT_LATE_CHECKIN_LOCAL = '22:00';
const EARLY_CHECKIN_GAP_MINUTES = 180;
const SAME_CITY_CHECKOUT_GAP_MINUTES = 240;

const ms = (iso: string): number => Date.parse(iso);
const toIso = (epochMs: number): string => new Date(epochMs).toISOString();

function normalizeCity(city: string): string {
  return city
    .trim()
    .toLowerCase()
    .replace(/(?:市|特别行政区|市辖区)$/u, '')
    .replace(/\s+/g, ' ');
}

function legOriginCity(leg: TripLeg): string {
  if (leg.kind === 'flight' || leg.kind === 'transfer') {
    return leg.originCity ?? leg.city;
  }
  return leg.city;
}

function legDestinationCity(leg: TripLeg): string {
  if (leg.kind === 'flight' || leg.kind === 'transfer') {
    return leg.destinationCity ?? leg.city;
  }
  return leg.city;
}

export function assertValidTimeZone(timeZone: string): void {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone });
  } catch {
    throw new InvalidInput(`Invalid IANA time zone: ${timeZone}`);
  }
}

export function localDateInTimeZone(isoTimestamp: string, timeZone: string): string {
  const date = new Date(isoTimestamp);
  if (Number.isNaN(date.getTime())) {
    throw new InvalidInput(`Invalid ISO timestamp: ${isoTimestamp}`);
  }
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const year = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const month = parts.find((p) => p.type === 'month')?.value ?? '01';
  const day = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${year}-${month}-${day}`;
}

export function localTimeInTimeZone(isoTimestamp: string, timeZone: string): string {
  const date = new Date(isoTimestamp);
  if (Number.isNaN(date.getTime())) {
    throw new InvalidInput(`Invalid ISO timestamp: ${isoTimestamp}`);
  }
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const hour = parts.find((p) => p.type === 'hour')?.value ?? '00';
  const minute = parts.find((p) => p.type === 'minute')?.value ?? '00';
  return `${hour}:${minute}`;
}

function renderedWallClockAsUtcMs(epochMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(epochMs));
  const num = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? '0');
  const hour = num('hour') === 24 ? 0 : num('hour');
  return Date.UTC(num('year'), num('month') - 1, num('day'), hour, num('minute'), num('second'));
}

/** Converts a local calendar date (`YYYY-MM-DD`) and time (`HH:MM`) in `timeZone` to UTC epoch ms. */
export function localDateTimeToUtcMs(dateYmd: string, timeHm: string, timeZone: string): number {
  const [yStr, mStr, dStr] = dateYmd.split('-');
  const [hhStr, mmStr] = timeHm.split(':');
  const targetNaive = Date.UTC(Number(yStr), Number(mStr) - 1, Number(dStr), Number(hhStr), Number(mmStr), 0);
  const offset1 = renderedWallClockAsUtcMs(targetNaive, timeZone) - targetNaive;
  const candidate = targetNaive - offset1;
  const offset2 = renderedWallClockAsUtcMs(candidate, timeZone) - candidate;
  return targetNaive - offset2;
}

function daysBetweenIsoDates(startDate: string, endDate: string): number {
  const start = Date.parse(`${startDate}T00:00:00Z`);
  const end = Date.parse(`${endDate}T00:00:00Z`);
  return Math.round((end - start) / DAY_MS);
}

function enumerateNightDates(startDate: string, endDate: string): string[] {
  const nights = daysBetweenIsoDates(startDate, endDate);
  if (nights <= 0) return [];
  const limit = Math.min(nights, 90);
  const start = Date.parse(`${startDate}T00:00:00Z`);
  const out: string[] = [];
  for (let i = 0; i < limit; i++) {
    out.push(new Date(start + i * DAY_MS).toISOString().slice(0, 10));
  }
  return out;
}

export function sortTripLegs(legs: readonly TripLeg[]): TripLeg[] {
  return [...legs].sort((a, b) => {
    const startDiff = ms(a.startAt) - ms(b.startAt);
    if (startDiff !== 0) return startDiff;
    const endDiff = ms(a.endAt) - ms(b.endAt);
    if (endDiff !== 0) return endDiff;
    return a.legId.localeCompare(b.legId);
  });
}

export function normalizeTripLeg(input: TripLegInput): TripLeg {
  const parsed = tripLegInputSchema.parse(input);
  const startMs = ms(parsed.startAt);
  const endMs = ms(parsed.endAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    throw new InvalidInput(`Trip leg '${parsed.legId}' must have endAt strictly after startAt`);
  }
  return {
    legId: parsed.legId,
    kind: parsed.kind,
    title: parsed.title,
    city: parsed.city,
    ...(parsed.originCity !== undefined ? { originCity: parsed.originCity } : {}),
    ...(parsed.destinationCity !== undefined ? { destinationCity: parsed.destinationCity } : {}),
    startAt: toIso(startMs),
    endAt: toIso(endMs),
    minBufferAfterMinutes: parsed.minBufferAfterMinutes ?? DEFAULT_MIN_BUFFER_AFTER_MINUTES[parsed.kind],
    bookingStatus: parsed.bookingStatus ?? 'planned',
    ...(parsed.externalRef !== undefined ? { externalRef: parsed.externalRef } : {}),
    ...(parsed.handoff !== undefined ? { handoff: parsed.handoff } : {}),
  };
}

export function normalizeTripLegs(inputs: readonly TripLegInput[]): TripLeg[] {
  const seen = new Set<string>();
  const normalized: TripLeg[] = [];
  for (const input of inputs) {
    const leg = normalizeTripLeg(input);
    if (seen.has(leg.legId)) {
      throw new InvalidInput(`Duplicate legId '${leg.legId}' in MultiLegTrip`);
    }
    seen.add(leg.legId);
    normalized.push(leg);
  }
  return sortTripLegs(normalized);
}

export interface TripAnalysis {
  valid: boolean;
  errorCount: number;
  warningCount: number;
  infoCount: number;
  legCount: number;
  activeLegCount: number;
  citiesVisited: string[];
  warnings: TripWarning[];
}

function resolveHotelLatestCheckInMs(
  hotel: TripLeg,
  homeTimeZone: string,
  lateCheckInThresholdLocal = DEFAULT_LATE_CHECKIN_LOCAL,
): number {
  if (hotel.externalRef?.latestCheckInAt) {
    return ms(hotel.externalRef.latestCheckInAt);
  }
  const checkInDate = localDateInTimeZone(hotel.startAt, homeTimeZone);
  return localDateTimeToUtcMs(checkInDate, lateCheckInThresholdLocal, homeTimeZone);
}

/**
 * Pure deterministic multi-leg timeline continuity and conflict validator.
 * - Detects overlapping non-hotel legs (while allowing hotel stays to wrap daytime events).
 * - Detects overlapping hotel stays.
 * - Detects insufficient post-flight recovery buffer and inter-leg buffer tightness.
 * - Detects city continuity mismatches across both non-hotel and hotel legs.
 * - Detects overnight lodging gaps, long hotel check-in/check-out wait gaps, and late check-in risks.
 */
export function analyzeMultiLegTrip(
  trip: Pick<MultiLegTripRecord, 'homeTimeZone' | 'startDate' | 'endDate' | 'legs'>,
  options?: { lateCheckInThresholdLocal?: string },
): TripAnalysis {
  assertValidTimeZone(trip.homeTimeZone);
  const lateThreshold = options?.lateCheckInThresholdLocal ?? DEFAULT_LATE_CHECKIN_LOCAL;
  const warnings: TripWarning[] = [];
  const ordered = sortTripLegs(trip.legs);
  const activeLegs = ordered.filter((leg) => leg.bookingStatus !== 'canceled');
  const nonHotelLegs = activeLegs.filter((leg) => leg.kind !== 'hotel');
  const hotelLegs = activeLegs.filter((leg) => leg.kind === 'hotel');

  // 1. Window validity & trip calendar date bounds
  for (const leg of activeLegs) {
    const startMs = ms(leg.startAt);
    const endMs = ms(leg.endAt);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
      warnings.push({
        code: 'invalid_leg_window',
        severity: 'error',
        legIds: [leg.legId],
        message: `Leg '${leg.title}' (${leg.legId}) has an invalid time window (${leg.startAt} .. ${leg.endAt}).`,
        suggestedAction: 'Set endAt strictly after startAt.',
      });
      continue;
    }
    const legStartDate = localDateInTimeZone(leg.startAt, trip.homeTimeZone);
    const legEndDate = localDateInTimeZone(leg.endAt, trip.homeTimeZone);
    if (legStartDate < trip.startDate || legEndDate > trip.endDate) {
      warnings.push({
        code: 'leg_outside_trip_dates',
        severity: 'warning',
        legIds: [leg.legId],
        message: `Leg '${leg.title}' (${legStartDate}..${legEndDate}) extends outside trip dates ${trip.startDate}..${trip.endDate}.`,
        suggestedAction: 'Adjust the trip date range or move the leg inside the trip dates.',
      });
    }
  }

  // 2. Overlapping non-hotel legs (hotel spans intentionally wrap daytime activities/dinners/transfers)
  for (let i = 0; i < nonHotelLegs.length; i++) {
    const a = nonHotelLegs[i]!;
    const aEnd = ms(a.endAt);
    for (let j = i + 1; j < nonHotelLegs.length; j++) {
      const b = nonHotelLegs[j]!;
      const bStart = ms(b.startAt);
      if (bStart >= aEnd) break;
      const overlapMinutes = Math.max(1, Math.round((Math.min(aEnd, ms(b.endAt)) - bStart) / MINUTE_MS));
      warnings.push({
        code: 'leg_overlap',
        severity: 'error',
        legIds: [a.legId, b.legId],
        message: `Leg '${a.title}' (${a.kind}) overlaps with '${b.title}' (${b.kind}) by ${overlapMinutes} min.`,
        suggestedAction: `Shift '${b.legId}' to start at or after ${toIso(aEnd + a.minBufferAfterMinutes * MINUTE_MS)}.`,
      });
    }
  }

  // 3. Overlapping hotel stays
  for (let i = 0; i < hotelLegs.length - 1; i++) {
    const a = hotelLegs[i]!;
    const b = hotelLegs[i + 1]!;
    if (ms(b.startAt) < ms(a.endAt)) {
      const overlapMinutes = Math.max(1, Math.round((ms(a.endAt) - ms(b.startAt)) / MINUTE_MS));
      warnings.push({
        code: 'hotel_stay_overlap',
        severity: 'warning',
        legIds: [a.legId, b.legId],
        message: `Hotel stay '${a.title}' overlaps with '${b.title}' by ${overlapMinutes} min.`,
        suggestedAction: 'Confirm whether double-booked hotel nights are intentional.',
      });
    }
  }

  // 4. Post-flight recovery buffer & consecutive non-hotel leg buffer
  for (let i = 0; i < nonHotelLegs.length - 1; i++) {
    const prev = nonHotelLegs[i]!;
    const next = nonHotelLegs[i + 1]!;
    const prevEnd = ms(prev.endAt);
    const nextStart = ms(next.startAt);
    if (nextStart < prevEnd) continue; // Already reported as leg_overlap
    const gapMinutes = Math.floor((nextStart - prevEnd) / MINUTE_MS);
    const required = prev.minBufferAfterMinutes;
    if (gapMinutes < required) {
      const shortfall = required - gapMinutes;
      if (prev.kind === 'flight') {
        warnings.push({
          code: 'insufficient_post_flight_buffer',
          severity: 'error',
          legIds: [prev.legId, next.legId],
          message: `Only ${gapMinutes} min between flight '${prev.title}' arrival and '${next.title}' (requires at least ${required} min for deplane/baggage).`,
          suggestedAction: `Shift '${next.legId}' later by at least ${shortfall} min.`,
        });
      } else if (required > 0) {
        warnings.push({
          code: 'insufficient_buffer',
          severity: 'warning',
          legIds: [prev.legId, next.legId],
          message: `Only ${gapMinutes} min buffer between '${prev.title}' and '${next.title}' (recommended ${required} min).`,
          suggestedAction: `Add at least ${shortfall} min buffer before '${next.legId}'.`,
        });
      }
    }
  }

  // 5. City continuity across non-hotel legs and hotel check-in cities
  for (let i = 0; i < nonHotelLegs.length - 1; i++) {
    const prev = nonHotelLegs[i]!;
    const next = nonHotelLegs[i + 1]!;
    const prevDest = legDestinationCity(prev);
    const nextOrig = legOriginCity(next);
    if (normalizeCity(prevDest) !== normalizeCity(nextOrig)) {
      warnings.push({
        code: 'city_continuity_mismatch',
        severity: 'error',
        legIds: [prev.legId, next.legId],
        message: `City continuity mismatch: '${prev.title}' ends in ${prevDest} but '${next.title}' starts in ${nextOrig} without an inter-city leg.`,
        suggestedAction: `Add a flight or inter-city transfer from ${prevDest} to ${nextOrig}.`,
      });
    }
  }

  for (const hotel of hotelLegs) {
    const hotelStartMs = ms(hotel.startAt);
    const hotelEndMs = ms(hotel.endAt);
    const checkInDate = localDateInTimeZone(hotel.startAt, trip.homeTimeZone);
    const sameDayInterCityLegs = nonHotelLegs.filter(
      (leg) =>
        normalizeCity(legOriginCity(leg)) !== normalizeCity(legDestinationCity(leg)) &&
        ms(leg.startAt) < hotelEndMs &&
        localDateInTimeZone(leg.endAt, trip.homeTimeZone) === checkInDate,
    );
    const latestArrivalLeg = sameDayInterCityLegs[sameDayInterCityLegs.length - 1];
    if (latestArrivalLeg) {
      const arrivedCity = legDestinationCity(latestArrivalLeg);
      if (normalizeCity(arrivedCity) !== normalizeCity(hotel.city)) {
        warnings.push({
          code: 'city_continuity_mismatch',
          severity: 'error',
          legIds: [latestArrivalLeg.legId, hotel.legId],
          message: `City continuity mismatch: traveler arrives in ${arrivedCity} via '${latestArrivalLeg.title}' but hotel '${hotel.title}' is in ${hotel.city} without an inter-city leg.`,
          suggestedAction: `Add a flight or inter-city transfer from ${arrivedCity} to ${hotel.city} before check-in.`,
        });
      }
      continue;
    }

    let priorNonHotel: TripLeg | undefined;
    for (const candidate of nonHotelLegs) {
      if (ms(candidate.startAt) <= hotelStartMs) {
        priorNonHotel = candidate;
      } else {
        break;
      }
    }
    if (priorNonHotel) {
      const expectedCity = legDestinationCity(priorNonHotel);
      if (normalizeCity(expectedCity) !== normalizeCity(hotel.city)) {
        warnings.push({
          code: 'city_continuity_mismatch',
          severity: 'error',
          legIds: [priorNonHotel.legId, hotel.legId],
          message: `City continuity mismatch: traveler arrives in ${expectedCity} via '${priorNonHotel.title}' but hotel '${hotel.title}' is in ${hotel.city} without an inter-city leg.`,
          suggestedAction: `Add a flight or inter-city transfer from ${expectedCity} to ${hotel.city} before check-in.`,
        });
      }
    } else {
      const firstDuring = nonHotelLegs.find((leg) => ms(leg.startAt) >= hotelStartMs && ms(leg.startAt) < hotelEndMs);
      if (firstDuring) {
        const firstOrig = legOriginCity(firstDuring);
        const firstDest = legDestinationCity(firstDuring);
        const arrivesAtHotelCity =
          normalizeCity(firstOrig) !== normalizeCity(firstDest) &&
          normalizeCity(firstDest) === normalizeCity(hotel.city);
        if (!arrivesAtHotelCity && normalizeCity(firstOrig) !== normalizeCity(hotel.city)) {
          warnings.push({
            code: 'city_continuity_mismatch',
            severity: 'error',
            legIds: [hotel.legId, firstDuring.legId],
            message: `City continuity mismatch: hotel '${hotel.title}' is in ${hotel.city} but '${firstDuring.title}' starts in ${firstOrig} without an inter-city leg.`,
            suggestedAction: `Add a flight or inter-city transfer from ${hotel.city} to ${firstOrig}.`,
          });
        }
      }
    }
  }

  // 6. Hotel overnight coverage gaps
  const nights = enumerateNightDates(trip.startDate, trip.endDate);
  if (nights.length > 0 && activeLegs.length > 0) {
    for (const nightDate of nights) {
      const coveredByHotel = hotelLegs.some((hotel) => {
        const checkIn = localDateInTimeZone(hotel.startAt, trip.homeTimeZone);
        const checkOut = localDateInTimeZone(hotel.endAt, trip.homeTimeZone);
        return checkIn <= nightDate && checkOut > nightDate;
      });
      if (coveredByHotel) continue;
      const coveredByOvernightFlight = nonHotelLegs.some((leg) => {
        if (leg.kind !== 'flight') return false;
        const dep = localDateInTimeZone(leg.startAt, trip.homeTimeZone);
        const arr = localDateInTimeZone(leg.endAt, trip.homeTimeZone);
        return dep <= nightDate && arr > nightDate;
      });
      if (coveredByOvernightFlight) continue;
      const referenceLeg = activeLegs.find((leg) => localDateInTimeZone(leg.startAt, trip.homeTimeZone) >= nightDate) ?? activeLegs[0]!;
      warnings.push({
        code: 'hotel_overnight_gap',
        severity: 'warning',
        legIds: [referenceLeg.legId],
        message: `No hotel stay or overnight flight covers the night of ${nightDate}.`,
        suggestedAction: `Add a hotel leg covering check-in on ${nightDate}.`,
      });
    }
  }

  // 7. Hotel early check-in wait gaps, same-city checkout gaps, and late check-in risks
  for (const hotel of hotelLegs) {
    const checkInDate = localDateInTimeZone(hotel.startAt, trip.homeTimeZone);
    const hotelStartMs = ms(hotel.startAt);
    const latestCheckInMs = resolveHotelLatestCheckInMs(hotel, trip.homeTimeZone, lateThreshold);
    const sameCitySameDayArrivals = nonHotelLegs.filter(
      (leg) =>
        (leg.kind === 'transfer' || leg.kind === 'flight') &&
        normalizeCity(legDestinationCity(leg)) === normalizeCity(hotel.city) &&
        localDateInTimeZone(leg.endAt, trip.homeTimeZone) === checkInDate,
    );

    if (sameCitySameDayArrivals.length > 0) {
      // Earliest arrival into city (preferring an airport transfer immediately after flight)
      const firstFlight = sameCitySameDayArrivals.find((leg) => leg.kind === 'flight');
      const transferAfterFlight = firstFlight
        ? sameCitySameDayArrivals.find((leg) => leg.kind === 'transfer' && ms(leg.startAt) >= ms(firstFlight.endAt))
        : sameCitySameDayArrivals.find((leg) => leg.kind === 'transfer');
      const hotelArrivalLeg = transferAfterFlight ?? firstFlight ?? sameCitySameDayArrivals[0]!;
      const estimatedArrivalMs =
        hotelArrivalLeg.kind === 'flight'
          ? ms(hotelArrivalLeg.endAt) + hotelArrivalLeg.minBufferAfterMinutes * MINUTE_MS
          : ms(hotelArrivalLeg.endAt);

      if (estimatedArrivalMs > latestCheckInMs) {
        const lateMinutes = Math.round((estimatedArrivalMs - latestCheckInMs) / MINUTE_MS);
        warnings.push({
          code: 'hotel_late_checkin_risk',
          severity: 'warning',
          legIds: [hotelArrivalLeg.legId, hotel.legId],
          message: `Estimated arrival at '${hotel.title}' (${toIso(estimatedArrivalMs)}) is ${lateMinutes} min past the check-in threshold (${toIso(latestCheckInMs)}).`,
          suggestedAction: 'Notify the hotel front desk in advance to hold the room for late check-in.',
        });
      }

      const waitMinutes = Math.floor((hotelStartMs - ms(hotelArrivalLeg.endAt)) / MINUTE_MS);
      const hasInterveningLeg = nonHotelLegs.some(
        (leg) => ms(leg.startAt) >= ms(hotelArrivalLeg.endAt) && ms(leg.endAt) <= hotelStartMs,
      );
      if (waitMinutes > EARLY_CHECKIN_GAP_MINUTES && !hasInterveningLeg) {
        warnings.push({
          code: 'hotel_checkin_gap',
          severity: 'warning',
          legIds: [hotelArrivalLeg.legId, hotel.legId],
          message: `Arrival via '${hotelArrivalLeg.title}' leaves a ${waitMinutes} min wait before '${hotel.title}' check-in opens.`,
          suggestedAction: 'Request early check-in, arrange luggage storage, or schedule an interim activity.',
        });
      }
    }
  }

  for (let i = 0; i < hotelLegs.length - 1; i++) {
    const prev = hotelLegs[i]!;
    const next = hotelLegs[i + 1]!;
    if (normalizeCity(prev.city) !== normalizeCity(next.city)) continue;
    const prevOutDate = localDateInTimeZone(prev.endAt, trip.homeTimeZone);
    const nextInDate = localDateInTimeZone(next.startAt, trip.homeTimeZone);
    if (prevOutDate !== nextInDate) continue;
    const gapMinutes = Math.floor((ms(next.startAt) - ms(prev.endAt)) / MINUTE_MS);
    const hasInterveningLeg = nonHotelLegs.some(
      (leg) => ms(leg.startAt) >= ms(prev.endAt) && ms(leg.endAt) <= ms(next.startAt),
    );
    if (gapMinutes > SAME_CITY_CHECKOUT_GAP_MINUTES && !hasInterveningLeg) {
      warnings.push({
        code: 'hotel_checkout_gap',
        severity: 'warning',
        legIds: [prev.legId, next.legId],
        message: `${gapMinutes} min gap between checkout from '${prev.title}' and check-in at '${next.title}' in ${prev.city}.`,
        suggestedAction: 'Request late checkout or arrange luggage drop-off between hotels.',
      });
    }
  }

  // Ordered deduplicated list of visited cities
  const citiesVisited: string[] = [];
  const seenCities = new Set<string>();
  const addCity = (city: string) => {
    const key = normalizeCity(city);
    if (!seenCities.has(key)) {
      seenCities.add(key);
      citiesVisited.push(city);
    }
  };
  for (const leg of nonHotelLegs) {
    addCity(legOriginCity(leg));
    addCity(legDestinationCity(leg));
  }
  for (const hotel of hotelLegs) {
    addCity(hotel.city);
  }

  const errorCount = warnings.filter((w) => w.severity === 'error').length;
  const warningCount = warnings.filter((w) => w.severity === 'warning').length;
  const infoCount = warnings.filter((w) => w.severity === 'info').length;

  return {
    valid: errorCount === 0,
    errorCount,
    warningCount,
    infoCount,
    legCount: ordered.length,
    activeLegCount: activeLegs.length,
    citiesVisited,
    warnings,
  };
}

// Route 1 structured handoff generators
export function buildFlightSearchHandoff(leg: TripLeg, homeTimeZone: string): FlyaiFlightSearchHandoff {
  const origin = leg.externalRef?.departureAirport ?? leg.originCity ?? leg.city;
  const destination = leg.externalRef?.arrivalAirport ?? leg.destinationCity ?? leg.city;
  const departureDate = localDateInTimeZone(leg.startAt, homeTimeZone);
  const query = new URLSearchParams({ from: origin, to: destination, depDate: departureDate });
  return {
    kind: 'flyai_flight_search',
    action: 'SearchFliggyFlights',
    function: 'readFliggyFlights',
    params: {
      origin,
      destination,
      departureDate,
      limit: 5,
    },
    searchUrl: `https://www.fliggy.com/flight/?${query.toString()}`,
  };
}

export function buildHotelSearchHandoff(leg: TripLeg, homeTimeZone: string): FlyaiHotelSearchHandoff {
  const checkIn = localDateInTimeZone(leg.startAt, homeTimeZone);
  const checkOut = localDateInTimeZone(leg.endAt, homeTimeZone);
  const nights = Math.max(1, Math.min(28, daysBetweenIsoDates(checkIn, checkOut)));
  const place = leg.externalRef?.hotelName ? `${leg.externalRef.hotelName} ${leg.city}` : leg.city;
  const query = new URLSearchParams({ cityName: leg.city, keywords: place, checkIn, checkOut });
  return {
    kind: 'flyai_hotel_search',
    action: 'SearchFliggyHotels',
    function: 'readFliggyHotels',
    params: {
      place,
      checkIn,
      nights,
      adults: 1,
      currency: 'CNY',
      limit: 5,
    },
    searchUrl: `https://hotel.fliggy.com/hotel_list3.htm?${query.toString()}`,
  };
}

export function buildTransferRideHandoff(leg: TripLeg): DidiRideEstimateHandoff {
  const city = leg.originCity ?? leg.city;
  const origin = leg.externalRef?.originPlace ?? leg.originCity ?? leg.city;
  const destination = leg.externalRef?.destinationPlace ?? leg.destinationCity ?? leg.title;
  return {
    kind: 'didi_ride_estimate',
    action: 'EstimateRide',
    function: 'readRideEstimates',
    params: {
      city,
      origin,
      destination,
      pickupAt: leg.startAt,
      targetArrivalAt: leg.endAt,
    },
  };
}

export function buildDinnerHandoff(leg: TripLeg, homeTimeZone: string): RestaurantBookingHandoff {
  return {
    kind: 'restaurant_booking_handoff',
    action: 'FindRestaurants',
    function: 'readRestaurantSearch',
    params: {
      city: leg.city,
      venueName: leg.externalRef?.venueName ?? leg.title,
      date: localDateInTimeZone(leg.startAt, homeTimeZone),
      time: localTimeInTimeZone(leg.startAt, homeTimeZone),
      ...(leg.externalRef?.coordinationSessionId
        ? { coordinationSessionId: leg.externalRef.coordinationSessionId }
        : {}),
    },
  };
}

function updateTransferHandoffTimes(leg: TripLeg, pickupAt: string, targetArrivalAt: string): DidiRideEstimateHandoff {
  if (leg.handoff?.kind === 'didi_ride_estimate') {
    return {
      ...leg.handoff,
      params: {
        ...leg.handoff.params,
        pickupAt,
        targetArrivalAt,
      },
    };
  }
  return buildTransferRideHandoff({ ...leg, startAt: pickupAt, endAt: targetArrivalAt });
}

export interface SimulateTripLegShiftInput {
  trip: Pick<MultiLegTripRecord, 'id' | 'homeTimeZone' | 'startDate' | 'endDate' | 'legs'>;
  legId: string;
  newStartAt?: string;
  newEndAt?: string;
  canceled?: boolean;
  reason: string;
  lateCheckInThresholdLocal?: string;
}

/**
 * Pure deterministic cascading delay / cancellation simulator.
 * Computes every downstream leg impacted across the multi-day timeline,
 * produces concrete per-leg remediation actions, and binds the proposal to a canonical SHA-256 `termsDigest`.
 */
export function simulateTripLegShift(input: SimulateTripLegShiftInput): TripReplanProposal {
  assertValidTimeZone(input.trip.homeTimeZone);
  const lateThreshold = input.lateCheckInThresholdLocal ?? DEFAULT_LATE_CHECKIN_LOCAL;
  const ordered = sortTripLegs(input.trip.legs);
  const targetIndex = ordered.findIndex((leg) => leg.legId === input.legId);
  if (targetIndex < 0) {
    throw new InvalidInput(`Trip leg '${input.legId}' not found in MultiLegTrip '${input.trip.id}'`);
  }
  const target = ordered[targetIndex]!;
  if (target.bookingStatus === 'canceled') {
    throw new Conflict(`Trip leg '${target.legId}' is already canceled`);
  }

  const isCanceled = input.canceled === true;
  if (!isCanceled && !input.newStartAt && !input.newEndAt) {
    throw new InvalidInput('Provide newStartAt/newEndAt for a shift simulation, or set canceled=true');
  }

  const origStartMs = ms(target.startAt);
  const origEndMs = ms(target.endAt);
  const origDurationMs = origEndMs - origStartMs;

  let nextStartMs = origStartMs;
  let nextEndMs = origEndMs;
  if (!isCanceled) {
    if (input.newStartAt && input.newEndAt) {
      nextStartMs = ms(input.newStartAt);
      nextEndMs = ms(input.newEndAt);
    } else if (input.newStartAt) {
      nextStartMs = ms(input.newStartAt);
      nextEndMs = nextStartMs + origDurationMs;
    } else if (input.newEndAt) {
      nextEndMs = ms(input.newEndAt);
      nextStartMs = origStartMs + (nextEndMs - origEndMs);
    }
    if (!Number.isFinite(nextStartMs) || !Number.isFinite(nextEndMs) || nextEndMs <= nextStartMs) {
      throw new InvalidInput('Simulated newEndAt must be strictly after newStartAt');
    }
  }

  const deltaMinutes = isCanceled ? 0 : Math.round((nextEndMs - origEndMs) / MINUTE_MS);
  const warningsBefore = analyzeMultiLegTrip(input.trip, { lateCheckInThresholdLocal: lateThreshold }).warnings;

  const updatedById = new Map<string, TripLeg>(ordered.map((leg) => [leg.legId, structuredClone(leg)]));
  const remediations: TripRemediation[] = [];
  const impactedLegIds: string[] = [];
  const markImpacted = (id: string) => {
    if (!impactedLegIds.includes(id)) impactedLegIds.push(id);
  };

  const targetDestinationCity = legDestinationCity(target);
  const targetDateLocal = localDateInTimeZone(isCanceled ? target.endAt : toIso(nextEndMs), input.trip.homeTimeZone);

  if (isCanceled) {
    const canceledTarget: TripLeg = {
      ...target,
      bookingStatus: 'canceled',
      ...(target.kind === 'flight'
        ? { handoff: buildFlightSearchHandoff(target, input.trip.homeTimeZone) }
        : target.kind === 'hotel'
          ? { handoff: buildHotelSearchHandoff(target, input.trip.homeTimeZone) }
          : {}),
    };
    updatedById.set(target.legId, canceledTarget);
    markImpacted(target.legId);

    if (target.kind === 'flight') {
      const flightHandoff = buildFlightSearchHandoff(target, input.trip.homeTimeZone);
      remediations.push({
        legId: target.legId,
        legKind: target.kind,
        action: 'rebook_flight_handoff',
        summary: `Flight '${target.title}' canceled (${input.reason}); prepare Route 1 FlyAI flight search handoff for ${flightHandoff.params.origin} -> ${flightHandoff.params.destination}.`,
        previousStartAt: target.startAt,
        previousEndAt: target.endAt,
        proposedStartAt: target.startAt,
        proposedEndAt: target.endAt,
        minutesShifted: 0,
        handoff: flightHandoff,
      });

      // Downstream same-day legs in the destination city depend on the canceled flight
      for (const leg of ordered) {
        if (leg.legId === target.legId || leg.bookingStatus === 'canceled') continue;
        const legDate = localDateInTimeZone(leg.startAt, input.trip.homeTimeZone);
        if (legDate !== targetDateLocal) continue;
        if (normalizeCity(legOriginCity(leg)) !== normalizeCity(targetDestinationCity)) continue;

        if (leg.kind === 'transfer' && ms(leg.startAt) >= origEndMs) {
          const updatedTransfer: TripLeg = {
            ...leg,
            bookingStatus: 'planned',
            handoff: updateTransferHandoffTimes(leg, leg.startAt, leg.endAt),
          };
          updatedById.set(leg.legId, updatedTransfer);
          markImpacted(leg.legId);
          remediations.push({
            legId: leg.legId,
            legKind: leg.kind,
            action: 'shift_transfer',
            summary: `Hold airport transfer '${leg.title}' pending replacement flight arrival in ${targetDestinationCity}.`,
            previousStartAt: leg.startAt,
            previousEndAt: leg.endAt,
            proposedStartAt: leg.startAt,
            proposedEndAt: leg.endAt,
            minutesShifted: 0,
            handoff: updatedTransfer.handoff,
          });
        } else if (leg.kind === 'hotel') {
          const latestCheckInMs = resolveHotelLatestCheckInMs(leg, input.trip.homeTimeZone, lateThreshold);
          markImpacted(leg.legId);
          remediations.push({
            legId: leg.legId,
            legKind: leg.kind,
            action: 'notify_hotel_late_checkin',
            summary: `Notify '${leg.title}' of inbound flight cancellation (${input.reason}) so the reservation is held past ${toIso(latestCheckInMs)}.`,
            previousStartAt: leg.startAt,
            previousEndAt: leg.endAt,
            proposedStartAt: leg.startAt,
            proposedEndAt: leg.endAt,
            minutesShifted: 0,
            latestCheckInAt: toIso(latestCheckInMs),
          });
        } else if (leg.kind === 'dinner' && ms(leg.startAt) >= origEndMs) {
          const updatedDinner: TripLeg = {
            ...leg,
            bookingStatus: 'planned',
            handoff: buildDinnerHandoff(leg, input.trip.homeTimeZone),
          };
          updatedById.set(leg.legId, updatedDinner);
          markImpacted(leg.legId);
          remediations.push({
            legId: leg.legId,
            legKind: leg.kind,
            action: 'reschedule_dinner',
            summary: `Reschedule or hold '${leg.title}' pending rebooked flight arrival in ${targetDestinationCity}.`,
            previousStartAt: leg.startAt,
            previousEndAt: leg.endAt,
            proposedStartAt: leg.startAt,
            proposedEndAt: leg.endAt,
            minutesShifted: 0,
            handoff: updatedDinner.handoff,
          });
        }
      }
    } else if (target.kind === 'hotel') {
      const hotelHandoff = buildHotelSearchHandoff(target, input.trip.homeTimeZone);
      remediations.push({
        legId: target.legId,
        legKind: target.kind,
        action: 'rebook_hotel_handoff',
        summary: `Hotel '${target.title}' canceled (${input.reason}); prepare Route 1 FlyAI hotel search handoff for ${hotelHandoff.params.place}.`,
        previousStartAt: target.startAt,
        previousEndAt: target.endAt,
        proposedStartAt: target.startAt,
        proposedEndAt: target.endAt,
        minutesShifted: 0,
        handoff: hotelHandoff,
      });
    }
  } else {
    // Shift / delay propagation
    const shiftedStartIso = toIso(nextStartMs);
    const shiftedEndIso = toIso(nextEndMs);
    const isDelayed = nextEndMs > origEndMs;

    const updatedTarget: TripLeg = {
      ...target,
      startAt: shiftedStartIso,
      endAt: shiftedEndIso,
      bookingStatus: isDelayed ? 'delayed' : target.bookingStatus,
      ...(target.kind === 'transfer'
        ? { handoff: updateTransferHandoffTimes(target, shiftedStartIso, shiftedEndIso) }
        : {}),
    };
    updatedById.set(target.legId, updatedTarget);
    markImpacted(target.legId);

    if (target.kind === 'flight' && deltaMinutes >= 180) {
      const flightHandoff = buildFlightSearchHandoff(updatedTarget, input.trip.homeTimeZone);
      remediations.push({
        legId: target.legId,
        legKind: target.kind,
        action: 'rebook_flight_handoff',
        summary: `Flight '${target.title}' delayed by +${deltaMinutes} min (${input.reason}); consider alternative Route 1 FlyAI flight search handoff.`,
        previousStartAt: target.startAt,
        previousEndAt: target.endAt,
        proposedStartAt: shiftedStartIso,
        proposedEndAt: shiftedEndIso,
        minutesShifted: deltaMinutes,
        handoff: flightHandoff,
      });
    }

    let frontierEndMs = nextEndMs;
    let frontierReadyMs = nextEndMs + updatedTarget.minBufferAfterMinutes * MINUTE_MS;
    let estimatedHotelArrivalMs = target.kind === 'flight' ? frontierReadyMs : nextEndMs;
    const hotelArrivalDateLocal = localDateInTimeZone(toIso(estimatedHotelArrivalMs), input.trip.homeTimeZone);

    // Downstream active non-hotel legs after target's original start
    const downstreamNonHotel = ordered.filter(
      (leg) =>
        leg.legId !== target.legId &&
        leg.bookingStatus !== 'canceled' &&
        leg.kind !== 'hotel' &&
        ms(leg.startAt) >= origStartMs,
    );

    let firstDestinationTransferHandled = false;
    for (const leg of downstreamNonHotel) {
      const legStartMs = ms(leg.startAt);
      const legEndMs = ms(leg.endAt);
      const legDurationMs = legEndMs - legStartMs;

      if (legStartMs < frontierReadyMs) {
        const proposedStartMs = frontierReadyMs;
        const proposedEndMs = proposedStartMs + legDurationMs;
        const proposedStartAt = toIso(proposedStartMs);
        const proposedEndAt = toIso(proposedEndMs);
        const shiftMin = Math.round((proposedStartMs - legStartMs) / MINUTE_MS);

        markImpacted(leg.legId);

        if (leg.kind === 'transfer') {
          const updatedHandoff = updateTransferHandoffTimes(leg, proposedStartAt, proposedEndAt);
          updatedById.set(leg.legId, {
            ...leg,
            startAt: proposedStartAt,
            endAt: proposedEndAt,
            bookingStatus: 'handoff_ready',
            handoff: updatedHandoff,
          });
          remediations.push({
            legId: leg.legId,
            legKind: leg.kind,
            action: 'shift_transfer',
            summary: `Shift ground transfer '${leg.title}' by +${shiftMin} min to ${proposedStartAt}..${proposedEndAt} after '${target.title}' delay.`,
            previousStartAt: leg.startAt,
            previousEndAt: leg.endAt,
            proposedStartAt,
            proposedEndAt,
            minutesShifted: shiftMin,
            handoff: updatedHandoff,
          });
          if (
            !firstDestinationTransferHandled &&
            normalizeCity(legDestinationCity(leg)) === normalizeCity(targetDestinationCity) &&
            localDateInTimeZone(proposedEndAt, input.trip.homeTimeZone) === hotelArrivalDateLocal
          ) {
            estimatedHotelArrivalMs = proposedEndMs;
            firstDestinationTransferHandled = true;
          }
        } else if (leg.kind === 'dinner') {
          const dinnerHandoff = buildDinnerHandoff(
            { ...leg, startAt: proposedStartAt, endAt: proposedEndAt },
            input.trip.homeTimeZone,
          );
          updatedById.set(leg.legId, {
            ...leg,
            startAt: proposedStartAt,
            endAt: proposedEndAt,
            bookingStatus: 'planned',
            handoff: dinnerHandoff,
          });
          remediations.push({
            legId: leg.legId,
            legKind: leg.kind,
            action: 'reschedule_dinner',
            summary: `Reschedule dinner '${leg.title}' by +${shiftMin} min to ${proposedStartAt}..${proposedEndAt}${leg.externalRef?.coordinationSessionId ? ` (re-confirm Peer A2A session ${leg.externalRef.coordinationSessionId})` : ''}.`,
            previousStartAt: leg.startAt,
            previousEndAt: leg.endAt,
            proposedStartAt,
            proposedEndAt,
            minutesShifted: shiftMin,
            handoff: dinnerHandoff,
          });
        } else if (leg.kind === 'flight') {
          const rebookedLeg: TripLeg = {
            ...leg,
            startAt: proposedStartAt,
            endAt: proposedEndAt,
            bookingStatus: 'handoff_ready',
          };
          const flightHandoff = buildFlightSearchHandoff(rebookedLeg, input.trip.homeTimeZone);
          updatedById.set(leg.legId, { ...rebookedLeg, handoff: flightHandoff });
          remediations.push({
            legId: leg.legId,
            legKind: leg.kind,
            action: 'rebook_flight_handoff',
            summary: `Downstream flight '${leg.title}' conflicts with delayed arrival; rebook via Route 1 FlyAI flight search handoff at or after ${proposedStartAt}.`,
            previousStartAt: leg.startAt,
            previousEndAt: leg.endAt,
            proposedStartAt,
            proposedEndAt,
            minutesShifted: shiftMin,
            handoff: flightHandoff,
          });
        } else {
          updatedById.set(leg.legId, {
            ...leg,
            startAt: proposedStartAt,
            endAt: proposedEndAt,
          });
          remediations.push({
            legId: leg.legId,
            legKind: leg.kind,
            action: 'shift_activity',
            summary: `Shift activity '${leg.title}' by +${shiftMin} min to ${proposedStartAt}..${proposedEndAt}.`,
            previousStartAt: leg.startAt,
            previousEndAt: leg.endAt,
            proposedStartAt,
            proposedEndAt,
            minutesShifted: shiftMin,
          });
        }

        frontierEndMs = proposedEndMs;
        frontierReadyMs = proposedEndMs + leg.minBufferAfterMinutes * MINUTE_MS;
      } else {
        // Non-impacted downstream leg breaks the continuous cascade chain
        if (legEndMs > frontierEndMs) {
          frontierEndMs = legEndMs;
          frontierReadyMs = legEndMs + leg.minBufferAfterMinutes * MINUTE_MS;
        }
      }
    }

    // Check hotel late check-in threshold impact in the arrival city on the check-in day
    const activeHotels = ordered.filter((leg) => leg.kind === 'hotel' && leg.bookingStatus !== 'canceled');
    for (const hotel of activeHotels) {
      if (normalizeCity(hotel.city) !== normalizeCity(targetDestinationCity)) continue;
      const checkInDate = localDateInTimeZone(hotel.startAt, input.trip.homeTimeZone);
      if (checkInDate !== targetDateLocal && checkInDate !== hotelArrivalDateLocal) continue;
      if (ms(hotel.endAt) <= estimatedHotelArrivalMs) continue;

      const latestCheckInMs = resolveHotelLatestCheckInMs(hotel, input.trip.homeTimeZone, lateThreshold);
      if (estimatedHotelArrivalMs > latestCheckInMs) {
        const lateMinutes = Math.round((estimatedHotelArrivalMs - latestCheckInMs) / MINUTE_MS);
        markImpacted(hotel.legId);
        remediations.push({
          legId: hotel.legId,
          legKind: hotel.kind,
          action: 'notify_hotel_late_checkin',
          summary: `Estimated arrival at '${hotel.title}' (${toIso(estimatedHotelArrivalMs)}) breaches late check-in threshold (${toIso(latestCheckInMs)}) by ${lateMinutes} min; notify hotel front desk.`,
          previousStartAt: hotel.startAt,
          previousEndAt: hotel.endAt,
          proposedStartAt: hotel.startAt,
          proposedEndAt: hotel.endAt,
          minutesShifted: 0,
          estimatedArrivalAt: toIso(estimatedHotelArrivalMs),
          latestCheckInAt: toIso(latestCheckInMs),
        });
      }
    }
  }

  const proposedLegs = sortTripLegs([...updatedById.values()]);
  const warningsAfter = analyzeMultiLegTrip(
    {
      homeTimeZone: input.trip.homeTimeZone,
      startDate: input.trip.startDate,
      endDate: input.trip.endDate,
      legs: proposedLegs,
    },
    { lateCheckInThresholdLocal: lateThreshold },
  ).warnings;

  const requestedStartAt = isCanceled ? null : toIso(nextStartMs);
  const requestedEndAt = isCanceled ? null : toIso(nextEndMs);

  // Canonical SHA-256 digest bound exclusively to deterministic proposal terms (zero wall-clock fields)
  const termsDigest = digest({
    version: 1,
    tripId: input.trip.id,
    sourceLegId: target.legId,
    reason: input.reason,
    canceled: isCanceled,
    requestedStartAt,
    requestedEndAt,
    remediations,
    proposedLegs,
  });

  const proposalId = `prop-${digest(['MultiLegTripReplanProposal', input.trip.id, termsDigest]).slice(0, 20)}`;

  return {
    proposalId,
    tripId: input.trip.id,
    sourceLegId: target.legId,
    reason: input.reason,
    canceled: isCanceled,
    requestedStartAt,
    requestedEndAt,
    deltaMinutes,
    impactedLegIds,
    remediations,
    proposedLegs,
    warningsBefore,
    warningsAfter,
    termsDigest,
    status: 'proposed',
    appliedAt: null,
  };
}

// Unified multi-event RFC 5545 .ics exporter (zero PII, zero external calendar writes)
export function formatTripIcsUtc(isoInput: string): string {
  const date = new Date(isoInput);
  if (Number.isNaN(date.getTime())) {
    throw new InvalidInput(`Invalid timestamp for ICS formatting: ${isoInput}`);
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    String(date.getUTCFullYear()).padStart(4, '0') +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    'T' +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    'Z'
  );
}

export function escapeTripIcsText(raw: string): string {
  return raw
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\n/g, '\\n');
}

export function foldTripIcsLine(line: string, maxOctets = 75): string {
  if (Buffer.byteLength(line, 'utf8') <= maxOctets) return line;
  const segments: string[] = [];
  let current = '';
  let currentBytes = 0;

  for (const ch of line) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (currentBytes + chBytes > maxOctets && current.length > 0) {
      segments.push(current);
      current = ' ' + ch;
      currentBytes = 1 + chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0) segments.push(current);
  return segments.join('\r\n');
}

function buildLegLocation(leg: TripLeg): string {
  if (leg.kind === 'flight' || leg.kind === 'transfer') {
    const from = leg.externalRef?.originPlace ?? leg.externalRef?.departureAirport ?? leg.originCity ?? leg.city;
    const to = leg.externalRef?.destinationPlace ?? leg.externalRef?.arrivalAirport ?? leg.destinationCity;
    if (to && normalizeCity(from) !== normalizeCity(to)) {
      return `${from} -> ${to}`;
    }
  }
  const parts = [
    leg.externalRef?.hotelName ?? leg.externalRef?.venueName,
    leg.externalRef?.address,
    leg.city,
  ].filter((part): part is string => Boolean(part && part.trim()));
  const deduped = parts.filter((part, idx) => parts.findIndex((p) => p.toLowerCase() === part.toLowerCase()) === idx);
  return deduped.join(', ') || leg.city;
}

function buildLegDescription(leg: TripLeg): string {
  const lines = [
    `Kind: ${leg.kind}`,
    `Status: ${leg.bookingStatus}`,
    `City: ${leg.city}`,
  ];
  if (leg.originCity && leg.destinationCity) {
    lines.push(`Route: ${leg.originCity} -> ${leg.destinationCity}`);
  }
  if (leg.externalRef?.flightNumber) lines.push(`Flight: ${leg.externalRef.flightNumber}`);
  if (leg.externalRef?.hotelName) lines.push(`Hotel: ${leg.externalRef.hotelName}`);
  if (leg.externalRef?.venueName) lines.push(`Venue: ${leg.externalRef.venueName}`);
  if (leg.externalRef?.bookingReference) lines.push(`Reference: ${leg.externalRef.bookingReference}`);
  if (leg.externalRef?.coordinationSessionId) {
    lines.push(`Peer Coordination Session: ${leg.externalRef.coordinationSessionId}`);
  }
  if (leg.externalRef?.termsDigest) lines.push(`Terms Digest: ${leg.externalRef.termsDigest}`);
  lines.push('Planned via EIGOS Multi-Leg Trip Planner (zero external calendar writes).');
  return lines.join('\n');
}

export function buildMultiLegTripIcs(
  trip: Pick<MultiLegTripRecord, 'id' | 'title' | 'homeTimeZone' | 'legs' | 'updatedAt'>,
  generatedAt?: string,
): { eventCount: number; excludedCanceledCount: number; contentDigest: string; icsContent: string } {
  const ordered = sortTripLegs(trip.legs);
  const activeLegs = ordered.filter((leg) => leg.bookingStatus !== 'canceled');
  const excludedCanceledCount = ordered.length - activeLegs.length;
  const dtStamp = formatTripIcsUtc(generatedAt ?? trip.updatedAt);

  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//EIGOS//Multi-Leg Trip Planner 1.0//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeTripIcsText(trip.title)}`,
    `X-WR-TIMEZONE:${escapeTripIcsText(trip.homeTimeZone)}`,
  ];

  for (const leg of activeLegs) {
    const uid = `multileg-${trip.id}-${leg.legId}@eigos.mandonothing.com`;
    const summary = `[${leg.kind.toUpperCase()}] ${leg.title}`;
    const location = buildLegLocation(leg);
    const description = buildLegDescription(leg);
    const status = leg.bookingStatus === 'booked' ? 'CONFIRMED' : 'TENTATIVE';
    const transp = leg.kind === 'hotel' ? 'TRANSPARENT' : 'OPAQUE';

    lines.push(
      'BEGIN:VEVENT',
      `UID:${escapeTripIcsText(uid)}`,
      `DTSTAMP:${dtStamp}`,
      `DTSTART:${formatTripIcsUtc(leg.startAt)}`,
      `DTEND:${formatTripIcsUtc(leg.endAt)}`,
      `SUMMARY:${escapeTripIcsText(summary)}`,
      `LOCATION:${escapeTripIcsText(location)}`,
      `DESCRIPTION:${escapeTripIcsText(description)}`,
      `CATEGORIES:EIGOS-TRIP,${leg.kind.toUpperCase()}`,
      `STATUS:${status}`,
      `TRANSP:${transp}`,
      'END:VEVENT',
    );
  }

  lines.push('END:VCALENDAR');
  const icsContent = lines.map((line) => foldTripIcsLine(line)).join('\r\n') + '\r\n';
  return {
    eventCount: activeLegs.length,
    excludedCanceledCount,
    contentDigest: digest(icsContent),
    icsContent,
  };
}

/**
 * Pure deterministic Route 1 handoff bundle generator.
 * Produces structured FlyAI flight/hotel search queries and DiDi ride estimate parameters
 * for unbooked or handoff-ready legs (and preserves any leg-configured handoffs).
 */
export function generateMultiLegTripHandoffs(
  trip: Pick<MultiLegTripRecord, 'id' | 'title' | 'homeTimeZone' | 'legs'>,
  options?: { includeBooked?: boolean },
): Omit<BuildMultiLegTripHandoffsResult, 'trip'> {
  assertValidTimeZone(trip.homeTimeZone);
  const includeBooked = options?.includeBooked === true;
  const ordered = sortTripLegs(trip.legs);

  const flights: TripLegHandoffEntry[] = [];
  const hotels: TripLegHandoffEntry[] = [];
  const transfers: TripLegHandoffEntry[] = [];
  const dinners: TripLegHandoffEntry[] = [];
  const items: TripLegHandoffEntry[] = [];

  for (const leg of ordered) {
    if (leg.bookingStatus === 'canceled') continue;
    let handoff: TripLegHandoff | undefined = leg.handoff;
    let source: 'leg_configured' | 'generated' = 'leg_configured';

    if (!handoff) {
      const needsHandoff = includeBooked || leg.bookingStatus !== 'booked';
      if (!needsHandoff) continue;
      source = 'generated';
      if (leg.kind === 'flight') {
        handoff = buildFlightSearchHandoff(leg, trip.homeTimeZone);
      } else if (leg.kind === 'hotel') {
        handoff = buildHotelSearchHandoff(leg, trip.homeTimeZone);
      } else if (leg.kind === 'transfer') {
        handoff = buildTransferRideHandoff(leg);
      } else if (leg.kind === 'dinner') {
        handoff = buildDinnerHandoff(leg, trip.homeTimeZone);
      }
    }
    if (!handoff) continue;

    const entry: TripLegHandoffEntry = {
      legId: leg.legId,
      legKind: leg.kind,
      legTitle: leg.title,
      bookingStatus: leg.bookingStatus,
      city: leg.city,
      startAt: leg.startAt,
      endAt: leg.endAt,
      source,
      handoff,
    };

    items.push(entry);
    if (handoff.kind === 'flyai_flight_search') flights.push(entry);
    else if (handoff.kind === 'flyai_hotel_search') hotels.push(entry);
    else if (handoff.kind === 'didi_ride_estimate') transfers.push(entry);
    else if (handoff.kind === 'restaurant_booking_handoff') dinners.push(entry);
  }

  return {
    tripId: trip.id,
    title: trip.title,
    handoffCount: items.length,
    flights,
    hotels,
    transfers,
    dinners,
    items,
  };
}

function parseTripObject(data: ObjectData): MultiLegTripRecord {
  if (data.ref.type !== multiLegTripType) {
    throw new InvalidInput(`Expected a ${multiLegTripType} object reference`);
  }
  return multiLegTripRecordSchema.parse(data.properties);
}

function assertTripRef(ref: ObjectRef): void {
  if (ref.type !== multiLegTripType) {
    throw new InvalidInput(`Expected a ${multiLegTripType} object reference`);
  }
}

export function multiLegTripFunctions(): ReadonlyMap<string, FunctionHandler> {
  return new Map<string, FunctionHandler>([
    [
      toFunctionName(multiLegTripActions.create),
      async (raw, context) => {
        const input = createMultiLegTripInput.parse(raw);
        if (!context.edit) {
          throw new Conflict('CreateMultiLegTrip must be invoked as a published Action');
        }
        assertValidTimeZone(input.homeTimeZone);
        if (input.endDate < input.startDate) {
          throw new InvalidInput('MultiLegTrip endDate must be on or after startDate');
        }
        const legs = normalizeTripLegs(input.legs);
        const nowIso = new Date().toISOString();
        const id =
          input.id ??
          `trip-${digest(['MultiLegTrip', context.principal.owner, context.operationId ?? input.title, input.startDate, input.endDate]).slice(0, 24)}`;
        const ref: ObjectRef = { type: multiLegTripType, id };
        const analysis = analyzeMultiLegTrip({
          homeTimeZone: input.homeTimeZone,
          startDate: input.startDate,
          endDate: input.endDate,
          legs,
        });
        const record: MultiLegTripRecord = {
          id,
          title: input.title,
          homeTimeZone: input.homeTimeZone,
          startDate: input.startDate,
          endDate: input.endDate,
          status: input.status ?? 'active',
          legs,
          warnings: analysis.warnings,
          replanProposals: [],
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        return context.edit(ref, async (graph) => {
          await graph.create(ref, record);
        });
      },
    ],
    [
      toFunctionName(multiLegTripActions.upsertLeg),
      async (raw, context) => {
        const input = upsertTripLegInput.parse(raw);
        assertTripRef(input.trip);
        if (!context.edit) {
          throw new Conflict('UpsertTripLeg must be invoked as a published Action');
        }
        const normalizedLeg = normalizeTripLeg(input.leg);
        return context.edit(input.trip, async (graph) => {
          const existing = await graph.read(input.trip);
          if (input.revision !== undefined && existing.revision !== input.revision) {
            throw new Conflict(`MultiLegTrip revision mismatch (expected ${input.revision}, actual ${existing.revision})`);
          }
          const trip = parseTripObject(existing);
          if (trip.status === 'canceled' || trip.status === 'completed') {
            throw new Conflict(`Cannot modify legs on a ${trip.status} MultiLegTrip`);
          }
          const idx = trip.legs.findIndex((leg) => leg.legId === normalizedLeg.legId);
          const nextLegsRaw = idx >= 0
            ? trip.legs.map((leg, i) => (i === idx ? normalizedLeg : leg))
            : [...trip.legs, normalizedLeg];
          if (nextLegsRaw.length > 30) {
            throw new InvalidInput('MultiLegTrip supports at most 30 legs');
          }
          const legs = sortTripLegs(nextLegsRaw);
          const analysis = analyzeMultiLegTrip({
            homeTimeZone: trip.homeTimeZone,
            startDate: trip.startDate,
            endDate: trip.endDate,
            legs,
          });
          let nextStatus: MultiLegTripStatus = trip.status;
          if (normalizedLeg.bookingStatus === 'delayed') {
            nextStatus = 'disrupted';
          } else if (trip.status === 'disrupted' && analysis.valid && !legs.some((l) => l.bookingStatus === 'delayed')) {
            nextStatus = 'active';
          }
          await graph.edit(existing.ref, existing.revision, {
            legs,
            warnings: analysis.warnings,
            status: nextStatus,
            updatedAt: new Date().toISOString(),
          });
        });
      },
    ],
    [
      multiLegTripFunctionNames.proposalMatchesDigest,
      async (raw, { objects }) => {
        const input = applyTripReplanProposalInput.parse(raw);
        assertTripRef(input.trip);
        const existing = await objects.read(input.trip);
        if (existing.revision !== input.revision) return false;
        const trip = parseTripObject(existing);
        if (trip.status === 'canceled' || trip.status === 'completed') return false;
        try {
          const proposal = simulateTripLegShift({
            trip,
            legId: input.legId,
            newStartAt: input.newStartAt,
            newEndAt: input.newEndAt,
            canceled: input.canceled,
            reason: input.reason,
            lateCheckInThresholdLocal: input.lateCheckInThresholdLocal,
          });
          return proposal.termsDigest === input.termsDigest;
        } catch {
          return false;
        }
      },
    ],
    [
      toFunctionName(multiLegTripActions.applyReplanProposal),
      async (raw, context) => {
        const input = applyTripReplanProposalInput.parse(raw);
        assertTripRef(input.trip);
        if (!context.edit) {
          throw new Conflict('ApplyTripReplanProposal must be invoked as a published Action');
        }
        return context.edit(input.trip, async (graph) => {
          const existing = await graph.read(input.trip);
          if (existing.revision !== input.revision) {
            throw new Conflict(`MultiLegTrip revision mismatch (expected ${input.revision}, actual ${existing.revision})`);
          }
          const trip = parseTripObject(existing);
          if (trip.status === 'canceled' || trip.status === 'completed') {
            throw new Conflict(`Cannot apply replan proposal to a ${trip.status} MultiLegTrip`);
          }
          const proposal = simulateTripLegShift({
            trip,
            legId: input.legId,
            newStartAt: input.newStartAt,
            newEndAt: input.newEndAt,
            canceled: input.canceled,
            reason: input.reason,
            lateCheckInThresholdLocal: input.lateCheckInThresholdLocal,
          });
          if (proposal.termsDigest !== input.termsDigest) {
            throw new Conflict('Replan proposal termsDigest does not match the current MultiLegTrip state');
          }
          const nowIso = new Date().toISOString();
          const appliedProposal: TripReplanProposal = {
            ...proposal,
            status: 'applied',
            appliedAt: nowIso,
          };
          const replanProposals = [...trip.replanProposals, appliedProposal].slice(-50);
          const hasErrorsAfter = proposal.warningsAfter.some((w) => w.severity === 'error');
          const nextStatus: MultiLegTripStatus = proposal.canceled || hasErrorsAfter ? 'disrupted' : 'active';
          await graph.edit(existing.ref, existing.revision, {
            legs: proposal.proposedLegs,
            warnings: proposal.warningsAfter,
            replanProposals,
            status: nextStatus,
            updatedAt: nowIso,
          });
        });
      },
    ],
    [
      toFunctionName(multiLegTripActions.cancel),
      async (raw, context) => {
        const input = cancelMultiLegTripInput.parse(raw);
        assertTripRef(input.trip);
        if (!context.edit) {
          throw new Conflict('CancelMultiLegTrip must be invoked as a published Action');
        }
        return context.edit(input.trip, async (graph) => {
          const existing = await graph.read(input.trip);
          if (input.revision !== undefined && existing.revision !== input.revision) {
            throw new Conflict(`MultiLegTrip revision mismatch (expected ${input.revision}, actual ${existing.revision})`);
          }
          const trip = parseTripObject(existing);
          if (trip.status === 'canceled') return;
          if (trip.status === 'completed') {
            throw new Conflict('Cannot cancel a completed MultiLegTrip');
          }
          await graph.edit(existing.ref, existing.revision, {
            status: 'canceled',
            updatedAt: new Date().toISOString(),
          });
        });
      },
    ],
    [
      multiLegTripFunctionNames.validate,
      async (raw, { objects }): Promise<ValidateMultiLegTripResult> => {
        const { trip: tripRef } = multiLegTripRefInput.parse(raw);
        assertTripRef(tripRef);
        const existing = await objects.read(tripRef);
        const trip = parseTripObject(existing);
        const analysis = analyzeMultiLegTrip(trip);
        return {
          trip: existing.ref,
          tripId: trip.id,
          title: trip.title,
          status: trip.status,
          revision: existing.revision,
          ...analysis,
        };
      },
    ],
    [
      multiLegTripFunctionNames.simulateDelay,
      async (raw, { objects }) => {
        const input = simulateMultiLegTripDelayInput.parse(raw);
        assertTripRef(input.trip);
        const existing = await objects.read(input.trip);
        const trip = parseTripObject(existing);
        if (trip.status === 'canceled' || trip.status === 'completed') {
          throw new Conflict(`Cannot simulate delay on a ${trip.status} MultiLegTrip`);
        }
        const proposal = simulateTripLegShift({
          trip,
          legId: input.legId,
          newStartAt: input.newStartAt,
          newEndAt: input.newEndAt,
          canceled: input.canceled,
          reason: input.reason,
          lateCheckInThresholdLocal: input.lateCheckInThresholdLocal,
        });
        return {
          trip: existing.ref,
          revision: existing.revision,
          proposal,
        };
      },
    ],
    [
      multiLegTripFunctionNames.exportIcs,
      async (raw, { objects }): Promise<ExportMultiLegTripIcsResult> => {
        const input = exportMultiLegTripIcsInput.parse(raw);
        assertTripRef(input.trip);
        const existing = await objects.read(input.trip);
        const trip = parseTripObject(existing);
        const ics = buildMultiLegTripIcs(trip, input.generatedAt);
        return {
          trip: existing.ref,
          tripId: trip.id,
          title: trip.title,
          ...ics,
        };
      },
    ],
    [
      multiLegTripFunctionNames.buildHandoffs,
      async (raw, { objects }): Promise<BuildMultiLegTripHandoffsResult> => {
        const input = buildMultiLegTripHandoffsInput.parse(raw);
        assertTripRef(input.trip);
        const existing = await objects.read(input.trip);
        const trip = parseTripObject(existing);
        const bundle = generateMultiLegTripHandoffs(trip, { includeBooked: input.includeBooked });
        return {
          trip: existing.ref,
          ...bundle,
        };
      },
    ],
  ]);
}
