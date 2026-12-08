import { Conflict, digest } from '../../core/identity.js';
import type {
  ApproxArea,
  CoordinationHandoffs,
  DietaryPrefs,
  DidiRideHandoff,
  DinnerProposal,
  FreeWindow,
  ParticipantRole,
  ProposalCommuteSummary,
  ProposalVenueSummary,
  VenueCandidate,
} from './types.js';

export interface SolverParticipantInput {
  id: string;
  displayLabel: string;
  role: ParticipantRole;
  declined: boolean;
  freeWindows: FreeWindow[] | null;
  dietaryPrefs: DietaryPrefs | null;
  approxArea: ApproxArea | null;
}

export interface SolveDinnerProposalsInput {
  sessionId: string;
  title: string;
  city: string;
  durationMinutes: number;
  budgetMinorMin?: number | null;
  budgetMinorMax?: number | null;
  currency: string;
  candidateWindows: FreeWindow[];
  participants: SolverParticipantInput[];
  venueCandidates: VenueCandidate[];
}

export interface MergedDietaryAndBudget {
  hardExclusions: string[];
  hardExclusionLabels: string[];
  preferredCuisinesRanked: Array<{ cuisine: string; label: string; votes: number }>;
  effectiveBudgetMaxMinor?: number;
}

export interface CandidateTimeSlot {
  startMs: number;
  endMs: number;
  bufferMinutes: number;
  timeZone: string;
  attendingLabels: string[];
  missingLabels: string[];
  attendanceCount: number;
}

interface EpochInterval {
  start: number;
  end: number;
  timeZone?: string;
}

function normalizeToken(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase();
}

function mergeIntervals(windows: readonly FreeWindow[]): EpochInterval[] {
  const parsed = windows
    .map((w) => ({ start: Date.parse(w.start), end: Date.parse(w.end), timeZone: w.timeZone }))
    .filter((w) => Number.isFinite(w.start) && Number.isFinite(w.end) && w.end > w.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);

  const merged: EpochInterval[] = [];
  for (const item of parsed) {
    const prev = merged.at(-1);
    if (prev && item.start <= prev.end) {
      if (item.end > prev.end) prev.end = item.end;
      if (!prev.timeZone && item.timeZone) prev.timeZone = item.timeZone;
    } else {
      merged.push({ ...item });
    }
  }
  return merged;
}

function coversInterval(intervals: readonly EpochInterval[], start: number, end: number): boolean {
  for (const iv of intervals) {
    if (iv.start <= start && iv.end >= end) return true;
  }
  return false;
}

function maxContiguousEnd(intervals: readonly EpochInterval[], start: number): number {
  for (const iv of intervals) {
    if (iv.start <= start && iv.end > start) return iv.end;
  }
  return start;
}

/**
 * Computes ranked multi-party overlap slots of at least `durationMinutes` within `candidateWindows`.
 * Prefers (1) highest attendance count (100% attendance first), (2) earliest start time, (3) longest buffer.
 */
export function intersectFreeWindows(
  candidateWindows: readonly FreeWindow[],
  participants: readonly SolverParticipantInput[],
  durationMinutes: number,
): CandidateTimeSlot[] {
  const active = participants.filter((p) => !p.declined);
  if (active.length === 0) return [];

  const durationMs = durationMinutes * 60_000;
  const hostCandidateIntervals = mergeIntervals(candidateWindows);
  const participantIntervals = active.map((p) => ({
    label: p.displayLabel,
    intervals: p.freeWindows && p.freeWindows.length > 0 ? mergeIntervals(p.freeWindows) : [],
  }));

  const rawSlots: CandidateTimeSlot[] = [];

  for (const cand of hostCandidateIntervals) {
    if (cand.end - cand.start < durationMs) continue;
    const tz = cand.timeZone ?? candidateWindows.find((w) => w.timeZone)?.timeZone ?? 'UTC';

    const boundarySet = new Set<number>([cand.start, cand.end]);
    for (const p of participantIntervals) {
      for (const iv of p.intervals) {
        const s = Math.max(cand.start, iv.start);
        const e = Math.min(cand.end, iv.end);
        if (e > s) {
          boundarySet.add(s);
          boundarySet.add(e);
        }
      }
    }
    const boundaries = [...boundarySet].sort((a, b) => a - b);

    for (const startMs of boundaries) {
      const endMs = startMs + durationMs;
      if (endMs > cand.end) break;

      const attendingLabels: string[] = [];
      const missingLabels: string[] = [];
      let commonMaxEnd = cand.end;

      for (const p of participantIntervals) {
        if (coversInterval(p.intervals, startMs, endMs)) {
          attendingLabels.push(p.label);
          commonMaxEnd = Math.min(commonMaxEnd, maxContiguousEnd(p.intervals, startMs));
        } else {
          missingLabels.push(p.label);
        }
      }

      if (attendingLabels.length === 0) continue;
      const bufferMinutes = Math.max(0, Math.round((commonMaxEnd - endMs) / 60_000));
      rawSlots.push({
        startMs,
        endMs,
        bufferMinutes,
        timeZone: tz,
        attendingLabels,
        missingLabels,
        attendanceCount: attendingLabels.length,
      });
    }
  }

  rawSlots.sort(
    (a, b) =>
      b.attendanceCount - a.attendanceCount ||
      a.startMs - b.startMs ||
      b.bufferMinutes - a.bufferMinutes,
  );

  // Deduplicate redundant shifted starts inside the same contiguous window for the same attending group.
  const selected: CandidateTimeSlot[] = [];
  for (const slot of rawSlots) {
    const key = slot.attendingLabels.join('|');
    const redundant = selected.some(
      (existing) =>
        existing.attendingLabels.join('|') === key &&
        Math.abs(existing.startMs - slot.startMs) < durationMs,
    );
    if (!redundant) selected.push(slot);
  }
  return selected;
}

/** Merges hard allergies/exclusions (strict union), cuisine votes, and budget ceiling (`min`). */
export function mergeDietaryAndBudget(
  sessionBudgetMax: number | null | undefined,
  participants: readonly SolverParticipantInput[],
): MergedDietaryAndBudget {
  const active = participants.filter((p) => !p.declined);
  const exclusionMap = new Map<string, string>();
  const cuisineCounts = new Map<string, { label: string; votes: number }>();
  let effectiveBudgetMaxMinor: number | undefined =
    typeof sessionBudgetMax === 'number' ? sessionBudgetMax : undefined;

  for (const participant of active) {
    const prefs = participant.dietaryPrefs;
    if (!prefs) continue;

    for (const raw of [...(prefs.allergies ?? []), ...(prefs.exclusions ?? [])]) {
      const norm = normalizeToken(raw);
      if (norm && !exclusionMap.has(norm)) {
        exclusionMap.set(norm, raw.trim());
      }
    }

    const seenForParticipant = new Set<string>();
    for (const raw of prefs.preferredCuisines ?? []) {
      const norm = normalizeToken(raw);
      if (!norm || seenForParticipant.has(norm)) continue;
      seenForParticipant.add(norm);
      const existing = cuisineCounts.get(norm);
      if (existing) {
        existing.votes += 1;
      } else {
        cuisineCounts.set(norm, { label: raw.trim(), votes: 1 });
      }
    }

    if (typeof prefs.maxBudgetMinor === 'number') {
      effectiveBudgetMaxMinor =
        effectiveBudgetMaxMinor === undefined
          ? prefs.maxBudgetMinor
          : Math.min(effectiveBudgetMaxMinor, prefs.maxBudgetMinor);
    }
  }

  const hardExclusions = [...exclusionMap.keys()].sort();
  const hardExclusionLabels = hardExclusions.map((key) => exclusionMap.get(key)!);
  const preferredCuisinesRanked = [...cuisineCounts.entries()]
    .map(([cuisine, info]) => ({ cuisine, label: info.label, votes: info.votes }))
    .sort((a, b) => b.votes - a.votes || a.cuisine.localeCompare(b.cuisine));

  return {
    hardExclusions,
    hardExclusionLabels,
    preferredCuisinesRanked,
    ...(effectiveBudgetMaxMinor !== undefined ? { effectiveBudgetMaxMinor } : {}),
  };
}

/** Haversine distance in kilometers. */
export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

/** Computes coarse geographic centroid from quantized participant areas. */
export function computeCoarseMidpoint(
  participants: readonly SolverParticipantInput[],
): { lat: number; lng: number } | undefined {
  const coords = participants
    .filter((p) => !p.declined && p.approxArea?.lat !== undefined && p.approxArea?.lng !== undefined)
    .map((p) => ({ lat: p.approxArea!.lat!, lng: p.approxArea!.lng! }));
  if (coords.length === 0) return undefined;
  const avgLat = coords.reduce((sum, c) => sum + c.lat, 0) / coords.length;
  const avgLng = coords.reduce((sum, c) => sum + c.lng, 0) / coords.length;
  return {
    lat: Math.round(avgLat * 100) / 100,
    lng: Math.round(avgLng * 100) / 100,
  };
}

function venueViolatesExclusion(venue: VenueCandidate, hardExclusions: readonly string[]): boolean {
  if (hardExclusions.length === 0) return false;
  const haystack = [
    venue.name,
    ...(venue.allergens ?? []),
    ...(venue.cuisines ?? []),
    ...(venue.tags ?? []),
  ].map(normalizeToken);

  for (const exclusion of hardExclusions) {
    for (const token of haystack) {
      if (token === exclusion || token.includes(exclusion)) {
        return true;
      }
    }
  }
  return false;
}

interface RankedVenue {
  venue: VenueCandidate;
  summary: ProposalVenueSummary;
  matchedCuisines: string[];
  commuteSummary: ProposalCommuteSummary;
  score: number;
}

function buildCommuteSummary(
  venue: VenueCandidate,
  participants: readonly SolverParticipantInput[],
  midpoint: { lat: number; lng: number } | undefined,
): ProposalCommuteSummary {
  const active = participants.filter((p) => !p.declined);
  const estimates = active.map((p) => {
    if (
      venue.lat !== undefined &&
      venue.lng !== undefined &&
      p.approxArea?.lat !== undefined &&
      p.approxArea?.lng !== undefined
    ) {
      const km = Math.round(haversineKm(p.approxArea.lat, p.approxArea.lng, venue.lat, venue.lng) * 10) / 10;
      const approxDriveMinutes = Math.max(8, Math.round(km * 2.5 + 6));
      return { participantLabel: p.displayLabel, approxKm: km, approxDriveMinutes };
    }
    return { participantLabel: p.displayLabel };
  });

  const measured = estimates.filter((e): e is Required<typeof e> => e.approxKm !== undefined);
  const averageKm =
    measured.length > 0
      ? Math.round((measured.reduce((s, e) => s + e.approxKm, 0) / measured.length) * 10) / 10
      : undefined;
  const maxKm = measured.length > 0 ? Math.max(...measured.map((e) => e.approxKm)) : undefined;

  return {
    ...(midpoint ? { midpoint } : {}),
    ...(averageKm !== undefined ? { averageKm } : {}),
    ...(maxKm !== undefined ? { maxKm } : {}),
    participants: estimates,
  };
}

export function rankVenues(
  venues: readonly VenueCandidate[],
  merged: MergedDietaryAndBudget,
  participants: readonly SolverParticipantInput[],
  midpoint: { lat: number; lng: number } | undefined,
): RankedVenue[] {
  const cuisineWeight = new Map(merged.preferredCuisinesRanked.map((c) => [c.cuisine, c]));
  const ranked: RankedVenue[] = [];

  for (let i = 0; i < venues.length; i++) {
    const venue = venues[i]!;
    if (venueViolatesExclusion(venue, merged.hardExclusions)) continue;
    if (
      merged.effectiveBudgetMaxMinor !== undefined &&
      venue.estimatedPerPersonMinor > merged.effectiveBudgetMaxMinor
    ) {
      continue;
    }

    const venueTokens = [...(venue.cuisines ?? []), ...(venue.tags ?? [])].map(normalizeToken);
    const matchedCuisines: string[] = [];
    let cuisineScore = 0;
    for (const [normCuisine, info] of cuisineWeight) {
      if (venueTokens.some((t) => t === normCuisine || t.includes(normCuisine) || normCuisine.includes(t))) {
        matchedCuisines.push(info.label);
        cuisineScore += info.votes * 30;
      }
    }

    const commuteSummary = buildCommuteSummary(venue, participants, midpoint);
    let proximityScore = 0;
    if (midpoint && venue.lat !== undefined && venue.lng !== undefined) {
      const distFromMidpoint = haversineKm(midpoint.lat, midpoint.lng, venue.lat, venue.lng);
      proximityScore = Math.max(0, 40 - distFromMidpoint * 4);
      if (commuteSummary.maxKm !== undefined) {
        proximityScore -= commuteSummary.maxKm * 1.5;
      }
    }

    const ratingScore = (venue.rating ?? 4.0) * 10;
    const score = cuisineScore + proximityScore + ratingScore;

    const summary: ProposalVenueSummary = {
      id: venue.id ?? `venue-${i + 1}`,
      name: venue.name,
      city: venue.city,
      ...(venue.district ? { district: venue.district } : {}),
      ...(venue.address ? { address: venue.address } : {}),
      cuisines: [...(venue.cuisines ?? [])],
      ...(venue.rating !== undefined ? { rating: venue.rating } : {}),
      ...(venue.lat !== undefined ? { lat: venue.lat } : {}),
      ...(venue.lng !== undefined ? { lng: venue.lng } : {}),
      ...(venue.provider ? { provider: venue.provider } : {}),
      ...(venue.bookingUrl ? { bookingUrl: venue.bookingUrl } : {}),
    };

    ranked.push({ venue, summary, matchedCuisines, commuteSummary, score });
  }

  ranked.sort(
    (a, b) =>
      b.score - a.score ||
      a.summary.name.localeCompare(b.summary.name) ||
      a.summary.id.localeCompare(b.summary.id),
  );
  return ranked;
}

/** Computes a canonical SHA-256 `termsDigest` bound to exact proposal terms. */
export function computeProposalTermsDigest(input: {
  sessionId: string;
  kind: 'dinner';
  title: string;
  city: string;
  start: string;
  end: string;
  venue: ProposalVenueSummary;
  partySize: number;
  estimatedPerPersonMinor: number;
  budgetCeilingMinor?: number;
  currency: string;
}): string {
  return digest({
    version: 'eigos-peer-dinner-proposal-v1',
    sessionId: input.sessionId,
    kind: input.kind,
    title: input.title,
    city: input.city,
    start: input.start,
    end: input.end,
    venue: {
      id: input.venue.id,
      name: input.venue.name,
      city: input.venue.city,
      district: input.venue.district ?? null,
      address: input.venue.address ?? null,
      provider: input.venue.provider ?? null,
      bookingUrl: input.venue.bookingUrl ?? null,
    },
    partySize: input.partySize,
    estimatedPerPersonMinor: input.estimatedPerPersonMinor,
    budgetCeilingMinor: input.budgetCeilingMinor ?? null,
    currency: input.currency,
  });
}

/**
 * Pure deterministic Top-3 dinner proposal solver:
 * intersects free/busy windows, merges hard dietary exclusions and budget ceiling,
 * computes coarse midpoint, ranks filtered venues, and binds each proposal to a canonical SHA-256 termsDigest.
 */
export function solveDinnerProposals(input: SolveDinnerProposalsInput): DinnerProposal[] {
  const activeParticipants = input.participants.filter((p) => !p.declined);
  if (activeParticipants.length === 0) {
    throw new Conflict('Cannot compute dinner proposals because all participants declined');
  }

  const slots = intersectFreeWindows(input.candidateWindows, activeParticipants, input.durationMinutes);
  if (slots.length === 0) {
    throw new Conflict('No candidate time window matches the required duration for any participant');
  }

  const merged = mergeDietaryAndBudget(input.budgetMinorMax, activeParticipants);
  const midpoint = computeCoarseMidpoint(activeParticipants);

  let effectiveVenues = input.venueCandidates;
  if (effectiveVenues.length === 0) {
    // Offline fallback venue anchored at the coarse midpoint district/city when no venue provider/candidates supplied.
    const dominantDistrict = activeParticipants.find((p) => p.approxArea?.district)?.approxArea?.district;
    const fallbackBudget =
      merged.effectiveBudgetMaxMinor ?? input.budgetMinorMax ?? input.budgetMinorMin ?? 20_000;
    const topCuisine = merged.preferredCuisinesRanked[0]?.label;
    effectiveVenues = [
      {
        id: 'midpoint-dining-1',
        name: topCuisine ? `${input.city} ${topCuisine} Midpoint Dining` : `${input.city} Midpoint Dining`,
        city: input.city,
        ...(dominantDistrict ? { district: dominantDistrict } : {}),
        cuisines: topCuisine ? [topCuisine] : [],
        allergens: [],
        tags: [],
        estimatedPerPersonMinor: fallbackBudget,
        currency: input.currency,
        rating: 4.5,
        ...(midpoint ? { lat: midpoint.lat, lng: midpoint.lng } : {}),
        provider: 'midpoint_fallback',
      },
    ];
  }

  const rankedVenues = rankVenues(effectiveVenues, merged, activeParticipants, midpoint);
  if (rankedVenues.length === 0) {
    throw new Conflict(
      'No restaurant candidates satisfy all participants’ dietary exclusions and budget ceiling',
    );
  }

  // Pair top venues & top time slots into up to 3 distinct proposals.
  const pairs: Array<{ slot: CandidateTimeSlot; rankedVenue: RankedVenue }> = [];
  const usedPairs = new Set<string>();

  // First pass: pair top-3 distinct venues with the best time slot.
  for (let i = 0; i < Math.min(3, rankedVenues.length); i++) {
    const slot = slots[0]!;
    const rankedVenue = rankedVenues[i]!;
    const pairKey = `${slot.startMs}:${rankedVenue.summary.id}`;
    if (!usedPairs.has(pairKey)) {
      usedPairs.add(pairKey);
      pairs.push({ slot, rankedVenue });
    }
  }
  // Second pass: if fewer than 3 proposals and additional time slots exist, offer alternative time slots.
  for (let s = 1; s < slots.length && pairs.length < 3; s++) {
    for (let v = 0; v < rankedVenues.length && pairs.length < 3; v++) {
      const slot = slots[s]!;
      const rankedVenue = rankedVenues[v]!;
      const pairKey = `${slot.startMs}:${rankedVenue.summary.id}`;
      if (!usedPairs.has(pairKey)) {
        usedPairs.add(pairKey);
        pairs.push({ slot, rankedVenue });
      }
    }
  }

  return pairs.slice(0, 3).map(({ slot, rankedVenue }, proposalIndex) => {
    const start = new Date(slot.startMs).toISOString();
    const end = new Date(slot.endMs).toISOString();
    const estimatedPerPersonMinor = rankedVenue.venue.estimatedPerPersonMinor;
    const currency = rankedVenue.venue.currency ?? input.currency;
    const termsDigest = computeProposalTermsDigest({
      sessionId: input.sessionId,
      kind: 'dinner',
      title: input.title,
      city: input.city,
      start,
      end,
      venue: rankedVenue.summary,
      partySize: slot.attendanceCount,
      estimatedPerPersonMinor,
      budgetCeilingMinor: merged.effectiveBudgetMaxMinor,
      currency,
    });

    return {
      proposalIndex,
      termsDigest,
      start,
      end,
      timeZone: slot.timeZone,
      venue: rankedVenue.summary,
      estimatedPerPersonMinor,
      currency,
      matchedCuisines: rankedVenue.matchedCuisines,
      respectedExclusions: merged.hardExclusionLabels,
      attendanceCount: slot.attendanceCount,
      totalParticipants: activeParticipants.length,
      missingParticipants: slot.missingLabels,
      commuteSummary: rankedVenue.commuteSummary,
    };
  });
}

/** Builds structured Route 1 restaurant + per-participant DiDi ride handoffs for a confirmed proposal. */
export function buildCoordinationHandoffs(input: {
  proposal: DinnerProposal;
  participants: readonly SolverParticipantInput[];
}): CoordinationHandoffs {
  const { proposal } = input;
  const active = input.participants.filter((p) => !p.declined);
  const startDate = new Date(proposal.start);
  const endDate = new Date(proposal.end);

  const restaurant = {
    kind: 'restaurant_booking_handoff' as const,
    venueName: proposal.venue.name,
    city: proposal.venue.city,
    ...(proposal.venue.district ? { district: proposal.venue.district } : {}),
    ...(proposal.venue.address ? { address: proposal.venue.address } : {}),
    date: startDate.toISOString().slice(0, 10),
    time: startDate.toISOString().slice(11, 16),
    endTime: endDate.toISOString().slice(11, 16),
    timeZone: proposal.timeZone,
    partySize: active.length,
    estimatedPerPersonMinor: proposal.estimatedPerPersonMinor,
    currency: proposal.currency,
    ...(proposal.venue.provider ? { provider: proposal.venue.provider } : {}),
    ...(proposal.venue.bookingUrl ? { bookingUrl: proposal.venue.bookingUrl } : {}),
    termsDigest: proposal.termsDigest,
  };

  const commuteByLabel = new Map(
    proposal.commuteSummary.participants.map((c) => [c.participantLabel, c]),
  );

  const rides: DidiRideHandoff[] = active.map((participant) => {
    const est = commuteByLabel.get(participant.displayLabel);
    const leadMinutes = Math.min(75, Math.max(25, (est?.approxDriveMinutes ?? 20) + 15));
    const suggestedBookingWindowStartIso = new Date(
      startDate.getTime() - leadMinutes * 60_000,
    ).toISOString();

    return {
      kind: 'didi_ride_handoff',
      participantId: participant.id,
      participantLabel: participant.displayLabel,
      role: participant.role,
      destinationName: proposal.venue.name,
      destinationCity: proposal.venue.city,
      ...(proposal.venue.address ? { destinationAddress: proposal.venue.address } : {}),
      ...(proposal.venue.lat !== undefined ? { destinationLat: proposal.venue.lat } : {}),
      ...(proposal.venue.lng !== undefined ? { destinationLng: proposal.venue.lng } : {}),
      ...(participant.approxArea?.city ? { originApproxCity: participant.approxArea.city } : {}),
      ...(participant.approxArea?.district ? { originApproxDistrict: participant.approxArea.district } : {}),
      targetArrivalIso: proposal.start,
      suggestedBookingWindowStartIso,
      recommendedTool: 'action_BookDidiImmediateRide',
    };
  });

  return { restaurant, rides };
}
