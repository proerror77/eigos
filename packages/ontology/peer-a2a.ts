import { z } from 'zod';
import { digest } from '../core/identity.js';
import {
  approxAreaSchema,
  coordinationStatusSchema,
  deliveryModeSchema,
  dietaryPrefsSchema,
  freeWindowSchema,
  participantStatusSchema,
  peerCapabilitySchema,
  peerConnectionActionSchema,
  peerDiscoverabilitySchema,
  peerHandlePattern,
  peerHandleSchema,
  pushStatusSchema,
  venueCandidateSchema,
} from '../capabilities/peer-a2a/types.js';
import {
  rankedPeerDinnerCandidateSchema,
} from '../capabilities/peer-a2a/dinner-ranker-model.js';
import {
  computeProvenanceSchema,
  safeIdempotencyKeySchema,
} from './multi-leg-trip.js';
import {
  commitmentApproval,
  commitmentContact,
  commitmentState,
  observedReceipt,
  termsDigest,
} from './network-contract.js';
import {
  defineLink,
  defineObject,
  isoTimestamp,
  jsonSchema,
  sha256Digest,
  toFunctionName,
  trimmedText,
} from './primitives.js';
import { objectRefSchema, type OntologyDocument } from './schema.js';

export const peerProfileType = 'PeerProfile';
export const peerConnectionType = 'PeerConnection';
export const coordinationSessionType = 'CoordinationSession';
export const coordinationParticipantType = 'CoordinationParticipant';
export const coordinationSessionStateLogType = 'CoordinationSessionStateLog';

export const coordinationSessionParticipantsLink = 'CoordinationSessionParticipants';

export const PEER_SOLVER_ACTOR = 'system:peer-a2a-solver';
export const PEER_GUEST_ACTOR = 'system:peer-a2a-guest';
export const PEER_SOLVER_GROUP = 'peer-coordination-solver';
export const PEER_GUEST_GROUP = 'peer-coordination-guest-writer';
/**
 * Dedicated operator-scoped Foundry Organization holding the shared cross-user
 * `eigos-peer-dinner-ranker` ComputeEndpoint, TrainingRuns, immutable ModelArtifacts,
 * EndpointModelBindings, anonymized ComputeInvocations, and PredictionOutcomes.
 * Does NOT match `DEFAULT_MEMBER_COLLAB_ORG_PREFIXES` (`coord_`, `pair_`, `trip_`),
 * so consumer (`memberAccess: true`) tokens remain strictly isolated from it.
 */
export const PEER_DINNER_ML_ORG_ID = 'peer_dinner_ml';

export const peerCoordinationActions = {
  upsertProfile: 'UpsertPeerProfile',
  requestConnection: 'RequestPeerConnection',
  respondConnection: 'RespondPeerConnection',
  proposeDinner: 'ProposeDinnerCoordination',
  respondCoordination: 'RespondCoordination',
  computeProposals: 'ComputeCoordinationProposals',
  confirmProposal: 'ConfirmCoordinationProposal',
  cancelSession: 'CancelCoordinationSession',
  expireSession: 'ExpireCoordinationSession',
} as const;

/**
 * Organization-scoped Peer A2A Actions that execute inside `pair_<hash>` or `coord_<sessionId>`
 * collaboration Organizations via `access.forOrganization(...)`. Consumer `/mcp` exposes the
 * dedicated `peer_*` MCP tools (which manage Organization scoping and apply these governed Actions)
 * instead of owner-scoped `action_*` wrappers that cannot select an Organization scope.
 */
export const orgScopedPeerCoordinationActions: ReadonlySet<string> = new Set([
  peerCoordinationActions.requestConnection,
  peerCoordinationActions.respondConnection,
  peerCoordinationActions.proposeDinner,
  peerCoordinationActions.respondCoordination,
  peerCoordinationActions.computeProposals,
  peerCoordinationActions.confirmProposal,
  peerCoordinationActions.cancelSession,
  peerCoordinationActions.expireSession,
]);

export const peerCoordinationFunctionNames = {
  upsertProfile: toFunctionName(peerCoordinationActions.upsertProfile),
  requestConnection: toFunctionName(peerCoordinationActions.requestConnection),
  respondConnection: toFunctionName(peerCoordinationActions.respondConnection),
  proposeDinner: toFunctionName(peerCoordinationActions.proposeDinner),
  respondCoordination: toFunctionName(peerCoordinationActions.respondCoordination),
  computeProposals: toFunctionName(peerCoordinationActions.computeProposals),
  confirmProposal: toFunctionName(peerCoordinationActions.confirmProposal),
  cancelSession: toFunctionName(peerCoordinationActions.cancelSession),
  expireSession: toFunctionName(peerCoordinationActions.expireSession),
  rankDinnerProposals: 'rankCoordinationDinnerProposals',
} as const;

/**
 * Operator / internal-solver-only Peer A2A read-only Functions that operate inside
 * `org:peer_dinner_ml` and must NEVER be granted to consumer `group:eigos-account-actions`
 * or exposed as consumer `/mcp` tools.
 */
export const operatorOnlyPeerCoordinationFunctions: ReadonlySet<string> = new Set([
  peerCoordinationFunctionNames.rankDinnerProposals,
]);

export const ontologyPeerConnectionStatusSchema = z.enum([
  'pending',
  'accepted',
  'declined',
  'blocked',
  'revoked',
]);
export type OntologyPeerConnectionStatus = z.infer<typeof ontologyPeerConnectionStatusSchema>;

export const ontologyParticipantRoleSchema = z.enum(['organizer', 'member', 'guest']);
export type OntologyParticipantRole = z.infer<typeof ontologyParticipantRoleSchema>;

/** Deterministic `PeerProfile` primary key for a single owner. */
export function peerProfileObjectId(owner: string): string {
  return digest(['eigos-peer-profile-v1', owner]);
}

/** Deterministic Foundry allowlisted collaboration Organization ID (`pair_<hash>`) for a peer pair. */
export function pairOrgId(ownerOne: string, ownerTwo: string): string {
  const [ownerA, ownerB] = ownerOne < ownerTwo ? [ownerOne, ownerTwo] : [ownerTwo, ownerOne];
  return `pair_${digest(['eigos-peer-pair-v1', ownerA, ownerB]).slice(0, 32)}`;
}

/** Deterministic Foundry allowlisted collaboration Organization ID (`coord_<sessionId>`) for a coordination session. */
export function coordOrgId(sessionId: string): string {
  return `coord_${sessionId.trim().toLowerCase()}`;
}

/** Projects a CoordinationSession status into the EigosNetwork Commitment lifecycle state. */
export function coordinationStatusToCommitmentState(
  status: z.infer<typeof coordinationStatusSchema>,
): z.infer<typeof commitmentState> {
  switch (status) {
    case 'collecting':
      return 'offered';
    case 'proposed':
      return 'held';
    case 'confirmed':
      return 'confirmed';
    case 'canceled':
      return 'canceled';
    case 'expired':
      return 'expired';
  }
}

// ---------------------------------------------------------------------------
// ObjectType property schemas
// ---------------------------------------------------------------------------

export const peerProfileObjectSchema = z.strictObject({
  id: z.string().min(1).max(128),
  ownerAccountId: z.string().min(1).max(200),
  handle: z.string().regex(peerHandlePattern),
  displayName: z.string().trim().min(1).max(60),
  discoverability: peerDiscoverabilitySchema,
  deliveryMode: z.enum(['inbox', 'a2a_push']),
  federatedEndpointUrl: z.string().max(500).nullable().optional(),
  federatedJwksUri: z.string().max(500).nullable().optional(),
  sharedCapabilities: z.array(peerCapabilitySchema).min(1).max(16),
  defaultDietaryPrefs: dietaryPrefsSchema,
  defaultArea: approxAreaSchema.nullable().optional(),
  createdAt: isoTimestamp,
  updatedAt: isoTimestamp,
});
export type PeerProfileObject = z.infer<typeof peerProfileObjectSchema>;

export const peerConnectionObjectSchema = z.strictObject({
  id: z.uuid(),
  title: z.string().trim().min(1).max(160),
  organizationId: z.string().regex(/^pair_[a-f0-9]{32}$/),
  ownerA: z.string().min(1).max(200),
  ownerB: z.string().min(1).max(200),
  requesterAccountId: z.string().min(1).max(200),
  targetAccountId: z.string().min(1).max(200),
  status: ontologyPeerConnectionStatusSchema,
  scopes: z.array(peerCapabilitySchema).min(1).max(16),
  createdAt: isoTimestamp,
  updatedAt: isoTimestamp,
  respondedAt: isoTimestamp.nullable().optional(),
});
export type PeerConnectionObject = z.infer<typeof peerConnectionObjectSchema>;

export const coordinationSessionObjectSchema = z.strictObject({
  id: z.uuid(),
  title: z.string().trim().min(1).max(120),
  organizationId: z.string().regex(/^coord_[a-z0-9_-]{1,58}$/),
  kind: z.literal('dinner'),
  organizerAccountId: z.string().min(1).max(200),
  status: coordinationStatusSchema,
  state: coordinationStatusSchema,
  commitmentState,
  city: z.string().trim().min(1).max(80),
  durationMinutes: z.number().int().min(30).max(360),
  budgetMin: z.number().int().min(0).max(10_000_000).nullable().optional(),
  budgetMax: z.number().int().min(0).max(10_000_000).nullable().optional(),
  currency: z.string().trim().min(3).max(8),
  windowStart: isoTimestamp,
  windowEnd: isoTimestamp,
  candidateWindows: z.array(freeWindowSchema).min(1).max(14),
  venueCandidates: z.array(venueCandidateSchema).max(25),
  expiresAt: isoTimestamp,
  proposalsJson: z.string(),
  selectedProposalId: z.string().max(128).nullable().optional(),
  confirmedProposalIndex: z.number().int().min(0).max(10).nullable().optional(),
  confirmedTermsDigest: sha256Digest.nullable().optional(),
  termsDigest,
  icsPayload: z.string().nullable().optional(),
  handoffsJson: z.string().nullable().optional(),
  receipts: z.array(observedReceipt).max(20),
  lastComputeInvocationId: z.uuid().nullable().optional(),
  lastModelArtifactDigest: sha256Digest.nullable().optional(),
  lastModelName: trimmedText(120).nullable().optional(),
  lastModelVersion: trimmedText(64).nullable().optional(),
  lastModelBindingId: z.uuid().nullable().optional(),
  createdAt: isoTimestamp,
  updatedAt: isoTimestamp,
});
export type CoordinationSessionObject = z.infer<typeof coordinationSessionObjectSchema>;

export const coordinationParticipantObjectSchema = z.strictObject({
  id: z.uuid(),
  sessionId: z.uuid(),
  organizationId: z.string().regex(/^coord_[a-z0-9_-]{1,58}$/),
  participantOwner: z.string().min(1).max(200),
  displayName: z.string().trim().min(1).max(80),
  handle: z.string().max(40).nullable().optional(),
  role: ontologyParticipantRoleSchema,
  deliveryMode: deliveryModeSchema,
  pushStatus: pushStatusSchema.nullable().optional(),
  responseStatus: participantStatusSchema,
  freeWindows: z.array(freeWindowSchema).max(20).nullable().optional(),
  dietaryPrefs: dietaryPrefsSchema.nullable().optional(),
  approxArea: approxAreaSchema.nullable().optional(),
  selectedProposalId: z.string().max(128).nullable().optional(),
  approvedTermsDigest: sha256Digest.nullable().optional(),
  solverReadGroup: z.literal(PEER_SOLVER_GROUP),
  guestWriteGroup: z.literal(PEER_GUEST_GROUP).nullable().optional(),
  respondedAt: isoTimestamp.nullable().optional(),
  confirmedAt: isoTimestamp.nullable().optional(),
  createdAt: isoTimestamp,
  updatedAt: isoTimestamp,
});
export type CoordinationParticipantObject = z.infer<typeof coordinationParticipantObjectSchema>;

// ---------------------------------------------------------------------------
// Governed Action input schemas
// ---------------------------------------------------------------------------

export const upsertPeerProfileActionInputSchema = z.strictObject({
  handle: peerHandleSchema,
  displayName: z.string().trim().min(1).max(60),
  discoverability: peerDiscoverabilitySchema.optional(),
  sharedCapabilities: z.array(peerCapabilitySchema).min(1).max(16).optional(),
  a2aEndpointUrl: z.string().trim().url().max(500).nullable().optional(),
  a2aJwksUri: z.string().trim().url().max(500).nullable().optional(),
  defaultDietaryPrefs: dietaryPrefsSchema.optional(),
  defaultArea: approxAreaSchema.nullable().optional(),
});

export const requestPeerConnectionActionInputSchema = z
  .strictObject({
    handle: peerHandleSchema.optional(),
    inviteCode: z.string().trim().min(16).max(256).optional(),
    targetOwner: z.string().trim().min(1).max(200).optional(),
    scopes: z.array(peerCapabilitySchema).min(1).max(16).optional(),
  })
  .refine(
    (input) => Boolean(input.handle || input.inviteCode || input.targetOwner),
    { message: 'Provide handle, inviteCode, or targetOwner' },
  );

export const respondPeerConnectionActionInputSchema = z.strictObject({
  connection: objectRefSchema,
  action: peerConnectionActionSchema,
});

export const proposeDinnerCoordinationActionInputSchema = z
  .strictObject({
    sessionId: z.uuid().optional(),
    title: z.string().trim().min(1).max(120),
    city: z.string().trim().min(1).max(80),
    durationMinutes: z.number().int().min(30).max(360).default(120),
    budgetMinorMin: z.number().int().min(0).max(10_000_000).optional(),
    budgetMinorMax: z.number().int().min(0).max(10_000_000).optional(),
    currency: z.string().trim().min(3).max(8).default('CNY'),
    candidateWindows: z.array(freeWindowSchema).min(1).max(14),
    peerHandles: z.array(peerHandleSchema).max(12).default([]),
    guestLabels: z.array(z.string().trim().min(1).max(60)).max(12).default([]),
    guestParticipantIds: z.array(z.uuid()).max(12).optional(),
    hostFreeWindows: z.array(freeWindowSchema).min(1).max(14).optional(),
    hostDietaryPrefs: dietaryPrefsSchema.optional(),
    hostApproxArea: approxAreaSchema.optional(),
    venueCandidates: z.array(venueCandidateSchema).max(25).optional(),
    expiresInHours: z.number().int().min(1).max(336).default(72),
    expiresAt: isoTimestamp.optional(),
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

export const respondCoordinationActionInputSchema = z
  .strictObject({
    session: objectRefSchema,
    status: z.enum(['responded', 'declined']),
    freeWindows: z.array(freeWindowSchema).min(1).max(20).optional(),
    dietaryPrefs: dietaryPrefsSchema.optional(),
    approxArea: approxAreaSchema.optional(),
    participantId: z.uuid().optional(),
  })
  .refine((input) => input.status === 'declined' || (input.freeWindows && input.freeWindows.length > 0), {
    message: 'Provide at least one free window when responding as available',
  });

export const computeCoordinationProposalsActionInputSchema = z.strictObject({
  session: objectRefSchema,
  venueCandidates: z.array(venueCandidateSchema).max(25).optional(),
  endpointName: trimmedText(80).optional(),
  endpointVersion: trimmedText(64).optional(),
});

export const confirmCoordinationProposalActionInputSchema = z.strictObject({
  session: objectRefSchema,
  termsDigest: sha256Digest.optional(),
  approval: commitmentApproval.optional(),
  contact: commitmentContact.optional(),
  participantId: z.uuid().optional(),
  computeInvocationId: z.uuid().optional(),
});

export const cancelCoordinationSessionActionInputSchema = z.strictObject({
  session: objectRefSchema,
  reason: z.string().trim().min(1).max(200).optional(),
  computeInvocationId: z.uuid().optional(),
});

export const expireCoordinationSessionActionInputSchema = z.strictObject({
  session: objectRefSchema,
});

export const rankCoordinationDinnerProposalsInputSchema = z.strictObject({
  session: objectRefSchema,
  venueCandidates: z.array(venueCandidateSchema).max(25).optional(),
  endpointName: trimmedText(80).optional(),
  endpointVersion: trimmedText(64).optional(),
  idempotencyKey: safeIdempotencyKeySchema.optional(),
});
export type RankCoordinationDinnerProposalsInput = z.input<typeof rankCoordinationDinnerProposalsInputSchema>;

const dinnerProposalVenueSummarySchema = z.strictObject({
  id: z.string().min(1).max(120),
  name: z.string().min(1).max(120),
  city: z.string().min(1).max(80),
  district: z.string().min(1).max(80).optional(),
  address: z.string().min(1).max(200).optional(),
  cuisines: z.array(z.string().min(1).max(40)).max(12),
  rating: z.number().finite().min(0).max(5).optional(),
  reviewCount: z.number().int().min(0).max(10_000_000).optional(),
  lat: z.number().finite().min(-90).max(90).optional(),
  lng: z.number().finite().min(-180).max(180).optional(),
  provider: z.string().min(1).max(40).optional(),
  bookingUrl: z.string().max(2000).optional(),
});

/** Maximum supported session size: 1 host + up to 12 consented peers + up to 12 external guests. */
const MAX_COORDINATION_PARTICIPANTS = 25;

const dinnerProposalCommuteSummarySchema = z.strictObject({
  midpoint: z.strictObject({ lat: z.number().finite(), lng: z.number().finite() }).optional(),
  averageKm: z.number().finite().nonnegative().optional(),
  maxKm: z.number().finite().nonnegative().optional(),
  participantCount: z.number().int().nonnegative().optional(),
  participants: z.array(
    z.strictObject({
      participantLabel: z.string().min(1).max(80),
      approxKm: z.number().finite().nonnegative().optional(),
      approxDriveMinutes: z.number().int().nonnegative().optional(),
    }),
  ).max(MAX_COORDINATION_PARTICIPANTS),
});

export const rankedDinnerProposalSchema = z.strictObject({
  proposalIndex: z.number().int().nonnegative().max(20),
  termsDigest: sha256Digest,
  start: isoTimestamp,
  end: isoTimestamp,
  timeZone: z.string().min(1).max(64),
  venue: dinnerProposalVenueSummarySchema,
  estimatedPerPersonMinor: z.number().int().min(0).max(10_000_000),
  currency: z.string().min(3).max(8),
  matchedCuisines: z.array(z.string().min(1).max(40)).max(20),
  respectedExclusions: z.array(z.string().min(1).max(40)).max(40),
  attendanceCount: z.number().int().positive(),
  totalParticipants: z.number().int().positive(),
  missingParticipants: z.array(z.string().min(1).max(80)).max(MAX_COORDINATION_PARTICIPANTS),
  commuteSummary: dinnerProposalCommuteSummarySchema,
});

export const rankCoordinationDinnerProposalsResultSchema = z.strictObject({
  session: objectRefSchema,
  sessionId: z.uuid(),
  revision: z.number().int().positive(),
  topCandidateIndex: z.number().int().nonnegative().max(100),
  topTermsDigest: sha256Digest,
  proposals: z.array(rankedDinnerProposalSchema).min(1).max(3),
  rankedCandidates: z.array(rankedPeerDinnerCandidateSchema).min(1).max(20),
  computeProvenance: computeProvenanceSchema,
});
export type RankCoordinationDinnerProposalsResult = z.infer<typeof rankCoordinationDinnerProposalsResultSchema>;

// ---------------------------------------------------------------------------
// Ontology slice definition
// ---------------------------------------------------------------------------

const peerDeps = {
  objectTypes: [
    peerProfileType,
    peerConnectionType,
    coordinationSessionType,
    coordinationParticipantType,
  ],
  linkTypes: [coordinationSessionParticipantsLink],
};

const peerProfileDef = defineObject({
  apiName: peerProfileType,
  displayName: 'Peer Agent Profile',
  description:
    'Owner-isolated Peer A2A discovery profile holding handle, display name, discoverability, federated push endpoint, capabilities, and coarse privacy-bounded defaults.',
  scope: 'owner',
  titleProperty: 'displayName',
  schema: peerProfileObjectSchema,
});

const peerConnectionDef = defineObject({
  apiName: peerConnectionType,
  displayName: 'Peer Connection',
  description:
    'Bilateral consented Peer A2A connection scoped strictly to its pair_<hash> collaboration Organization so non-members have zero visibility.',
  scope: 'organization',
  titleProperty: 'title',
  schema: peerConnectionObjectSchema,
});

const coordinationSessionDef = defineObject({
  apiName: coordinationSessionType,
  displayName: 'Coordination Session',
  description:
    'Multi-party Peer A2A dinner coordination session scoped to its coord_<sessionId> collaboration Organization, implementing NetCommitment with Machinery state logs and expiry SLA.',
  scope: 'organization',
  titleProperty: 'title',
  schema: coordinationSessionObjectSchema,
  interfaces: {
    NetCommitment: {
      properties: {
        state: 'commitmentState',
        termsDigest: 'termsDigest',
        expiresAt: 'expiresAt',
        receipts: 'receipts',
      },
      links: {},
      actions: {
        confirm: {
          action: peerCoordinationActions.confirmProposal,
          parameters: { commitment: 'session', approval: 'approval', contact: 'contact' },
        },
        cancel: {
          action: peerCoordinationActions.cancelSession,
          parameters: { commitment: 'session', reason: 'reason' },
        },
        reconcile: {
          action: peerCoordinationActions.computeProposals,
          parameters: { commitment: 'session' },
        },
      },
    },
  },
});

const coordinationParticipantDef = defineObject({
  apiName: coordinationParticipantType,
  displayName: 'Coordination Participant',
  description:
    'Participant state within a coord_<sessionId> coordination Organization. Private availability, dietary preferences, and coarse area are protected by native Foundry Property Security Policies (PSP).',
  scope: 'organization',
  titleProperty: 'displayName',
  schema: coordinationParticipantObjectSchema,
});

// Mark internal ML provenance properties hidden on CoordinationSession (ZERO PSP, ZERO feature vectors).
for (const propName of [
  'lastComputeInvocationId',
  'lastModelArtifactDigest',
  'lastModelName',
  'lastModelVersion',
  'lastModelBindingId',
] as const) {
  coordinationSessionDef.properties[propName]!.renderHints = { visibility: 'hidden' };
  coordinationSessionDef.properties[propName]!.classification = { sensitivity: 'INTERNAL', compartments: [] };
}

// Mark internal PSP group-tag properties hidden in UI/render hints.
coordinationParticipantDef.properties.solverReadGroup!.renderHints = { visibility: 'hidden' };
coordinationParticipantDef.properties.solverReadGroup!.classification = { sensitivity: 'INTERNAL', compartments: [] };
coordinationParticipantDef.properties.guestWriteGroup!.renderHints = { visibility: 'hidden' };
coordinationParticipantDef.properties.guestWriteGroup!.classification = { sensitivity: 'INTERNAL', compartments: [] };

const actionSpecs = [
  {
    apiName: peerCoordinationActions.upsertProfile,
    description:
      'Create or update the authenticated owner’s PeerProfile with handle uniqueness verification, SSRF-safe HTTPS endpoint validation, and coarse area quantization.',
    parameters: upsertPeerProfileActionInputSchema,
    objectParameters: {} as Record<string, string>,
  },
  {
    apiName: peerCoordinationActions.requestConnection,
    description:
      'Request a bilateral PeerConnection (by contacts_only handle or one-time invite code redemption) inside its deterministic pair_<hash> collaboration Organization.',
    parameters: requestPeerConnectionActionInputSchema,
    objectParameters: {} as Record<string, string>,
  },
  {
    apiName: peerCoordinationActions.respondConnection,
    description:
      'Accept, decline, block, or revoke a PeerConnection inside its pair_<hash> collaboration Organization.',
    parameters: respondPeerConnectionActionInputSchema,
    objectParameters: { connection: peerConnectionType } as Record<string, string>,
  },
  {
    apiName: peerCoordinationActions.proposeDinner,
    description:
      'Create a multi-party dinner CoordinationSession and its CoordinationParticipant records inside a dedicated coord_<sessionId> collaboration Organization.',
    parameters: proposeDinnerCoordinationActionInputSchema,
    objectParameters: {} as Record<string, string>,
  },
  {
    apiName: peerCoordinationActions.respondCoordination,
    description:
      'Submit a participant’s privacy-bounded free windows, dietary preferences, and coarse area (or decline) for a CoordinationSession.',
    parameters: respondCoordinationActionInputSchema,
    objectParameters: { session: coordinationSessionType } as Record<string, string>,
  },
  {
    apiName: peerCoordinationActions.computeProposals,
    description:
      'Compute deterministic Top-3 dinner proposals with canonical SHA-256 termsDigest values using governed server-side PSP solver access and optional live venue discovery.',
    parameters: computeCoordinationProposalsActionInputSchema,
    objectParameters: { session: coordinationSessionType } as Record<string, string>,
  },
  {
    apiName: peerCoordinationActions.confirmProposal,
    description:
      'Record a participant’s confirmation for an exact proposal termsDigest. Unanimous confirmation locks the session, emits RFC 5545 .ics, and generates Route 1 handoffs.',
    parameters: confirmCoordinationProposalActionInputSchema,
    objectParameters: { session: coordinationSessionType } as Record<string, string>,
  },
  {
    apiName: peerCoordinationActions.cancelSession,
    description:
      'Cancel a CoordinationSession (organizer only) and revoke any active guest access tokens.',
    parameters: cancelCoordinationSessionActionInputSchema,
    objectParameters: { session: coordinationSessionType } as Record<string, string>,
  },
  {
    apiName: peerCoordinationActions.expireSession,
    description:
      'Idempotently expire an unconfirmed CoordinationSession past its expiresAt deadline and revoke active guest tokens.',
    parameters: expireCoordinationSessionActionInputSchema,
    objectParameters: { session: coordinationSessionType } as Record<string, string>,
  },
] as const;

export const peerCoordinationDefinition: Pick<
  OntologyDocument,
  'objectTypes' | 'linkTypes' | 'functionTypes' | 'actionTypes'
> = {
  objectTypes: [
    peerProfileDef,
    peerConnectionDef,
    coordinationSessionDef,
    coordinationParticipantDef,
  ],
  linkTypes: [
    defineLink({
      apiName: coordinationSessionParticipantsLink,
      description: 'Participants invited to or participating in a Peer A2A CoordinationSession.',
      from: { type: coordinationSessionType, name: 'participants', cardinality: 'many' },
      to: { type: coordinationParticipantType, name: 'session', cardinality: 'one' },
    }),
  ],
  functionTypes: [
    ...actionSpecs.map((spec) => ({
      apiName: toFunctionName(spec.apiName),
      description: spec.description,
      parameters: jsonSchema(spec.parameters),
      returns: jsonSchema(objectRefSchema),
      edits: true,
      dependencies: peerDeps,
    })),
    {
      apiName: peerCoordinationFunctionNames.rankDinnerProposals,
      description:
        'Generate constraint-checked multi-party dinner (time slot × venue) candidates via governed server-side PSP solver access, extract strictly 10 anonymized aggregate features (zero PSP), and rank them via the governed Foundry ML ComputeRegistry endpoint (eigos-peer-dinner-ranker) with full immutable model provenance.',
      parameters: jsonSchema(rankCoordinationDinnerProposalsInputSchema),
      returns: jsonSchema(rankCoordinationDinnerProposalsResultSchema),
      dependencies: peerDeps,
    },
  ],
  actionTypes: actionSpecs.map((spec) => ({
    apiName: spec.apiName,
    description: spec.description,
    parameters: jsonSchema(spec.parameters),
    objectParameters: { ...spec.objectParameters },
    submissionCriteria: [],
    function: toFunctionName(spec.apiName),
  })),
};

export const peerCoordinationAccountResources = new Set<string>([
  `Eigos/object/${peerProfileType}`,
  `Eigos/object/${peerConnectionType}`,
  `Eigos/object/${coordinationSessionType}`,
  `Eigos/object/${coordinationParticipantType}`,
  `Eigos/object/${coordinationSessionStateLogType}`,
  ...Object.values(peerCoordinationActions).map((name) => `Eigos/action/${name}`),
  ...Object.values(peerCoordinationFunctionNames)
    .filter((name) => !operatorOnlyPeerCoordinationFunctions.has(name))
    .map((name) => `Eigos/function/${name}`),
]);
