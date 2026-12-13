import { z } from 'zod';

export const RESERVED_PEER_HANDLES: ReadonlySet<string> = new Set([
  'admin',
  'administrator',
  'eigos',
  'system',
  'support',
  'root',
  'api',
  'account',
  'accounts',
  'auth',
  'oauth',
  'mcp',
  'a2a',
  'workbench',
  'public',
  'guest',
  'guests',
  'help',
  'status',
  'health',
  'login',
  'logout',
  'me',
  'self',
  'null',
  'undefined',
  'security',
  'privacy',
  'billing',
]);

export const peerHandlePattern = /^[a-z0-9][a-z0-9_-]{2,31}$/;

/** Normalizes an optional leading `@` and lowercases a peer handle before validation. */
export function normalizePeerHandle(raw: string): string {
  return raw.trim().replace(/^@+/, '').toLowerCase();
}

export const peerHandleSchema = z
  .string()
  .trim()
  .min(3)
  .max(34)
  .refine((raw) => peerHandlePattern.test(normalizePeerHandle(raw)), {
    message: 'Handle must be 3-32 lowercase letters, digits, underscores, or hyphens starting with a letter or digit',
  })
  .refine((raw) => !RESERVED_PEER_HANDLES.has(normalizePeerHandle(raw)), {
    message: 'Handle is reserved',
  });

export const peerDiscoverabilitySchema = z.enum(['contacts_only', 'invite_link']);
export type PeerDiscoverability = z.infer<typeof peerDiscoverabilitySchema>;

export const peerCapabilitySchema = z
  .string()
  .trim()
  .regex(/^[a-z][a-z0-9_-]{1,47}$/, 'Capability names must be lowercase identifiers');

export const DEFAULT_PEER_CAPABILITIES = ['dinner_planning', 'free_busy_exchange'] as const;

export const peerConnectionStatusSchema = z.enum([
  'pending',
  'accepted',
  'declined',
  'blocked',
  'revoked',
  'invite_open',
]);
export type PeerConnectionStatus = z.infer<typeof peerConnectionStatusSchema>;

export const peerConnectionActionSchema = z.enum(['accept', 'decline', 'block', 'revoke']);
export type PeerConnectionAction = z.infer<typeof peerConnectionActionSchema>;

/**
 * Strictly privacy-bounded free time window.
 * Rejects any extra fields such as calendar `summary`, `title`, `description`, or `attendees`.
 */
export const freeWindowSchema = z
  .strictObject({
    start: z.iso.datetime({ offset: true }),
    end: z.iso.datetime({ offset: true }),
    timeZone: z.string().trim().min(1).max(64).optional(),
  })
  .refine((w) => Date.parse(w.end) > Date.parse(w.start), {
    message: 'Free window end must be strictly after start',
  });
export type FreeWindow = z.infer<typeof freeWindowSchema>;

/**
 * Strictly coarse geographic area.
 * Rejects street addresses, apartment numbers, or other exact-location fields.
 */
export const approxAreaSchema = z
  .strictObject({
    city: z.string().trim().min(1).max(80),
    district: z.string().trim().min(1).max(80).optional(),
    lat: z.number().finite().min(-90).max(90).optional(),
    lng: z.number().finite().min(-180).max(180).optional(),
  })
  .refine((area) => (area.lat === undefined) === (area.lng === undefined), {
    message: 'Provide both lat and lng or neither',
  });
export type ApproxArea = z.infer<typeof approxAreaSchema>;

/** Quantizes coordinates to 2 decimal places (~1.1 km) so exact home/work locations are never persisted. */
export function quantizeApproxArea(area: ApproxArea | undefined | null): ApproxArea | null {
  if (!area) return null;
  const parsed = approxAreaSchema.parse(area);
  return {
    city: parsed.city,
    ...(parsed.district !== undefined ? { district: parsed.district } : {}),
    ...(parsed.lat !== undefined && parsed.lng !== undefined
      ? {
          lat: Math.round(parsed.lat * 100) / 100,
          lng: Math.round(parsed.lng * 100) / 100,
        }
      : {}),
  };
}

export const dietaryPrefsSchema = z.strictObject({
  preferredCuisines: z.array(z.string().trim().min(1).max(40)).max(12).optional(),
  allergies: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  exclusions: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  maxBudgetMinor: z.number().int().min(0).max(10_000_000).optional(),
  notes: z.string().trim().min(1).max(240).optional(),
});
export type DietaryPrefs = z.infer<typeof dietaryPrefsSchema>;

export const venueCandidateSchema = z.strictObject({
  id: z.string().trim().min(1).max(120).optional(),
  name: z.string().trim().min(1).max(120),
  city: z.string().trim().min(1).max(80),
  district: z.string().trim().min(1).max(80).optional(),
  address: z.string().trim().min(1).max(200).optional(),
  cuisines: z.array(z.string().trim().min(1).max(40)).max(12).optional(),
  allergens: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  estimatedPerPersonMinor: z.number().int().min(0).max(10_000_000),
  currency: z.string().trim().min(3).max(8).optional(),
  rating: z.number().finite().min(0).max(5).optional(),
  reviewCount: z.number().int().min(0).max(10_000_000).optional(),
  lat: z.number().finite().min(-90).max(90).optional(),
  lng: z.number().finite().min(-180).max(180).optional(),
  provider: z.string().trim().min(1).max(40).optional(),
  bookingUrl: z.url({ protocol: /^https$/ }).max(2000).optional(),
});
export type VenueCandidate = z.infer<typeof venueCandidateSchema>;

export const sha256HexSchema = z.string().regex(/^[a-f0-9]{64}$/, 'Expected a 64-character lowercase SHA-256 hex digest');

export const coordinationStatusSchema = z.enum(['collecting', 'proposed', 'confirmed', 'canceled', 'expired']);
export type CoordinationStatus = z.infer<typeof coordinationStatusSchema>;

export const participantRoleSchema = z.enum(['host', 'peer', 'guest']);
export type ParticipantRole = z.infer<typeof participantRoleSchema>;

export const deliveryModeSchema = z.enum(['inbox', 'a2a_push', 'guest_link']);
export type DeliveryMode = z.infer<typeof deliveryModeSchema>;

export const pushStatusSchema = z.enum(['not_applicable', 'delivered', 'fallback_inbox', 'failed']);
export type PushStatus = z.infer<typeof pushStatusSchema>;

export const participantStatusSchema = z.enum(['invited', 'responded', 'confirmed', 'declined']);
export type ParticipantStatus = z.infer<typeof participantStatusSchema>;

export const upsertPeerProfileInputSchema = z.strictObject({
  handle: peerHandleSchema,
  displayName: z.string().trim().min(1).max(60),
  discoverability: peerDiscoverabilitySchema.optional(),
  sharedCapabilities: z.array(peerCapabilitySchema).min(1).max(16).optional(),
  a2aEndpointUrl: z.string().trim().url().max(500).nullable().optional(),
  a2aJwksUri: z.string().trim().url().max(500).nullable().optional(),
  defaultDietaryPrefs: dietaryPrefsSchema.optional(),
  defaultArea: approxAreaSchema.nullable().optional(),
});
export type UpsertPeerProfileInput = z.input<typeof upsertPeerProfileInputSchema>;

export const createPeerInviteInputSchema = z.strictObject({
  scopes: z.array(peerCapabilitySchema).min(1).max(16).optional(),
  ttlHours: z.number().int().min(1).max(720).optional(),
});
export type CreatePeerInviteInput = z.input<typeof createPeerInviteInputSchema>;

export const acceptPeerInviteInputSchema = z.strictObject({
  code: z.string().trim().min(16).max(256),
});
export type AcceptPeerInviteInput = z.input<typeof acceptPeerInviteInputSchema>;

export const requestPeerConnectionInputSchema = z.strictObject({
  handle: peerHandleSchema,
  scopes: z.array(peerCapabilitySchema).min(1).max(16).optional(),
});
export type RequestPeerConnectionInput = z.input<typeof requestPeerConnectionInputSchema>;

export const respondPeerConnectionInputSchema = z.strictObject({
  connectionId: z.uuid(),
  action: peerConnectionActionSchema,
});
export type RespondPeerConnectionInput = z.input<typeof respondPeerConnectionInputSchema>;

export const discoverPeerAgentsInputSchema = z.strictObject({
  capability: peerCapabilitySchema.optional(),
  query: z.string().trim().min(1).max(80).optional(),
});
export type DiscoverPeerAgentsInput = z.input<typeof discoverPeerAgentsInputSchema>;

export const proposeDinnerCoordinationInputSchema = z
  .strictObject({
    title: z.string().trim().min(1).max(120),
    city: z.string().trim().min(1).max(80),
    durationMinutes: z.number().int().min(30).max(360).default(120),
    budgetMinorMin: z.number().int().min(0).max(10_000_000).optional(),
    budgetMinorMax: z.number().int().min(0).max(10_000_000).optional(),
    currency: z.string().trim().min(3).max(8).default('CNY'),
    candidateWindows: z.array(freeWindowSchema).min(1).max(14),
    peerHandles: z.array(peerHandleSchema).max(12).default([]),
    guestLabels: z.array(z.string().trim().min(1).max(60)).max(12).default([]),
    hostFreeWindows: z.array(freeWindowSchema).min(1).max(14).optional(),
    hostDietaryPrefs: dietaryPrefsSchema.optional(),
    hostApproxArea: approxAreaSchema.optional(),
    venueCandidates: z.array(venueCandidateSchema).max(25).optional(),
    expiresInHours: z.number().int().min(1).max(336).default(72),
  })
  .refine(
    (input) =>
      input.budgetMinorMin === undefined ||
      input.budgetMinorMax === undefined ||
      input.budgetMinorMin <= input.budgetMinorMax,
    { message: 'budgetMinorMin must not exceed budgetMinorMax' },
  )
  .refine((input) => input.peerHandles.length + input.guestLabels.length >= 1, {
    message: 'Invite at least one consented peer or external guest',
  });
export type ProposeDinnerCoordinationInput = z.input<typeof proposeDinnerCoordinationInputSchema>;

export const submitCoordinationResponseInputSchema = z
  .strictObject({
    sessionId: z.uuid(),
    status: z.enum(['responded', 'declined']),
    freeWindows: z.array(freeWindowSchema).min(1).max(20).optional(),
    dietaryPrefs: dietaryPrefsSchema.optional(),
    approxArea: approxAreaSchema.optional(),
  })
  .refine((input) => input.status === 'declined' || (input.freeWindows && input.freeWindows.length > 0), {
    message: 'Provide at least one free window when responding as available',
  });
export type SubmitCoordinationResponseInput = z.input<typeof submitCoordinationResponseInputSchema>;

export const submitGuestCoordinationResponseInputSchema = z
  .strictObject({
    status: z.enum(['responded', 'declined']),
    freeWindows: z.array(freeWindowSchema).min(1).max(20).optional(),
    dietaryPrefs: dietaryPrefsSchema.optional(),
    approxArea: approxAreaSchema.optional(),
  })
  .refine((input) => input.status === 'declined' || (input.freeWindows && input.freeWindows.length > 0), {
    message: 'Provide at least one free window when responding as available',
  });
export type SubmitGuestCoordinationResponseInput = z.input<typeof submitGuestCoordinationResponseInputSchema>;

export const computeCoordinationProposalsInputSchema = z.strictObject({
  sessionId: z.uuid(),
  venueCandidates: z.array(venueCandidateSchema).max(25).optional(),
});
export type ComputeCoordinationProposalsInput = z.input<typeof computeCoordinationProposalsInputSchema>;

export const confirmCoordinationProposalInputSchema = z.strictObject({
  sessionId: z.uuid(),
  termsDigest: sha256HexSchema,
});
export type ConfirmCoordinationProposalInput = z.input<typeof confirmCoordinationProposalInputSchema>;

export const confirmGuestCoordinationProposalInputSchema = z.strictObject({
  termsDigest: sha256HexSchema,
});
export type ConfirmGuestCoordinationProposalInput = z.input<typeof confirmGuestCoordinationProposalInputSchema>;

export const cancelCoordinationSessionInputSchema = z.strictObject({
  sessionId: z.uuid(),
  reason: z.string().trim().min(1).max(200).optional(),
});
export type CancelCoordinationSessionInput = z.input<typeof cancelCoordinationSessionInputSchema>;

export interface PeerProfileView {
  owner: string;
  handle: string;
  displayName: string;
  discoverability: PeerDiscoverability;
  sharedCapabilities: string[];
  a2aEndpointUrl: string | null;
  a2aJwksUri: string | null;
  deliveryMode: 'a2a_push' | 'inbox';
  defaultDietaryPrefs: DietaryPrefs;
  defaultArea: ApproxArea | null;
  createdAt: string;
  updatedAt: string;
}

/** Public-safe peer discovery card (never leaks email, phone, raw calendar, or exact address). */
export interface PeerAgentCard {
  handle: string;
  displayName: string;
  sharedCapabilities: string[];
  deliveryMode: 'a2a_push' | 'inbox';
  city?: string;
}

export interface PeerConnectionView {
  id: string;
  status: PeerConnectionStatus;
  requestedByMe: boolean;
  peerHandle?: string;
  peerDisplayName?: string;
  scopes: string[];
  inviteExpiresAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProposalVenueSummary {
  id: string;
  name: string;
  city: string;
  district?: string;
  address?: string;
  cuisines: string[];
  rating?: number;
  reviewCount?: number;
  lat?: number;
  lng?: number;
  provider?: string;
  bookingUrl?: string;
}

export interface ParticipantCommuteEstimate {
  participantLabel: string;
  approxKm?: number;
  approxDriveMinutes?: number;
}

export interface ProposalCommuteSummary {
  midpoint?: { lat: number; lng: number };
  averageKm?: number;
  maxKm?: number;
  participantCount?: number;
  participants: ParticipantCommuteEstimate[];
}

export interface DinnerProposal {
  proposalIndex: number;
  termsDigest: string;
  start: string;
  end: string;
  timeZone: string;
  venue: ProposalVenueSummary;
  estimatedPerPersonMinor: number;
  currency: string;
  matchedCuisines: string[];
  respectedExclusions: string[];
  attendanceCount: number;
  totalParticipants: number;
  missingParticipants: string[];
  commuteSummary: ProposalCommuteSummary;
}

export interface RestaurantHandoff {
  kind: 'restaurant_booking_handoff';
  venueName: string;
  city: string;
  district?: string;
  address?: string;
  date: string;
  time: string;
  endTime: string;
  timeZone: string;
  partySize: number;
  estimatedPerPersonMinor: number;
  currency: string;
  provider?: string;
  bookingUrl?: string;
  termsDigest: string;
}

export interface DidiRideHandoff {
  kind: 'didi_ride_handoff';
  participantId: string;
  participantLabel: string;
  role: ParticipantRole;
  destinationName: string;
  destinationCity: string;
  destinationAddress?: string;
  destinationLat?: number;
  destinationLng?: number;
  originApproxCity?: string;
  originApproxDistrict?: string;
  targetArrivalIso: string;
  suggestedBookingWindowStartIso: string;
  recommendedTool: 'action_BookDidiImmediateRide';
}

export interface CoordinationHandoffs {
  restaurant: RestaurantHandoff;
  rides: DidiRideHandoff[];
}

export interface CoordinationParticipantView {
  id: string;
  displayLabel: string;
  role: ParticipantRole;
  deliveryMode: DeliveryMode;
  pushStatus: PushStatus | null;
  status: ParticipantStatus;
  hasResponded: boolean;
  approvedTermsDigest: string | null;
  respondedAt: string | null;
  confirmedAt: string | null;
  isSelf?: boolean;
  freeWindows?: FreeWindow[] | null;
  dietaryPrefs?: DietaryPrefs | null;
  approxArea?: ApproxArea | null;
}

export interface CoordinationSessionView {
  id: string;
  kind: 'dinner';
  title: string;
  city: string;
  durationMinutes: number;
  budgetMinorMin: number | null;
  budgetMinorMax: number | null;
  currency: string;
  candidateWindows: FreeWindow[];
  status: CoordinationStatus;
  isHost: boolean;
  myParticipantId: string | null;
  myStatus: ParticipantStatus | null;
  proposals: DinnerProposal[];
  confirmedProposalIndex: number | null;
  confirmedTermsDigest: string | null;
  icsContent: string | null;
  handoffs: CoordinationHandoffs | null;
  participants: CoordinationParticipantView[];
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface GuestInviteLink {
  participantId: string;
  displayLabel: string;
  guestToken: string;
  guestUrl: string;
  expiresAt: string;
}

export interface ProposeDinnerCoordinationResult {
  session: CoordinationSessionView;
  guestInvites: GuestInviteLink[];
}

export interface GuestCoordinationView {
  sessionId: string;
  kind: 'dinner';
  title: string;
  city: string;
  durationMinutes: number;
  budgetMinorMin: number | null;
  budgetMinorMax: number | null;
  currency: string;
  candidateWindows: FreeWindow[];
  status: CoordinationStatus;
  guest: {
    participantId: string;
    displayLabel: string;
    status: ParticipantStatus;
    freeWindows: FreeWindow[] | null;
    dietaryPrefs: DietaryPrefs | null;
    approxArea: ApproxArea | null;
    approvedTermsDigest: string | null;
    respondedAt: string | null;
    confirmedAt: string | null;
  };
  participantSummary: Array<{
    displayLabel: string;
    role: ParticipantRole;
    status: ParticipantStatus;
  }>;
  proposals: DinnerProposal[];
  confirmedProposalIndex: number | null;
  confirmedTermsDigest: string | null;
  icsContent: string | null;
  restaurantHandoff: RestaurantHandoff | null;
  myRideHandoff: DidiRideHandoff | null;
  expiresAt: string;
}
