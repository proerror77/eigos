import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { Conflict, InvalidInput, NotFound, PermissionDenied } from '../../core/identity.js';
import type { Database } from '../../runtime/database.js';
import { buildDinnerIcs } from './ics.js';
import { dispatchPeerA2aPush, validatePeerEndpoints, type PeerA2aInquiryPayload } from './push.js';
import {
  buildCoordinationHandoffs,
  computeCoarseMidpoint,
  mergeDietaryAndBudget,
  solveDinnerProposals,
  type SolverParticipantInput,
} from './solver.js';
import {
  DEFAULT_PEER_CAPABILITIES,
  acceptPeerInviteInputSchema,
  cancelCoordinationSessionInputSchema,
  computeCoordinationProposalsInputSchema,
  confirmCoordinationProposalInputSchema,
  confirmGuestCoordinationProposalInputSchema,
  createPeerInviteInputSchema,
  discoverPeerAgentsInputSchema,
  normalizePeerHandle,
  proposeDinnerCoordinationInputSchema,
  quantizeApproxArea,
  requestPeerConnectionInputSchema,
  respondPeerConnectionInputSchema,
  submitCoordinationResponseInputSchema,
  submitGuestCoordinationResponseInputSchema,
  upsertPeerProfileInputSchema,
  venueCandidateSchema,
  type AcceptPeerInviteInput,
  type ApproxArea,
  type CancelCoordinationSessionInput,
  type ComputeCoordinationProposalsInput,
  type ConfirmCoordinationProposalInput,
  type ConfirmGuestCoordinationProposalInput,
  type CoordinationHandoffs,
  type CoordinationParticipantView,
  type CoordinationSessionView,
  type CoordinationStatus,
  type CreatePeerInviteInput,
  type DeliveryMode,
  type DietaryPrefs,
  type DinnerProposal,
  type DiscoverPeerAgentsInput,
  type FreeWindow,
  type GuestCoordinationView,
  type GuestInviteLink,
  type ParticipantRole,
  type ParticipantStatus,
  type PeerAgentCard,
  type PeerConnectionStatus,
  type PeerConnectionView,
  type PeerDiscoverability,
  type PeerProfileView,
  type ProposeDinnerCoordinationInput,
  type ProposeDinnerCoordinationResult,
  type PushStatus,
  type RequestPeerConnectionInput,
  type RespondPeerConnectionInput,
  type SubmitCoordinationResponseInput,
  type SubmitGuestCoordinationResponseInput,
  type UpsertPeerProfileInput,
  type VenueCandidate,
} from './types.js';
import {
  LIVE_VENUE_DEFAULT_LIMIT,
  type VenueDiscoveryProvider,
  type VenueDiscoveryQuery,
} from './venue-discovery.js';

export interface PeerVenueQuery {
  city: string;
  district?: string;
  midpoint?: { lat: number; lng: number };
  preferredCuisines: string[];
  hardExclusions: string[];
  maxBudgetMinor?: number;
  currency: string;
}

export type PeerVenueProvider = (query: PeerVenueQuery) => Promise<VenueCandidate[]>;

export interface PeerA2AServiceOptions {
  publicUrl?: string;
  allowLoopbackHttp?: boolean;
  venueDiscovery?: VenueDiscoveryProvider;
  /** @deprecated Prefer `venueDiscovery`; kept for backward compatibility. */
  venueProvider?: PeerVenueProvider;
  now?: () => Date;
}

interface PeerProfileRow {
  owner: string;
  handle: string;
  display_name: string;
  discoverability: PeerDiscoverability;
  shared_capabilities: string[];
  a2a_endpoint_url: string | null;
  a2a_jwks_uri: string | null;
  default_dietary_prefs: DietaryPrefs;
  default_area: ApproxArea | null;
  created_at: Date;
  updated_at: Date;
}

interface PeerConnectionRow {
  id: string;
  owner_a: string;
  owner_b: string | null;
  requested_by: string;
  status: PeerConnectionStatus;
  invite_code_hash: string | null;
  invite_expires_at: Date | null;
  scopes: string[];
  created_at: Date;
  updated_at: Date;
}

interface CoordinationSessionRow {
  id: string;
  host_owner: string;
  participant_owners: string[];
  guest_token_hashes: string[];
  kind: 'dinner';
  title: string;
  city: string;
  duration_minutes: number;
  budget_minor_min: number | null;
  budget_minor_max: number | null;
  currency: string;
  candidate_windows: FreeWindow[];
  venue_candidates: VenueCandidate[];
  status: CoordinationStatus;
  proposals: DinnerProposal[];
  confirmed_proposal_index: number | null;
  confirmed_terms_digest: string | null;
  ics_content: string | null;
  handoffs: CoordinationHandoffs | null;
  expires_at: Date;
  created_at: Date;
  updated_at: Date;
}

interface CoordinationParticipantRow {
  id: string;
  session_id: string;
  participant_owner: string | null;
  guest_token_hash: string | null;
  guest_token_expires_at: Date | null;
  display_label: string;
  role: ParticipantRole;
  delivery_mode: DeliveryMode;
  push_status: PushStatus | null;
  status: ParticipantStatus;
  free_windows: FreeWindow[] | null;
  dietary_prefs: DietaryPrefs | null;
  approx_area: ApproxArea | null;
  approved_terms_digest: string | null;
  responded_at: Date | null;
  confirmed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export function hashPeerSecretToken(rawToken: string): string {
  return createHash('sha256').update(rawToken).digest('hex');
}

export function generatePeerSecretToken(): { raw: string; hash: string } {
  const raw = randomBytes(32).toString('base64url');
  return { raw, hash: hashPeerSecretToken(raw) };
}

function canonicalPair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

function isPgUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === '23505';
}

function toProfileView(row: PeerProfileRow): PeerProfileView {
  return {
    owner: row.owner,
    handle: row.handle,
    displayName: row.display_name,
    discoverability: row.discoverability,
    sharedCapabilities: Array.isArray(row.shared_capabilities) ? [...row.shared_capabilities] : [],
    a2aEndpointUrl: row.a2a_endpoint_url,
    a2aJwksUri: row.a2a_jwks_uri,
    deliveryMode: row.a2a_endpoint_url ? 'a2a_push' : 'inbox',
    defaultDietaryPrefs: row.default_dietary_prefs ?? {},
    defaultArea: row.default_area ?? null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function toSolverParticipants(rows: readonly CoordinationParticipantRow[]): SolverParticipantInput[] {
  return rows.map((row) => ({
    id: row.id,
    displayLabel: row.display_label,
    role: row.role,
    declined: row.status === 'declined',
    freeWindows: row.free_windows,
    dietaryPrefs: row.dietary_prefs,
    approxArea: row.approx_area,
  }));
}

function toSessionView(
  session: CoordinationSessionRow,
  participants: readonly CoordinationParticipantRow[],
  viewerOwner: string,
): CoordinationSessionView {
  const selfRow = participants.find((p) => p.participant_owner === viewerOwner) ?? null;
  const participantViews: CoordinationParticipantView[] = participants.map((p) => {
    const isSelf = p.participant_owner === viewerOwner;
    return {
      id: p.id,
      displayLabel: p.display_label,
      role: p.role,
      deliveryMode: p.delivery_mode,
      pushStatus: p.push_status,
      status: p.status,
      hasResponded: p.status !== 'invited',
      approvedTermsDigest: p.approved_terms_digest,
      respondedAt: p.responded_at ? p.responded_at.toISOString() : null,
      confirmedAt: p.confirmed_at ? p.confirmed_at.toISOString() : null,
      ...(isSelf
        ? {
            isSelf: true,
            freeWindows: p.free_windows,
            dietaryPrefs: p.dietary_prefs,
            approxArea: p.approx_area,
          }
        : {}),
    };
  });

  return {
    id: session.id,
    kind: session.kind,
    title: session.title,
    city: session.city,
    durationMinutes: session.duration_minutes,
    budgetMinorMin: session.budget_minor_min,
    budgetMinorMax: session.budget_minor_max,
    currency: session.currency,
    candidateWindows: session.candidate_windows,
    status: session.status,
    isHost: session.host_owner === viewerOwner,
    myParticipantId: selfRow?.id ?? null,
    myStatus: selfRow?.status ?? null,
    proposals: session.proposals ?? [],
    confirmedProposalIndex: session.confirmed_proposal_index,
    confirmedTermsDigest: session.confirmed_terms_digest,
    icsContent: session.ics_content,
    handoffs: session.handoffs,
    participants: participantViews,
    expiresAt: session.expires_at.toISOString(),
    createdAt: session.created_at.toISOString(),
    updatedAt: session.updated_at.toISOString(),
  };
}

function toGuestView(
  session: CoordinationSessionRow,
  participants: readonly CoordinationParticipantRow[],
  guestRow: CoordinationParticipantRow,
): GuestCoordinationView {
  const myRideHandoff =
    session.handoffs?.rides.find((ride) => ride.participantId === guestRow.id) ?? null;

  return {
    sessionId: session.id,
    kind: session.kind,
    title: session.title,
    city: session.city,
    durationMinutes: session.duration_minutes,
    budgetMinorMin: session.budget_minor_min,
    budgetMinorMax: session.budget_minor_max,
    currency: session.currency,
    candidateWindows: session.candidate_windows,
    status: session.status,
    guest: {
      participantId: guestRow.id,
      displayLabel: guestRow.display_label,
      status: guestRow.status,
      freeWindows: guestRow.free_windows,
      dietaryPrefs: guestRow.dietary_prefs,
      approxArea: guestRow.approx_area,
      approvedTermsDigest: guestRow.approved_terms_digest,
      respondedAt: guestRow.responded_at ? guestRow.responded_at.toISOString() : null,
      confirmedAt: guestRow.confirmed_at ? guestRow.confirmed_at.toISOString() : null,
    },
    participantSummary: participants.map((p) => ({
      displayLabel: p.display_label,
      role: p.role,
      status: p.status,
    })),
    proposals: session.proposals ?? [],
    confirmedProposalIndex: session.confirmed_proposal_index,
    confirmedTermsDigest: session.confirmed_terms_digest,
    icsContent: session.ics_content,
    restaurantHandoff: session.handoffs?.restaurant ?? null,
    myRideHandoff,
    expiresAt: session.expires_at.toISOString(),
  };
}

/**
 * Peer Agent-to-Agent (A2A) Discovery, Consent, Dual-Mode Coordination Broker & Multi-User Dinner Service.
 *
 * Security invariants:
 * - Zero runtime DDL (tables and RLS policies must be provisioned via db:init / db:upgrade / vm-role).
 * - Never overrides `eigos.owner` when `db.ownerIsolation` is active.
 * - Never persists raw calendar titles or exact street addresses; coordinates are quantized to ~1km.
 * - Stores invite codes and guest tokens strictly as SHA-256 hex digests.
 */
export class PeerA2AService {
  private readonly publicUrl: string;
  private readonly allowLoopbackHttp: boolean;
  private readonly venueDiscovery?: VenueDiscoveryProvider;
  private readonly nowFn: () => Date;

  constructor(private readonly db: Database, options: PeerA2AServiceOptions = {}) {
    this.publicUrl = (options.publicUrl ?? 'https://eigos.mandonothing.com').replace(/\/+$/, '');
    this.allowLoopbackHttp = options.allowLoopbackHttp ?? db.sandboxEnabled;
    this.venueDiscovery = options.venueDiscovery
      ?? (options.venueProvider
        ? {
            discoverVenues: (query: VenueDiscoveryQuery) =>
              options.venueProvider!({
                city: query.city,
                ...(query.district ? { district: query.district } : {}),
                ...(query.centerLat !== undefined && query.centerLng !== undefined
                  ? { midpoint: { lat: query.centerLat, lng: query.centerLng } }
                  : {}),
                preferredCuisines: query.preferredCuisines,
                hardExclusions: query.hardExclusions,
                ...(query.maxBudgetMinor !== undefined ? { maxBudgetMinor: query.maxBudgetMinor } : {}),
                currency: query.currency,
              }),
          }
        : undefined);
    this.nowFn = options.now ?? (() => new Date());
  }

  private get schema(): string {
    return this.db.schema;
  }

  private async inOwnerTx<T>(owner: string, fn: (client: PoolClient) => Promise<T>): Promise<T> {
    return this.db.transaction(async (client) => {
      if (!this.db.ownerIsolation) {
        await this.db.query(`SELECT pg_catalog.set_config('eigos.owner', $1, true)`, [owner], client);
      }
      return fn(client);
    });
  }

  private async inGuestTx<T>(tokenHash: string, fn: (client: PoolClient) => Promise<T>): Promise<T> {
    return this.db.transaction(async (client) => {
      await this.db.query(
        `SELECT pg_catalog.set_config('eigos.peer_guest_token_hash', $1, true)`,
        [tokenHash],
        client,
      );
      return fn(client);
    });
  }

  // ---------------------------------------------------------------------------
  // 1. Peer Profiles & Consented Connections
  // ---------------------------------------------------------------------------

  async upsertPeerProfile(owner: string, rawInput: UpsertPeerProfileInput): Promise<PeerProfileView> {
    const input = upsertPeerProfileInputSchema.parse(rawInput);
    const normalizedHandle = normalizePeerHandle(input.handle);
    const a2aEndpointUrl = input.a2aEndpointUrl ?? null;
    const a2aJwksUri = input.a2aJwksUri ?? null;
    validatePeerEndpoints(a2aEndpointUrl, a2aJwksUri, this.allowLoopbackHttp);

    const discoverability = input.discoverability ?? 'contacts_only';
    const sharedCapabilities = [...new Set(input.sharedCapabilities ?? [...DEFAULT_PEER_CAPABILITIES])];
    const defaultDietaryPrefs = input.defaultDietaryPrefs ?? {};
    const defaultArea = quantizeApproxArea(input.defaultArea);

    try {
      return await this.inOwnerTx(owner, async (client) => {
        const result = await this.db.query<PeerProfileRow>(
          `
          INSERT INTO ${this.schema}.peer_profiles (
            owner, handle, display_name, discoverability, shared_capabilities,
            a2a_endpoint_url, a2a_jwks_uri, default_dietary_prefs, default_area, updated_at
          )
          VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8::jsonb, $9::jsonb, now())
          ON CONFLICT (owner) DO UPDATE SET
            handle = EXCLUDED.handle,
            display_name = EXCLUDED.display_name,
            discoverability = EXCLUDED.discoverability,
            shared_capabilities = EXCLUDED.shared_capabilities,
            a2a_endpoint_url = EXCLUDED.a2a_endpoint_url,
            a2a_jwks_uri = EXCLUDED.a2a_jwks_uri,
            default_dietary_prefs = EXCLUDED.default_dietary_prefs,
            default_area = EXCLUDED.default_area,
            updated_at = now()
          RETURNING *
          `,
          [
            owner,
            normalizedHandle,
            input.displayName,
            discoverability,
            JSON.stringify(sharedCapabilities),
            a2aEndpointUrl,
            a2aJwksUri,
            JSON.stringify(defaultDietaryPrefs),
            defaultArea ? JSON.stringify(defaultArea) : null,
          ],
          client,
        );
        return toProfileView(result.rows[0]!);
      });
    } catch (error) {
      if (isPgUniqueViolation(error)) {
        throw new Conflict(`Handle @${normalizedHandle} is already taken`);
      }
      throw error;
    }
  }

  async getPeerProfile(owner: string): Promise<PeerProfileView | null> {
    return this.inOwnerTx(owner, async (client) => {
      const result = await this.db.query<PeerProfileRow>(
        `SELECT * FROM ${this.schema}.peer_profiles WHERE owner = $1`,
        [owner],
        client,
      );
      return result.rows[0] ? toProfileView(result.rows[0]) : null;
    });
  }

  async createPeerInvite(
    owner: string,
    rawInput: CreatePeerInviteInput = {},
  ): Promise<{
    connectionId: string;
    inviteCode: string;
    inviteUrl: string;
    scopes: string[];
    expiresAt: string;
  }> {
    const input = createPeerInviteInputSchema.parse(rawInput);
    const scopes = [...new Set(input.scopes ?? [...DEFAULT_PEER_CAPABILITIES])];
    const ttlHours = input.ttlHours ?? 72;
    const expiresAt = new Date(this.nowFn().getTime() + ttlHours * 3600_000);
    const { raw, hash } = generatePeerSecretToken();
    const id = randomUUID();

    await this.inOwnerTx(owner, async (client) => {
      await this.db.query(
        `
        INSERT INTO ${this.schema}.peer_connections (
          id, owner_a, owner_b, requested_by, status, invite_code_hash, invite_expires_at, scopes
        )
        VALUES ($1, $2, NULL, $2, 'invite_open', $3, $4, $5::jsonb)
        `,
        [id, owner, hash, expiresAt, JSON.stringify(scopes)],
        client,
      );
    });

    return {
      connectionId: id,
      inviteCode: raw,
      inviteUrl: `${this.publicUrl}/account?peer_invite=${encodeURIComponent(raw)}`,
      scopes,
      expiresAt: expiresAt.toISOString(),
    };
  }

  async acceptPeerInvite(owner: string, rawInput: AcceptPeerInviteInput): Promise<PeerConnectionView> {
    const input = acceptPeerInviteInputSchema.parse(rawInput);
    const codeHash = hashPeerSecretToken(input.code);
    const now = this.nowFn();

    return this.inOwnerTx(owner, async (client) => {
      await this.db.query(
        `SELECT pg_catalog.set_config('eigos.peer_invite_hash', $1, true)`,
        [codeHash],
        client,
      );

      const inviteResult = await this.db.query<PeerConnectionRow>(
        `
        SELECT * FROM ${this.schema}.peer_connections
        WHERE invite_code_hash = $1
        FOR UPDATE
        `,
        [codeHash],
        client,
      );
      const invite = inviteResult.rows[0];
      if (!invite || invite.status !== 'invite_open') {
        throw new NotFound('Peer invite link is invalid or has already been used');
      }
      if (invite.invite_expires_at && invite.invite_expires_at.getTime() <= now.getTime()) {
        throw new Conflict('Peer invite link has expired');
      }
      const inviter = invite.owner_a;
      if (inviter === owner) {
        throw new InvalidInput('You cannot accept your own peer invite link');
      }

      const [ownerA, ownerB] = canonicalPair(inviter, owner);
      const existingResult = await this.db.query<PeerConnectionRow>(
        `
        SELECT * FROM ${this.schema}.peer_connections
        WHERE owner_a = $1 AND owner_b = $2
        FOR UPDATE
        `,
        [ownerA, ownerB],
        client,
      );
      const existing = existingResult.rows[0];
      let finalRow: PeerConnectionRow;

      if (existing) {
        if (existing.status === 'blocked') {
          throw new PermissionDenied('Connection with this peer is blocked');
        }
        const mergedScopes = [...new Set([...(existing.scopes ?? []), ...(invite.scopes ?? [])])];
        await this.db.query(`DELETE FROM ${this.schema}.peer_connections WHERE id = $1`, [invite.id], client);
        const updated = await this.db.query<PeerConnectionRow>(
          `
          UPDATE ${this.schema}.peer_connections
          SET status = 'accepted', scopes = $2::jsonb, updated_at = now()
          WHERE id = $1
          RETURNING *
          `,
          [existing.id, JSON.stringify(mergedScopes)],
          client,
        );
        finalRow = updated.rows[0]!;
      } else {
        const updated = await this.db.query<PeerConnectionRow>(
          `
          UPDATE ${this.schema}.peer_connections
          SET owner_a = $2, owner_b = $3, status = 'accepted', updated_at = now()
          WHERE id = $1
          RETURNING *
          `,
          [invite.id, ownerA, ownerB],
          client,
        );
        finalRow = updated.rows[0]!;
      }

      await this.db.query(`SELECT pg_catalog.set_config('eigos.peer_invite_hash', '', true)`, [], client);
      return this.buildConnectionView(client, owner, finalRow);
    });
  }

  async requestPeerConnection(owner: string, rawInput: RequestPeerConnectionInput): Promise<PeerConnectionView> {
    const input = requestPeerConnectionInputSchema.parse(rawInput);
    const normalizedHandle = normalizePeerHandle(input.handle);
    const scopes = [...new Set(input.scopes ?? [...DEFAULT_PEER_CAPABILITIES])];

    return this.inOwnerTx(owner, async (client) => {
      await this.db.query(
        `SELECT pg_catalog.set_config('eigos.peer_lookup_handle', $1, true)`,
        [normalizedHandle],
        client,
      );
      const targetResult = await this.db.query<{
        owner: string;
        handle: string;
        display_name: string;
        discoverability: PeerDiscoverability;
      }>(
        `
        SELECT owner, handle, display_name, discoverability
        FROM ${this.schema}.peer_profiles
        WHERE handle = $1
        `,
        [normalizedHandle],
        client,
      );
      await this.db.query(`SELECT pg_catalog.set_config('eigos.peer_lookup_handle', '', true)`, [], client);

      const target = targetResult.rows[0];
      if (!target) {
        throw new NotFound('Peer handle is unavailable for direct connection requests');
      }
      if (target.owner === owner) {
        throw new InvalidInput('You cannot send a peer connection request to yourself');
      }

      const [ownerA, ownerB] = canonicalPair(owner, target.owner);
      const existingResult = await this.db.query<PeerConnectionRow>(
        `
        SELECT * FROM ${this.schema}.peer_connections
        WHERE owner_a = $1 AND owner_b = $2
        FOR UPDATE
        `,
        [ownerA, ownerB],
        client,
      );
      const existing = existingResult.rows[0];
      let finalRow: PeerConnectionRow;

      if (existing) {
        if (existing.status === 'blocked') {
          throw new PermissionDenied('Connection with this peer is blocked');
        }
        if (existing.status === 'accepted') {
          finalRow = existing;
        } else if (existing.status === 'pending' && existing.requested_by !== owner) {
          // Mutual request automatically becomes accepted.
          const mergedScopes = [...new Set([...(existing.scopes ?? []), ...scopes])];
          const updated = await this.db.query<PeerConnectionRow>(
            `
            UPDATE ${this.schema}.peer_connections
            SET status = 'accepted', scopes = $2::jsonb, updated_at = now()
            WHERE id = $1
            RETURNING *
            `,
            [existing.id, JSON.stringify(mergedScopes)],
            client,
          );
          finalRow = updated.rows[0]!;
        } else if (existing.status === 'pending') {
          finalRow = existing;
        } else {
          // Re-request after decline or revoke (only if target permits contacts_only).
          if (target.discoverability !== 'contacts_only') {
            throw new NotFound('Peer handle is unavailable for direct connection requests');
          }
          const updated = await this.db.query<PeerConnectionRow>(
            `
            UPDATE ${this.schema}.peer_connections
            SET status = 'pending', requested_by = $2, scopes = $3::jsonb, updated_at = now()
            WHERE id = $1
            RETURNING *
            `,
            [existing.id, owner, JSON.stringify(scopes)],
            client,
          );
          finalRow = updated.rows[0]!;
        }
      } else {
        if (target.discoverability !== 'contacts_only') {
          throw new NotFound('Peer handle is unavailable for direct connection requests');
        }
        const inserted = await this.db.query<PeerConnectionRow>(
          `
          INSERT INTO ${this.schema}.peer_connections (
            id, owner_a, owner_b, requested_by, status, scopes
          )
          VALUES ($1, $2, $3, $4, 'pending', $5::jsonb)
          RETURNING *
          `,
          [randomUUID(), ownerA, ownerB, owner, JSON.stringify(scopes)],
          client,
        );
        finalRow = inserted.rows[0]!;
      }

      return this.buildConnectionView(client, owner, finalRow, {
        handle: target.handle,
        displayName: target.display_name,
      });
    });
  }

  async respondPeerConnection(owner: string, rawInput: RespondPeerConnectionInput): Promise<PeerConnectionView> {
    const input = respondPeerConnectionInputSchema.parse(rawInput);

    return this.inOwnerTx(owner, async (client) => {
      const res = await this.db.query<PeerConnectionRow>(
        `SELECT * FROM ${this.schema}.peer_connections WHERE id = $1 FOR UPDATE`,
        [input.connectionId],
        client,
      );
      const row = res.rows[0];
      if (!row || (row.owner_a !== owner && row.owner_b !== owner)) {
        throw new NotFound('Peer connection not found');
      }

      if (row.status === 'invite_open') {
        if (input.action === 'revoke' && row.owner_a === owner) {
          await this.db.query(`DELETE FROM ${this.schema}.peer_connections WHERE id = $1`, [row.id], client);
          return {
            id: row.id,
            status: 'revoked',
            requestedByMe: true,
            scopes: row.scopes ?? [],
            inviteExpiresAt: row.invite_expires_at ? row.invite_expires_at.toISOString() : null,
            createdAt: row.created_at.toISOString(),
            updatedAt: this.nowFn().toISOString(),
          };
        }
        throw new Conflict('Open invite links can only be revoked by their creator');
      }

      if (input.action === 'accept' || input.action === 'decline') {
        if (row.status !== 'pending') {
          throw new Conflict(`Cannot ${input.action} a connection in status ${row.status}`);
        }
        if (row.requested_by === owner) {
          throw new PermissionDenied(`Only the recipient can ${input.action} a pending connection request`);
        }
      } else if (input.action === 'revoke') {
        if (row.status !== 'accepted' && row.status !== 'pending') {
          throw new Conflict(`Cannot revoke a connection in status ${row.status}`);
        }
      }

      const nextStatus: PeerConnectionStatus =
        input.action === 'accept'
          ? 'accepted'
          : input.action === 'decline'
            ? 'declined'
            : input.action === 'block'
              ? 'blocked'
              : 'revoked';

      const updated = await this.db.query<PeerConnectionRow>(
        `
        UPDATE ${this.schema}.peer_connections
        SET status = $2,
            requested_by = CASE WHEN $2 = 'blocked' THEN $3 ELSE requested_by END,
            updated_at = now()
        WHERE id = $1
        RETURNING *
        `,
        [row.id, nextStatus, owner],
        client,
      );
      return this.buildConnectionView(client, owner, updated.rows[0]!);
    });
  }

  async listPeerConnections(owner: string): Promise<PeerConnectionView[]> {
    return this.inOwnerTx(owner, async (client) => {
      const res = await this.db.query<PeerConnectionRow>(
        `
        SELECT * FROM ${this.schema}.peer_connections
        WHERE owner_a = $1 OR owner_b = $1
        ORDER BY updated_at DESC
        `,
        [owner],
        client,
      );
      const views: PeerConnectionView[] = [];
      for (const row of res.rows) {
        views.push(await this.buildConnectionView(client, owner, row));
      }
      return views;
    });
  }

  async discoverPeerAgents(owner: string, rawInput: DiscoverPeerAgentsInput = {}): Promise<PeerAgentCard[]> {
    const input = discoverPeerAgentsInputSchema.parse(rawInput);

    return this.inOwnerTx(owner, async (client) => {
      const res = await this.db.query<{
        handle: string;
        display_name: string;
        shared_capabilities: string[];
        a2a_endpoint_url: string | null;
        default_area: ApproxArea | null;
      }>(
        `
        SELECT p.handle, p.display_name, p.shared_capabilities, p.a2a_endpoint_url, p.default_area
        FROM ${this.schema}.peer_connections c
        JOIN ${this.schema}.peer_profiles p
          ON p.owner = CASE WHEN c.owner_a = $1 THEN c.owner_b ELSE c.owner_a END
        WHERE c.status = 'accepted'
          AND (c.owner_a = $1 OR c.owner_b = $1)
        ORDER BY p.handle ASC
        `,
        [owner],
        client,
      );

      const queryLower = input.query?.trim().toLowerCase();
      return res.rows
        .filter((row) => {
          const caps = Array.isArray(row.shared_capabilities) ? row.shared_capabilities : [];
          if (input.capability && !caps.includes(input.capability)) return false;
          if (
            queryLower &&
            !row.handle.toLowerCase().includes(queryLower) &&
            !row.display_name.toLowerCase().includes(queryLower)
          ) {
            return false;
          }
          return true;
        })
        .map((row) => ({
          handle: row.handle,
          displayName: row.display_name,
          sharedCapabilities: Array.isArray(row.shared_capabilities) ? [...row.shared_capabilities] : [],
          deliveryMode: row.a2a_endpoint_url ? ('a2a_push' as const) : ('inbox' as const),
          ...(row.default_area?.city ? { city: row.default_area.city } : {}),
        }));
    });
  }

  private async buildConnectionView(
    client: PoolClient,
    viewerOwner: string,
    row: PeerConnectionRow,
    knownPeer?: { handle: string; displayName: string },
  ): Promise<PeerConnectionView> {
    const peerOwner = row.owner_a === viewerOwner ? row.owner_b : row.owner_a;
    let peerHandle = knownPeer?.handle;
    let peerDisplayName = knownPeer?.displayName;

    if (!peerHandle && peerOwner && row.status === 'accepted') {
      const pRes = await this.db.query<{ handle: string; display_name: string }>(
        `SELECT handle, display_name FROM ${this.schema}.peer_profiles WHERE owner = $1`,
        [peerOwner],
        client,
      );
      peerHandle = pRes.rows[0]?.handle;
      peerDisplayName = pRes.rows[0]?.display_name;
    }

    return {
      id: row.id,
      status: row.status,
      requestedByMe: row.requested_by === viewerOwner,
      ...(peerHandle ? { peerHandle } : {}),
      ...(peerDisplayName ? { peerDisplayName } : {}),
      scopes: Array.isArray(row.scopes) ? [...row.scopes] : [],
      inviteExpiresAt: row.invite_expires_at ? row.invite_expires_at.toISOString() : null,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString(),
    };
  }

  // ---------------------------------------------------------------------------
  // 2. Multi-User Dinner Coordination Lifecycle
  // ---------------------------------------------------------------------------

  async proposeDinnerCoordination(
    hostOwner: string,
    rawInput: ProposeDinnerCoordinationInput,
  ): Promise<ProposeDinnerCoordinationResult> {
    const input = proposeDinnerCoordinationInputSchema.parse(rawInput);
    const now = this.nowFn();
    const expiresAt = new Date(now.getTime() + input.expiresInHours * 3600_000);
    const sessionId = randomUUID();
    const uniquePeerHandles = [...new Set(input.peerHandles.map(normalizePeerHandle))];

    const guestInvites: GuestInviteLink[] = [];
    const pushTargets: Array<{
      participantId: string;
      endpointUrl: string;
      peerHandle: string;
    }> = [];

    let hostHandle = 'host';
    let hostDisplayName = 'Host';

    await this.inOwnerTx(hostOwner, async (client) => {
      const hostProfileRes = await this.db.query<PeerProfileRow>(
        `SELECT * FROM ${this.schema}.peer_profiles WHERE owner = $1`,
        [hostOwner],
        client,
      );
      const hostProfile = hostProfileRes.rows[0];
      if (hostProfile) {
        hostHandle = hostProfile.handle;
        hostDisplayName = hostProfile.display_name;
      }

      // Resolve and strictly verify every invited peer has an `accepted` connection with hostOwner.
      const resolvedPeers: Array<{
        owner: string;
        handle: string;
        displayName: string;
        a2aEndpointUrl: string | null;
      }> = [];

      if (uniquePeerHandles.length > 0) {
        const peerRes = await this.db.query<{
          owner: string;
          handle: string;
          display_name: string;
          a2a_endpoint_url: string | null;
        }>(
          `
          SELECT p.owner, p.handle, p.display_name, p.a2a_endpoint_url
          FROM ${this.schema}.peer_connections c
          JOIN ${this.schema}.peer_profiles p
            ON p.owner = CASE WHEN c.owner_a = $1 THEN c.owner_b ELSE c.owner_a END
          WHERE c.status = 'accepted'
            AND (c.owner_a = $1 OR c.owner_b = $1)
            AND p.handle = ANY($2::text[])
          `,
          [hostOwner, uniquePeerHandles],
          client,
        );
        const byHandle = new Map(peerRes.rows.map((r) => [r.handle, r]));
        for (const handle of uniquePeerHandles) {
          const peer = byHandle.get(handle);
          if (!peer) {
            throw new PermissionDenied(
              `Cannot invite @${handle}: an accepted peer connection is required`,
            );
          }
          resolvedPeers.push({
            owner: peer.owner,
            handle: peer.handle,
            displayName: peer.display_name,
            a2aEndpointUrl: peer.a2a_endpoint_url,
          });
        }
      }

      const guestTokens = input.guestLabels.map((label) => {
        const { raw, hash } = generatePeerSecretToken();
        const participantId = randomUUID();
        return { participantId, displayLabel: label, raw, hash };
      });

      const participantOwners = [...new Set([hostOwner, ...resolvedPeers.map((p) => p.owner)])];
      const guestTokenHashes = guestTokens.map((g) => g.hash);

      await this.db.query(
        `
        INSERT INTO ${this.schema}.coordination_sessions (
          id, host_owner, participant_owners, guest_token_hashes, kind, title, city,
          duration_minutes, budget_minor_min, budget_minor_max, currency,
          candidate_windows, venue_candidates, status, proposals, expires_at
        )
        VALUES (
          $1, $2, $3::text[], $4::text[], 'dinner', $5, $6,
          $7, $8, $9, $10,
          $11::jsonb, $12::jsonb, 'collecting', '[]'::jsonb, $13
        )
        `,
        [
          sessionId,
          hostOwner,
          participantOwners,
          guestTokenHashes,
          input.title,
          input.city,
          input.durationMinutes,
          input.budgetMinorMin ?? null,
          input.budgetMinorMax ?? null,
          input.currency,
          JSON.stringify(input.candidateWindows),
          JSON.stringify(input.venueCandidates ?? []),
          expiresAt,
        ],
        client,
      );

      // Host participant row (auto-responded with hostFreeWindows or candidateWindows)
      const hostWindows = input.hostFreeWindows ?? input.candidateWindows;
      const hostDietary = input.hostDietaryPrefs ?? hostProfile?.default_dietary_prefs ?? {};
      const hostArea = quantizeApproxArea(input.hostApproxArea ?? hostProfile?.default_area);

      await this.db.query(
        `
        INSERT INTO ${this.schema}.coordination_participants (
          id, session_id, participant_owner, display_label, role, delivery_mode, push_status,
          status, free_windows, dietary_prefs, approx_area, responded_at
        )
        VALUES ($1, $2, $3, $4, 'host', 'inbox', 'not_applicable', 'responded', $5::jsonb, $6::jsonb, $7::jsonb, now())
        `,
        [
          randomUUID(),
          sessionId,
          hostOwner,
          hostProfile ? `@${hostProfile.handle}` : hostDisplayName,
          JSON.stringify(hostWindows),
          JSON.stringify(hostDietary),
          hostArea ? JSON.stringify(hostArea) : null,
        ],
        client,
      );

      for (const peer of resolvedPeers) {
        const participantId = randomUUID();
        const deliveryMode: DeliveryMode = peer.a2aEndpointUrl ? 'a2a_push' : 'inbox';
        const initialPushStatus: PushStatus | null = peer.a2aEndpointUrl ? null : 'not_applicable';

        await this.db.query(
          `
          INSERT INTO ${this.schema}.coordination_participants (
            id, session_id, participant_owner, display_label, role, delivery_mode, push_status, status
          )
          VALUES ($1, $2, $3, $4, 'peer', $5, $6, 'invited')
          `,
          [participantId, sessionId, peer.owner, `@${peer.handle}`, deliveryMode, initialPushStatus],
          client,
        );

        if (peer.a2aEndpointUrl) {
          pushTargets.push({
            participantId,
            endpointUrl: peer.a2aEndpointUrl,
            peerHandle: peer.handle,
          });
        }
      }

      for (const guest of guestTokens) {
        await this.db.query(
          `
          INSERT INTO ${this.schema}.coordination_participants (
            id, session_id, participant_owner, guest_token_hash, guest_token_expires_at,
            display_label, role, delivery_mode, push_status, status
          )
          VALUES ($1, $2, NULL, $3, $4, $5, 'guest', 'guest_link', 'not_applicable', 'invited')
          `,
          [guest.participantId, sessionId, guest.hash, expiresAt, guest.displayLabel],
          client,
        );
        guestInvites.push({
          participantId: guest.participantId,
          displayLabel: guest.displayLabel,
          guestToken: guest.raw,
          guestUrl: `${this.publicUrl}/c/${encodeURIComponent(guest.raw)}`,
          expiresAt: expiresAt.toISOString(),
        });
      }
    });

    // Mode 2 Federated A2A Push runs AFTER DB commit so unreachable peers never block session creation.
    if (pushTargets.length > 0) {
      const inquiry: PeerA2aInquiryPayload = {
        kind: 'eigos.peer.coordination_inquiry',
        version: '1',
        sessionId,
        title: input.title,
        city: input.city,
        durationMinutes: input.durationMinutes,
        candidateWindows: input.candidateWindows,
        hostHandle,
        hostDisplayName,
        budgetMinorMax: input.budgetMinorMax ?? null,
        currency: input.currency,
        expiresAt: expiresAt.toISOString(),
        replyInstructions:
          'Respond via EIGOS MCP peer_respond_coordination with freeWindows, dietaryPrefs, and coarse approxArea.',
      };

      const pushOutcomes = await Promise.all(
        pushTargets.map(async (target) => ({
          participantId: target.participantId,
          result: await dispatchPeerA2aPush(target.endpointUrl, inquiry, {
            allowLoopbackHttp: this.allowLoopbackHttp,
          }),
        })),
      );

      await this.inOwnerTx(hostOwner, async (client) => {
        for (const outcome of pushOutcomes) {
          await this.db.query(
            `
            UPDATE ${this.schema}.coordination_participants
            SET push_status = $2, updated_at = now()
            WHERE id = $1 AND session_id = $3
            `,
            [outcome.participantId, outcome.result.status, sessionId],
            client,
          );
        }
      });
    }

    const session = await this.getCoordinationSession(hostOwner, sessionId);
    return { session, guestInvites };
  }

  async listPendingCoordinations(owner: string): Promise<CoordinationSessionView[]> {
    return this.inOwnerTx(owner, async (client) => {
      const sessionsRes = await this.db.query<CoordinationSessionRow>(
        `
        SELECT * FROM ${this.schema}.coordination_sessions
        WHERE status IN ('collecting', 'proposed', 'confirmed')
        ORDER BY updated_at DESC
        LIMIT 50
        `,
        [],
        client,
      );
      if (sessionsRes.rows.length === 0) return [];
      const ids = sessionsRes.rows.map((s) => s.id);
      const participantsRes = await this.db.query<CoordinationParticipantRow>(
        `
        SELECT * FROM ${this.schema}.coordination_participants
        WHERE session_id = ANY($1::text[])
        ORDER BY created_at ASC
        `,
        [ids],
        client,
      );
      const bySession = new Map<string, CoordinationParticipantRow[]>();
      for (const row of participantsRes.rows) {
        const list = bySession.get(row.session_id);
        if (list) list.push(row);
        else bySession.set(row.session_id, [row]);
      }
      return sessionsRes.rows.map((session) =>
        toSessionView(session, bySession.get(session.id) ?? [], owner),
      );
    });
  }

  async getCoordinationSession(owner: string, sessionId: string): Promise<CoordinationSessionView> {
    return this.inOwnerTx(owner, async (client) => {
      const sessionRes = await this.db.query<CoordinationSessionRow>(
        `SELECT * FROM ${this.schema}.coordination_sessions WHERE id = $1`,
        [sessionId],
        client,
      );
      const session = sessionRes.rows[0];
      if (!session) throw new NotFound('Coordination session not found');
      const participantsRes = await this.db.query<CoordinationParticipantRow>(
        `
        SELECT * FROM ${this.schema}.coordination_participants
        WHERE session_id = $1
        ORDER BY created_at ASC
        `,
        [sessionId],
        client,
      );
      return toSessionView(session, participantsRes.rows, owner);
    });
  }

  async submitCoordinationResponse(
    owner: string,
    rawInput: SubmitCoordinationResponseInput,
  ): Promise<CoordinationSessionView> {
    const input = submitCoordinationResponseInputSchema.parse(rawInput);
    const area = quantizeApproxArea(input.approxArea);
    const now = this.nowFn();

    const { shouldCompute, sessionSnapshot, participantsSnapshot } = await this.inOwnerTx(
      owner,
      async (client) => {
        const sessionRes = await this.db.query<CoordinationSessionRow>(
          `SELECT * FROM ${this.schema}.coordination_sessions WHERE id = $1 FOR UPDATE`,
          [input.sessionId],
          client,
        );
        const session = sessionRes.rows[0];
        if (!session) throw new NotFound('Coordination session not found');
        this.assertSessionMutable(session, now);

        const updateRes = await this.db.query<CoordinationParticipantRow>(
          `
          UPDATE ${this.schema}.coordination_participants
          SET status = $3,
              free_windows = $4::jsonb,
              dietary_prefs = $5::jsonb,
              approx_area = $6::jsonb,
              approved_terms_digest = NULL,
              confirmed_at = NULL,
              responded_at = now(),
              updated_at = now()
          WHERE session_id = $1 AND participant_owner = $2
          RETURNING *
          `,
          [
            input.sessionId,
            owner,
            input.status,
            input.freeWindows ? JSON.stringify(input.freeWindows) : null,
            input.dietaryPrefs ? JSON.stringify(input.dietaryPrefs) : null,
            area ? JSON.stringify(area) : null,
          ],
          client,
        );
        if (!updateRes.rowCount) {
          throw new PermissionDenied('You are not a participant in this coordination session');
        }

        const allRes = await this.db.query<CoordinationParticipantRow>(
          `
          SELECT * FROM ${this.schema}.coordination_participants
          WHERE session_id = $1
          ORDER BY created_at ASC
          `,
          [input.sessionId],
          client,
        );
        const allResponded = allRes.rows.every((p) => p.status !== 'invited');
        const hasActive = allRes.rows.some((p) => p.status !== 'declined');
        return {
          shouldCompute: allResponded && hasActive,
          sessionSnapshot: session,
          participantsSnapshot: allRes.rows,
        };
      },
    );

    if (shouldCompute) {
      const venues = await this.resolveVenueCandidates(sessionSnapshot, participantsSnapshot);
      await this.persistComputedProposals(
        (fn) => this.inOwnerTx(owner, fn),
        input.sessionId,
        venues,
        false,
      );
    }

    return this.getCoordinationSession(owner, input.sessionId);
  }

  async computeCoordinationProposals(
    owner: string,
    rawInput: ComputeCoordinationProposalsInput,
  ): Promise<CoordinationSessionView> {
    const input = computeCoordinationProposalsInputSchema.parse(rawInput);
    const now = this.nowFn();

    const { sessionSnapshot, participantsSnapshot } = await this.inOwnerTx(owner, async (client) => {
      const sessionRes = await this.db.query<CoordinationSessionRow>(
        `
        SELECT * FROM ${this.schema}.coordination_sessions
        WHERE id = $1
          AND (host_owner = $2 OR $2 = ANY(participant_owners))
        `,
        [input.sessionId, owner],
        client,
      );
      const session = sessionRes.rows[0];
      if (!session) throw new NotFound('Coordination session not found');
      this.assertSessionMutable(session, now);

      const participantsRes = await this.db.query<CoordinationParticipantRow>(
        `
        SELECT * FROM ${this.schema}.coordination_participants
        WHERE session_id = $1
        ORDER BY created_at ASC
        `,
        [input.sessionId],
        client,
      );
      return { sessionSnapshot: session, participantsSnapshot: participantsRes.rows };
    });

    const venues = await this.resolveVenueCandidates(
      sessionSnapshot,
      participantsSnapshot,
      input.venueCandidates,
    );

    await this.persistComputedProposals(
      (fn) => this.inOwnerTx(owner, fn),
      input.sessionId,
      venues,
      Boolean(input.venueCandidates && input.venueCandidates.length > 0),
    );

    return this.getCoordinationSession(owner, input.sessionId);
  }

  /** Alias for `computeCoordinationProposals` for ergonomic callers. */
  async computeProposals(
    owner: string,
    rawInput: ComputeCoordinationProposalsInput,
  ): Promise<CoordinationSessionView> {
    return this.computeCoordinationProposals(owner, rawInput);
  }

  async confirmCoordinationProposal(
    owner: string,
    rawInput: ConfirmCoordinationProposalInput,
  ): Promise<CoordinationSessionView> {
    const input = confirmCoordinationProposalInputSchema.parse(rawInput);
    const now = this.nowFn();

    await this.inOwnerTx(owner, async (client) => {
      await this.confirmInsideTx(
        client,
        input.sessionId,
        input.termsDigest,
        now,
        (p) => p.participant_owner === owner,
        owner,
      );
    });

    return this.getCoordinationSession(owner, input.sessionId);
  }

  async cancelCoordinationSession(
    owner: string,
    rawInput: CancelCoordinationSessionInput,
  ): Promise<CoordinationSessionView> {
    const input = cancelCoordinationSessionInputSchema.parse(rawInput);

    await this.inOwnerTx(owner, async (client) => {
      const sessionRes = await this.db.query<CoordinationSessionRow>(
        `
        SELECT * FROM ${this.schema}.coordination_sessions
        WHERE id = $1
          AND (host_owner = $2 OR $2 = ANY(participant_owners))
        FOR UPDATE
        `,
        [input.sessionId, owner],
        client,
      );
      const session = sessionRes.rows[0];
      if (!session) throw new NotFound('Coordination session not found');
      if (session.host_owner !== owner) {
        throw new PermissionDenied('Only the session host can cancel a coordination session');
      }
      if (session.status === 'canceled') return;
      await this.db.query(
        `
        UPDATE ${this.schema}.coordination_sessions
        SET status = 'canceled', updated_at = now()
        WHERE id = $1
        `,
        [input.sessionId],
        client,
      );
    });

    return this.getCoordinationSession(owner, input.sessionId);
  }

  // ---------------------------------------------------------------------------
  // 3. External Guest Token Backend API (Ready for PR B /c/:token Web UI)
  // ---------------------------------------------------------------------------

  async readGuestCoordinationByToken(rawToken: string): Promise<GuestCoordinationView> {
    const token = rawToken.trim();
    if (token.length < 16 || token.length > 256) {
      throw new NotFound('Guest coordination link is invalid');
    }
    const tokenHash = hashPeerSecretToken(token);
    const now = this.nowFn();

    return this.inGuestTx(tokenHash, async (client) => {
      const { session, participants, guest } = await this.loadGuestContext(client, tokenHash, now, false);
      return toGuestView(session, participants, guest);
    });
  }

  async submitGuestCoordinationResponse(
    rawToken: string,
    rawInput: SubmitGuestCoordinationResponseInput,
  ): Promise<GuestCoordinationView> {
    const token = rawToken.trim();
    if (token.length < 16 || token.length > 256) {
      throw new NotFound('Guest coordination link is invalid');
    }
    const input = submitGuestCoordinationResponseInputSchema.parse(rawInput);
    const tokenHash = hashPeerSecretToken(token);
    const area = quantizeApproxArea(input.approxArea);
    const now = this.nowFn();

    const { shouldCompute, sessionSnapshot, participantsSnapshot } = await this.inGuestTx(
      tokenHash,
      async (client) => {
        const { session, guest } = await this.loadGuestContext(client, tokenHash, now, true);
        this.assertSessionMutable(session, now);

        await this.db.query(
          `
          UPDATE ${this.schema}.coordination_participants
          SET status = $2,
              free_windows = $3::jsonb,
              dietary_prefs = $4::jsonb,
              approx_area = $5::jsonb,
              approved_terms_digest = NULL,
              confirmed_at = NULL,
              responded_at = now(),
              updated_at = now()
          WHERE id = $1
          `,
          [
            guest.id,
            input.status,
            input.freeWindows ? JSON.stringify(input.freeWindows) : null,
            input.dietaryPrefs ? JSON.stringify(input.dietaryPrefs) : null,
            area ? JSON.stringify(area) : null,
          ],
          client,
        );

        const allRes = await this.db.query<CoordinationParticipantRow>(
          `
          SELECT * FROM ${this.schema}.coordination_participants
          WHERE session_id = $1
          ORDER BY created_at ASC
          `,
          [session.id],
          client,
        );
        const allResponded = allRes.rows.every((p) => p.status !== 'invited');
        const hasActive = allRes.rows.some((p) => p.status !== 'declined');
        return {
          shouldCompute: allResponded && hasActive,
          sessionSnapshot: session,
          participantsSnapshot: allRes.rows,
        };
      },
    );

    if (shouldCompute) {
      const venues = await this.resolveVenueCandidates(sessionSnapshot, participantsSnapshot);
      await this.persistComputedProposals(
        (fn) => this.inGuestTx(tokenHash, fn),
        sessionSnapshot.id,
        venues,
        false,
      );
    }

    return this.readGuestCoordinationByToken(rawToken);
  }

  async confirmGuestCoordinationProposal(
    rawToken: string,
    rawInput: ConfirmGuestCoordinationProposalInput,
  ): Promise<GuestCoordinationView> {
    const token = rawToken.trim();
    if (token.length < 16 || token.length > 256) {
      throw new NotFound('Guest coordination link is invalid');
    }
    const input = confirmGuestCoordinationProposalInputSchema.parse(rawInput);
    const tokenHash = hashPeerSecretToken(token);
    const now = this.nowFn();

    await this.inGuestTx(tokenHash, async (client) => {
      const { session, guest } = await this.loadGuestContext(client, tokenHash, now, true);
      await this.confirmInsideTx(
        client,
        session.id,
        input.termsDigest,
        now,
        (p) => p.id === guest.id,
      );
    });

    return this.readGuestCoordinationByToken(rawToken);
  }

  // ---------------------------------------------------------------------------
  // Internal Helpers
  // ---------------------------------------------------------------------------

  private assertSessionMutable(session: CoordinationSessionRow, now: Date): void {
    if (session.status === 'canceled') {
      throw new Conflict('Coordination session has been canceled');
    }
    if (session.status === 'confirmed') {
      throw new Conflict('Coordination session is already confirmed and locked');
    }
    if (session.status === 'expired' || session.expires_at.getTime() <= now.getTime()) {
      throw new Conflict('Coordination session has expired');
    }
  }

  private async loadGuestContext(
    client: PoolClient,
    tokenHash: string,
    now: Date,
    forUpdate: boolean,
  ): Promise<{
    session: CoordinationSessionRow;
    participants: CoordinationParticipantRow[];
    guest: CoordinationParticipantRow;
  }> {
    const guestRes = await this.db.query<CoordinationParticipantRow>(
      `SELECT * FROM ${this.schema}.coordination_participants WHERE guest_token_hash = $1`,
      [tokenHash],
      client,
    );
    const guest = guestRes.rows[0];
    if (!guest) {
      throw new NotFound('Guest coordination link is invalid');
    }
    if (guest.guest_token_expires_at && guest.guest_token_expires_at.getTime() <= now.getTime()) {
      throw new Conflict('Guest coordination link has expired');
    }

    const sessionRes = await this.db.query<CoordinationSessionRow>(
      `SELECT * FROM ${this.schema}.coordination_sessions WHERE id = $1 ${forUpdate ? 'FOR UPDATE' : ''}`,
      [guest.session_id],
      client,
    );
    const session = sessionRes.rows[0];
    if (!session) {
      throw new NotFound('Coordination session not found');
    }
    if (session.status === 'canceled') {
      throw new Conflict('Coordination session has been canceled');
    }
    if (session.status === 'expired' || session.expires_at.getTime() <= now.getTime()) {
      throw new Conflict('Coordination session has expired');
    }

    const participantsRes = await this.db.query<CoordinationParticipantRow>(
      `
      SELECT * FROM ${this.schema}.coordination_participants
      WHERE session_id = $1
      ORDER BY created_at ASC
      `,
      [session.id],
      client,
    );
    return { session, participants: participantsRes.rows, guest };
  }

  private async resolveVenueCandidates(
    session: CoordinationSessionRow,
    participants: readonly CoordinationParticipantRow[],
    explicitCandidates?: VenueCandidate[],
  ): Promise<VenueCandidate[]> {
    if (explicitCandidates && explicitCandidates.length > 0) return explicitCandidates;
    if (Array.isArray(session.venue_candidates) && session.venue_candidates.length > 0) {
      return session.venue_candidates;
    }
    if (!this.venueDiscovery) return [];

    const solverParticipants = toSolverParticipants(participants);
    const merged = mergeDietaryAndBudget(session.budget_minor_max, solverParticipants);
    const midpoint = computeCoarseMidpoint(solverParticipants);
    const dominantDistrict = solverParticipants.find((p) => !p.declined && p.approxArea?.district)
      ?.approxArea?.district;
    try {
      const provided = await this.venueDiscovery.discoverVenues({
        city: session.city,
        ...(dominantDistrict ? { district: dominantDistrict } : {}),
        ...(midpoint ? { centerLat: midpoint.lat, centerLng: midpoint.lng } : {}),
        preferredCuisines: merged.preferredCuisinesRanked.map((c) => c.label),
        hardExclusions: merged.hardExclusionLabels,
        ...(merged.effectiveBudgetMaxMinor !== undefined
          ? { maxBudgetMinor: merged.effectiveBudgetMaxMinor }
          : {}),
        currency: session.currency,
        limit: LIVE_VENUE_DEFAULT_LIMIT,
      });
      const sanitized: VenueCandidate[] = [];
      for (const item of provided) {
        if (sanitized.length >= LIVE_VENUE_DEFAULT_LIMIT) break;
        const parsed = venueCandidateSchema.safeParse(item);
        if (parsed.success) sanitized.push(parsed.data);
      }
      return sanitized;
    } catch {
      return [];
    }
  }

  private async persistComputedProposals(
    runTx: <T>(fn: (client: PoolClient) => Promise<T>) => Promise<T>,
    sessionId: string,
    venueCandidates: VenueCandidate[],
    saveVenueCandidates: boolean,
  ): Promise<void> {
    const now = this.nowFn();
    await runTx(async (client) => {
      const sessionRes = await this.db.query<CoordinationSessionRow>(
        `SELECT * FROM ${this.schema}.coordination_sessions WHERE id = $1 FOR UPDATE`,
        [sessionId],
        client,
      );
      const session = sessionRes.rows[0];
      if (!session) throw new NotFound('Coordination session not found');
      this.assertSessionMutable(session, now);

      const participantsRes = await this.db.query<CoordinationParticipantRow>(
        `
        SELECT * FROM ${this.schema}.coordination_participants
        WHERE session_id = $1
        ORDER BY created_at ASC
        `,
        [sessionId],
        client,
      );

      const proposals = solveDinnerProposals({
        sessionId: session.id,
        title: session.title,
        city: session.city,
        durationMinutes: session.duration_minutes,
        budgetMinorMin: session.budget_minor_min,
        budgetMinorMax: session.budget_minor_max,
        currency: session.currency,
        candidateWindows: session.candidate_windows,
        participants: toSolverParticipants(participantsRes.rows),
        venueCandidates,
      });

      const oldDigests = new Set((session.proposals ?? []).map((p) => p.termsDigest));
      const newDigests = new Set(proposals.map((p) => p.termsDigest));
      const proposalsChanged =
        oldDigests.size !== newDigests.size || [...newDigests].some((d) => !oldDigests.has(d));

      await this.db.query(
        `
        UPDATE ${this.schema}.coordination_sessions
        SET status = 'proposed',
            proposals = $2::jsonb,
            venue_candidates = CASE WHEN $3::boolean THEN $4::jsonb ELSE venue_candidates END,
            updated_at = now()
        WHERE id = $1
        `,
        [sessionId, JSON.stringify(proposals), saveVenueCandidates, JSON.stringify(venueCandidates)],
        client,
      );

      // If proposals changed and caller is host, clear any stale confirmations.
      if (proposalsChanged) {
        for (const p of participantsRes.rows) {
          if (p.approved_terms_digest && !newDigests.has(p.approved_terms_digest)) {
            await this.db.query(
              `
              UPDATE ${this.schema}.coordination_participants
              SET approved_terms_digest = NULL,
                  confirmed_at = NULL,
                  status = CASE WHEN status = 'confirmed' THEN 'responded' ELSE status END,
                  updated_at = now()
              WHERE id = $1
              `,
              [p.id],
              client,
            );
          }
        }
      }
    });
  }

  private async confirmInsideTx(
    client: PoolClient,
    sessionId: string,
    termsDigest: string,
    now: Date,
    matchParticipant: (row: CoordinationParticipantRow) => boolean,
    ownerGuard?: string,
  ): Promise<void> {
    const sessionRes = await this.db.query<CoordinationSessionRow>(
      ownerGuard
        ? `
          SELECT * FROM ${this.schema}.coordination_sessions
          WHERE id = $1
            AND (host_owner = $2 OR $2 = ANY(participant_owners))
          FOR UPDATE
          `
        : `SELECT * FROM ${this.schema}.coordination_sessions WHERE id = $1 FOR UPDATE`,
      ownerGuard ? [sessionId, ownerGuard] : [sessionId],
      client,
    );
    const session = sessionRes.rows[0];
    if (!session) throw new NotFound('Coordination session not found');
    if (session.status === 'canceled') {
      throw new Conflict('Coordination session has been canceled');
    }
    if (session.status === 'expired' || session.expires_at.getTime() <= now.getTime()) {
      throw new Conflict('Coordination session has expired');
    }
    if (session.status === 'confirmed') {
      if (session.confirmed_terms_digest === termsDigest) return;
      throw new Conflict('Coordination session is already confirmed with a different proposal');
    }
    if (session.status !== 'proposed' || !Array.isArray(session.proposals) || session.proposals.length === 0) {
      throw new Conflict('Coordination session has no computed proposals to confirm yet');
    }

    const matchedProposal = session.proposals.find((p) => p.termsDigest === termsDigest);
    if (!matchedProposal) {
      throw new Conflict('Provided termsDigest does not match any active proposal');
    }

    const participantsRes = await this.db.query<CoordinationParticipantRow>(
      `
      SELECT * FROM ${this.schema}.coordination_participants
      WHERE session_id = $1
      ORDER BY created_at ASC
      `,
      [sessionId],
      client,
    );
    const target = participantsRes.rows.find(matchParticipant);
    if (!target) {
      throw new PermissionDenied('You are not a participant in this coordination session');
    }
    if (target.status === 'declined') {
      throw new Conflict('Declined participants cannot confirm a proposal without responding as available');
    }

    await this.db.query(
      `
      UPDATE ${this.schema}.coordination_participants
      SET status = 'confirmed',
          approved_terms_digest = $2,
          confirmed_at = now(),
          updated_at = now()
      WHERE id = $1
      `,
      [target.id, termsDigest],
      client,
    );

    const refreshedRes = await this.db.query<CoordinationParticipantRow>(
      `
      SELECT * FROM ${this.schema}.coordination_participants
      WHERE session_id = $1
      ORDER BY created_at ASC
      `,
      [sessionId],
      client,
    );
    const active = refreshedRes.rows.filter((p) => p.status !== 'declined');
    const allConfirmedSameDigest =
      active.length > 0 &&
      active.every((p) => p.status === 'confirmed' && p.approved_terms_digest === termsDigest);

    if (allConfirmedSameDigest) {
      const icsContent = buildDinnerIcs({
        sessionId: session.id,
        title: session.title,
        proposal: matchedProposal,
        participantLabels: active.map((p) => p.display_label),
        generatedAt: now,
      });
      const handoffs = buildCoordinationHandoffs({
        proposal: matchedProposal,
        participants: toSolverParticipants(refreshedRes.rows),
      });

      await this.db.query(
        `
        UPDATE ${this.schema}.coordination_sessions
        SET status = 'confirmed',
            confirmed_proposal_index = $2,
            confirmed_terms_digest = $3,
            ics_content = $4,
            handoffs = $5::jsonb,
            updated_at = now()
        WHERE id = $1
        `,
        [
          session.id,
          matchedProposal.proposalIndex,
          matchedProposal.termsDigest,
          icsContent,
          JSON.stringify(handoffs),
        ],
        client,
      );
    }
  }
}
