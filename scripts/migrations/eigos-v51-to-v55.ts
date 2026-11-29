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

function parseRectangle(raw: string): { southwest: { lat: number; lng: number }; northeast: { lat: number; lng: number } } | undefined {
  const parts = raw.split(';');
  if (parts.length !== 2) return undefined;
  const parsePair = (pair: string) => {
    const [lngStr, latStr] = pair.split(',');
    const lng = Number(lngStr), lat = Number(latStr);
    if (!Number.isFinite(lng) || !Number.isFinite(lat)) return undefined;
    return { lat, lng };
  };
  const southwest = parsePair(parts[0]!);
  const northeast = parsePair(parts[1]!);
  return southwest && northeast ? { southwest, northeast } : undefined;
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
    if ('rectangle' in next) {
      if (typeof next.rectangle === 'string') {
        const parsed = parseRectangle(next.rectangle);
        if (parsed) {
          next.southwest = parsed.southwest;
          next.northeast = parsed.northeast;
          if (next.coordinateSystem === undefined) next.coordinateSystem = 'gcj02';
        }
      }
      delete next.rectangle;
    }
    return next;
  }

  if (ref.type === 'FlightWatch') {
    if (next.state === 'cancelled') next.state = 'canceled';
    if (next.reason === 'user_cancelled') next.reason = 'user_canceled';
    if (isRecord(next.status) && next.status.status === 'cancelled') {
      next.status = { ...next.status, status: 'canceled' };
    }
    if (isRecord(next.alert) && next.alert.kind === 'cancelled') {
      next.alert = { ...next.alert, kind: 'canceled' };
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
