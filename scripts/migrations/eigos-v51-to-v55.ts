import { canonicalTermsDigest } from '../../packages/ontology/network-federation.js';
import type { ObjectRef } from '../../packages/ontology/schema.js';

type Properties = Record<string, unknown>;

const isRecord = (value: unknown): value is Properties =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const normalizeCanceled = (value: unknown): unknown => {
  if (value === 'cancelled') return 'canceled';
  if (value === 'user_cancelled') return 'user_canceled';
  if (value === 'original_cancelled') return 'original_canceled';
  if (value === 'hotel_booking_cancelled') return 'hotel_booking_canceled';
  return value;
};

function normalizeNestedCanceled(value: unknown): unknown {
  if (typeof value === 'string') return normalizeCanceled(value);
  if (Array.isArray(value)) return value.map(normalizeNestedCanceled);
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalizeNestedCanceled(v)]));
}

function parseAmapPoint(raw: unknown): { lat: number; lng: number; coordinateSystem: string } | undefined {
  if (!isRecord(raw)) return undefined;
  const lat = typeof raw.latitude === 'number' ? raw.latitude : typeof raw.lat === 'number' ? raw.lat : undefined;
  const lng = typeof raw.longitude === 'number' ? raw.longitude : typeof raw.lng === 'number' ? raw.lng : undefined;
  if (lat === undefined || lng === undefined || !Number.isFinite(lat) || !Number.isFinite(lng)) return undefined;
  const coordinateSystem = typeof raw.coordinateSystem === 'string' && raw.coordinateSystem.length > 0
    ? raw.coordinateSystem
    : 'gcj02';
  return { lat, lng, coordinateSystem };
}

/**
 * Idempotent EIGOS v51 -> v55 projection transformation module for `ontology:prepare` / `ontology:publish`.
 *
 * Satisfies Foundry `projection-migration.js` contracts:
 * - Pure & idempotent (`project(ref, project(ref, props)) === project(ref, props)`).
 * - Defensive against partial/probed `source_values` and `object_edits` layers (only derives
 *   migrated fields when the corresponding v51 source field is present, never inventing defaults).
 */
export function project(ref: ObjectRef, properties: Properties): Properties {
  const next: Properties = structuredClone(properties);

  if (ref.type === 'AmapQueryPoint') {
    if ('point' in next) {
      const parsed = parseAmapPoint(next.point);
      if (parsed) {
        next.coordinates = { lat: parsed.lat, lng: parsed.lng };
        next.coordinateSystem = parsed.coordinateSystem;
      }
      delete next.point;
    }
    if (next.evidence === 'amap_geocode' || next.evidence === 'caller_provided') {
      if (next.pointOrigin === undefined) next.pointOrigin = next.evidence;
      next.evidence = next.evidence === 'amap_geocode' ? 'live_readonly' : 'pa_reported';
    }
    return next;
  }

  if (ref.type === 'AmapTrafficArea') {
    let crs: string | undefined;
    if (isRecord(next.southwest) && 'latitude' in next.southwest && 'longitude' in next.southwest) {
      const parsed = parseAmapPoint(next.southwest);
      if (parsed) {
        next.southwest = { lat: parsed.lat, lng: parsed.lng };
        crs = parsed.coordinateSystem;
      }
    }
    if (isRecord(next.northeast) && 'latitude' in next.northeast && 'longitude' in next.northeast) {
      const parsed = parseAmapPoint(next.northeast);
      if (parsed) {
        next.northeast = { lat: parsed.lat, lng: parsed.lng };
        crs ??= parsed.coordinateSystem;
      }
    }
    if (crs !== undefined && next.coordinateSystem === undefined) {
      next.coordinateSystem = crs;
    }
    return next;
  }

  if (ref.type === 'FlightWatch') {
    if (next.state === 'cancelled') next.state = 'canceled';
    if (next.reason === 'user_cancelled') next.reason = 'user_canceled';
    if (isRecord(next.status) && next.status.status === 'cancelled') {
      next.status = { ...next.status, status: 'canceled' };
    }
    if (isRecord(next.alert) && isRecord(next.alert.flight) && next.alert.flight.status === 'cancelled') {
      next.alert = { ...next.alert, flight: { ...next.alert.flight, status: 'canceled' } };
    }
    return next;
  }

  if (ref.type === 'FliggyHotelBooking') {
    if (next.state === 'cancelled') next.state = 'canceled';
    return next;
  }

  if (ref.type === 'FlightWatchStateLog' || ref.type === 'FliggyHotelBookingStateLog') {
    if (next.oldState === 'cancelled') next.oldState = 'canceled';
    if (next.newState === 'cancelled') next.newState = 'canceled';
    return next;
  }

  if (ref.type === 'ItineraryContinuity') {
    if (isRecord(next.sources)) {
      const cleaned: Properties = {};
      if (next.sources.originalHotelCheckIn !== undefined) {
        cleaned.originalHotelCheckIn = next.sources.originalHotelCheckIn;
      }
      next.sources = cleaned;
    }
    if (next.flightObservation !== undefined) {
      next.flightObservation = normalizeNestedCanceled(next.flightObservation);
    }
    if (next.hotelObservation !== undefined) {
      next.hotelObservation = normalizeNestedCanceled(next.hotelObservation);
    }
    if (next.assessment !== undefined) {
      next.assessment = normalizeNestedCanceled(next.assessment);
    }
    return next;
  }

  if (ref.type === 'EventTrip') {
    delete next.hotelBooking;
    delete next.pendingHotelDependencyReview;
    return next;
  }

  if (ref.type === 'DiningReservation') {
    if (next.state === 'prepared') next.state = 'offered';
    const legacyTerms = isRecord(next.terms) ? next.terms : undefined;
    if (legacyTerms) {
      for (const field of ['restaurant', 'city', 'branch', 'date', 'time', 'partySize', 'seating'] as const) {
        if (next[field] === undefined && legacyTerms[field] !== undefined) next[field] = legacyTerms[field];
      }
      delete next.terms;
    }
    if (next.termsDigest === undefined && next.restaurant !== undefined && next.city !== undefined &&
        next.date !== undefined && next.time !== undefined && next.partySize !== undefined) {
      const canonicalTerms: Properties = {
        restaurant: next.restaurant,
        city: next.city,
        ...(next.branch !== undefined ? { branch: next.branch } : {}),
        date: next.date,
        time: next.time,
        partySize: next.partySize,
        ...(next.seating !== undefined ? { seating: next.seating } : {}),
      };
      next.termsDigest = canonicalTermsDigest(canonicalTerms);
    }
    if ('receipt' in next) {
      const legacyReceipt = isRecord(next.receipt) ? next.receipt : undefined;
      if (legacyReceipt?.bookingId && next.bookingId === undefined) next.bookingId = legacyReceipt.bookingId;
      if (legacyReceipt?.verifiedBy && next.verifiedBy === undefined) next.verifiedBy = legacyReceipt.verifiedBy;
      if (!Array.isArray(next.receipts)) {
        next.receipts = legacyReceipt?.bookingId && legacyReceipt?.observedAt && typeof next.termsDigest === 'string'
          ? [{
              step: 'confirm',
              merchantRef: legacyReceipt.bookingId,
              termsDigest: next.termsDigest,
              observedAt: legacyReceipt.observedAt,
              evidence: 'synthetic',
            }]
          : [];
      }
      delete next.receipt;
    }
    return next;
  }

  return next;
}
