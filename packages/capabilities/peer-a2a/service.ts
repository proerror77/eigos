import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { Conflict, InvalidInput, NotFound, PermissionDenied } from '../../core/identity.js';
import {
  PEER_GUEST_ACTOR,
  PEER_SOLVER_ACTOR,
  coordOrgId,
  coordinationParticipantType,
  coordinationSessionType,
  pairOrgId,
  peerConnectionType,
  peerCoordinationActions,
  peerCoordinationDefinition,
  peerProfileObjectId,
  peerProfileType,
  type CoordinationParticipantObject,
  type CoordinationSessionObject,
  type PeerConnectionObject,
  type PeerProfileObject,
} from '../../ontology/peer-a2a.js';
import type { ObjectRef } from '../../ontology/schema.js';
import { Access } from '../../runtime/access.js';
import { Actions } from '../../runtime/actions.js';
import type { ComputeRegistry } from '../../runtime/compute-registry.js';
import type { Database } from '../../runtime/database.js';
import { Functions } from '../../runtime/functions.js';
import { Metadata, type PublishedOntology } from '../../runtime/metadata.js';
import { Objects } from '../../runtime/objects.js';
import { Organizations } from '../../runtime/organizations.js';
import { ensureCoordinationSessionExpiryRules } from '../../solutions/eigos/automations.js';
import {
  generatePeerSecretToken,
  hashPeerSecretToken,
  parseSessionHandoffs,
  parseSessionProposals,
  peerA2AFunctions,
  setLocalOwnerIfNeeded,
  toLegacyParticipantRole,
} from './functions.js';
import { dispatchPeerA2aPush, validatePeerEndpoints, type PeerA2aInquiryPayload } from './push.js';
import { buildParticipantRideHandoff, buildViewerCommuteEstimate } from './solver.js';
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
  peerCapabilitySchema,
  proposeDinnerCoordinationInputSchema,
  requestPeerConnectionInputSchema,
  respondPeerConnectionInputSchema,
  submitCoordinationResponseInputSchema,
  submitGuestCoordinationResponseInputSchema,
  upsertPeerProfileInputSchema,
  type AcceptPeerInviteInput,
  type CancelCoordinationSessionInput,
  type ComputeCoordinationProposalsInput,
  type ConfirmCoordinationProposalInput,
  type ConfirmGuestCoordinationProposalInput,
  type CoordinationHandoffs,
  type CoordinationParticipantView,
  type CoordinationSessionView,
  type CreatePeerInviteInput,
  type DinnerProposal,
  type DiscoverPeerAgentsInput,
  type GuestCoordinationView,
  type GuestInviteLink,
  type PeerAgentCard,
  type PeerConnectionView,
  type PeerDiscoverability,
  type PeerProfileView,
  type ProposeDinnerCoordinationInput,
  type ProposeDinnerCoordinationResult,
  type RequestPeerConnectionInput,
  type RespondPeerConnectionInput,
  type SubmitCoordinationResponseInput,
  type SubmitGuestCoordinationResponseInput,
  type UpsertPeerProfileInput,
  type VenueCandidate,
} from './types.js';
import type { VenueDiscoveryProvider, VenueDiscoveryQuery } from './venue-discovery.js';
import type { z } from 'zod';

type PeerCapability = z.infer<typeof peerCapabilitySchema>;

export { generatePeerSecretToken, hashPeerSecretToken } from './functions.js';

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
  metadata?: Metadata;
  getFunctions?: () => Functions | undefined;
  computeRegistry?: ComputeRegistry;
  now?: () => Date;
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function toProfileView(props: PeerProfileObject): PeerProfileView {
  return {
    owner: props.ownerAccountId,
    handle: props.handle,
    displayName: props.displayName,
    discoverability: props.discoverability,
    sharedCapabilities: [...props.sharedCapabilities],
    a2aEndpointUrl: props.federatedEndpointUrl ?? null,
    a2aJwksUri: props.federatedJwksUri ?? null,
    deliveryMode: props.deliveryMode,
    defaultDietaryPrefs: props.defaultDietaryPrefs ?? {},
    defaultArea: props.defaultArea ?? null,
    createdAt: props.createdAt,
    updatedAt: props.updatedAt,
  };
}

function sortParticipantObjects(
  participants: readonly CoordinationParticipantObject[],
): CoordinationParticipantObject[] {
  return [...participants].sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  );
}

function projectProposalsForViewer(
  rawProposals: readonly DinnerProposal[],
  viewerParticipant: CoordinationParticipantObject | null,
): DinnerProposal[] {
  return rawProposals.map((proposal) => {
    const ownEstimate = viewerParticipant
      ? buildViewerCommuteEstimate(proposal.venue, {
          displayLabel: viewerParticipant.displayName,
          approxArea: viewerParticipant.approxArea ?? null,
        })
      : null;
    return {
      ...proposal,
      commuteSummary: {
        ...(proposal.commuteSummary.midpoint ? { midpoint: proposal.commuteSummary.midpoint } : {}),
        ...(proposal.commuteSummary.averageKm !== undefined
          ? { averageKm: proposal.commuteSummary.averageKm }
          : {}),
        ...(proposal.commuteSummary.maxKm !== undefined ? { maxKm: proposal.commuteSummary.maxKm } : {}),
        ...(proposal.commuteSummary.participantCount !== undefined
          ? { participantCount: proposal.commuteSummary.participantCount }
          : {}),
        participants: ownEstimate ? [ownEstimate] : [],
      },
    };
  });
}

function findConfirmedProposal(
  session: CoordinationSessionObject,
  proposals: readonly DinnerProposal[],
): DinnerProposal | null {
  return (
    (session.confirmedTermsDigest
      ? proposals.find((p) => p.termsDigest === session.confirmedTermsDigest)
      : undefined) ??
    (session.confirmedProposalIndex !== null && session.confirmedProposalIndex !== undefined
      ? proposals.find((p) => p.proposalIndex === session.confirmedProposalIndex)
      : undefined) ??
    null
  );
}

function toSessionView(
  session: CoordinationSessionObject,
  participants: readonly CoordinationParticipantObject[],
  viewerOwner: string,
): CoordinationSessionView {
  const ordered = sortParticipantObjects(participants);
  const selfRow = ordered.find((p) => p.participantOwner === viewerOwner) ?? null;
  const proposals = projectProposalsForViewer(parseSessionProposals(session.proposalsJson), selfRow);
  const storedHandoffs = parseSessionHandoffs(session.handoffsJson);
  const confirmedProposal = findConfirmedProposal(session, proposals);
  let handoffs: CoordinationHandoffs | null = null;
  if (storedHandoffs?.restaurant) {
    const ownRide =
      selfRow && selfRow.responseStatus !== 'declined' && confirmedProposal
        ? [
            buildParticipantRideHandoff({
              proposal: confirmedProposal,
              participant: {
                id: selfRow.id,
                displayLabel: selfRow.displayName,
                role: toLegacyParticipantRole(selfRow.role),
                approxArea: selfRow.approxArea ?? null,
              },
            }),
          ]
        : [];
    handoffs = {
      restaurant: storedHandoffs.restaurant,
      rides: ownRide,
    };
  }

  const participantViews: CoordinationParticipantView[] = ordered.map((p) => {
    const isSelf = p.participantOwner === viewerOwner;
    return {
      id: p.id,
      displayLabel: p.displayName,
      role: toLegacyParticipantRole(p.role),
      deliveryMode: p.deliveryMode,
      pushStatus: p.pushStatus ?? null,
      status: p.responseStatus,
      hasResponded: p.responseStatus !== 'invited',
      approvedTermsDigest: p.approvedTermsDigest ?? null,
      respondedAt: p.respondedAt ?? null,
      confirmedAt: p.confirmedAt ?? null,
      ...(isSelf
        ? {
            isSelf: true,
            freeWindows: p.freeWindows ?? null,
            dietaryPrefs: p.dietaryPrefs ?? null,
            approxArea: p.approxArea ?? null,
          }
        : {}),
    };
  });

  return {
    id: session.id,
    kind: session.kind,
    title: session.title,
    city: session.city,
    durationMinutes: session.durationMinutes,
    budgetMinorMin: session.budgetMin ?? null,
    budgetMinorMax: session.budgetMax ?? null,
    currency: session.currency,
    candidateWindows: session.candidateWindows,
    status: session.status,
    isHost: session.organizerAccountId === viewerOwner,
    myParticipantId: selfRow?.id ?? null,
    myStatus: selfRow?.responseStatus ?? null,
    proposals,
    confirmedProposalIndex: session.confirmedProposalIndex ?? null,
    confirmedTermsDigest: session.confirmedTermsDigest ?? null,
    icsContent: session.icsPayload ?? null,
    handoffs,
    participants: participantViews,
    expiresAt: session.expiresAt,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  };
}

function toGuestView(
  session: CoordinationSessionObject,
  participants: readonly CoordinationParticipantObject[],
  guestRow: CoordinationParticipantObject,
): GuestCoordinationView {
  const ordered = sortParticipantObjects(participants);
  const proposals = projectProposalsForViewer(parseSessionProposals(session.proposalsJson), guestRow);
  const storedHandoffs = parseSessionHandoffs(session.handoffsJson);
  const confirmedProposal = findConfirmedProposal(session, proposals);
  const myRideHandoff =
    storedHandoffs?.restaurant && guestRow.responseStatus !== 'declined' && confirmedProposal
      ? buildParticipantRideHandoff({
          proposal: confirmedProposal,
          participant: {
            id: guestRow.id,
            displayLabel: guestRow.displayName,
            role: 'guest',
            approxArea: guestRow.approxArea ?? null,
          },
        })
      : null;

  return {
    sessionId: session.id,
    kind: session.kind,
    title: session.title,
    city: session.city,
    durationMinutes: session.durationMinutes,
    budgetMinorMin: session.budgetMin ?? null,
    budgetMinorMax: session.budgetMax ?? null,
    currency: session.currency,
    candidateWindows: session.candidateWindows,
    status: session.status,
    guest: {
      participantId: guestRow.id,
      displayLabel: guestRow.displayName,
      status: guestRow.responseStatus,
      freeWindows: guestRow.freeWindows ?? null,
      dietaryPrefs: guestRow.dietaryPrefs ?? null,
      approxArea: guestRow.approxArea ?? null,
      approvedTermsDigest: guestRow.approvedTermsDigest ?? null,
      respondedAt: guestRow.respondedAt ?? null,
      confirmedAt: guestRow.confirmedAt ?? null,
    },
    participantSummary: ordered.map((p) => ({
      displayLabel: p.displayName,
      role: toLegacyParticipantRole(p.role),
      status: p.responseStatus,
    })),
    proposals,
    confirmedProposalIndex: session.confirmedProposalIndex ?? null,
    confirmedTermsDigest: session.confirmedTermsDigest ?? null,
    icsContent: session.icsPayload ?? null,
    restaurantHandoff: storedHandoffs?.restaurant ?? null,
    myRideHandoff,
    expiresAt: session.expiresAt,
  };
}

async function queryAllObjects<T>(
  graph: Objects,
  query: Parameters<Objects['query']>[0],
  maxPages = 50,
): Promise<T[]> {
  const collected: T[] = [];
  let cursor: string | undefined;
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
    const page = await graph.query({ ...query, limit: 100, ...(cursor ? { cursor } : {}) });
    for (const item of page.items) {
      collected.push(item.properties as T);
    }
    if (!page.cursor) break;
    cursor = page.cursor;
  }
  return collected;
}

/**
 * Peer Agent-to-Agent (A2A) Discovery, Consent, Dual-Mode Coordination Broker & Multi-User Dinner Service.
 *
 * Backed 100% by EIGOS Ontology objects (`PeerProfile`, `PeerConnection`, `CoordinationSession`,
 * `CoordinationParticipant`), Foundry v0.20.0 allowlisted collaboration Organizations (`pair_*`,
 * `coord_*`), governed Actions (`Actions.apply` with `edit_history` + `execution_trace`),
 * Machinery `CoordinationSessionStateLog` + Automate expiry SLA, and native Foundry PSP.
 *
 * Only hashed invite/guest auth secrets live in minimal strict-private `peer_auth_tokens`.
 */
export class PeerA2AService {
  private readonly publicUrl: string;
  private readonly allowLoopbackHttp: boolean;
  private readonly venueDiscovery?: VenueDiscoveryProvider;
  private readonly nowFn: () => Date;
  private readonly metadata: Metadata;
  private readonly organizations: Organizations;
  private readonly actions: Actions;

  constructor(private readonly db: Database, options: PeerA2AServiceOptions = {}) {
    this.publicUrl = (options.publicUrl ?? 'https://eigos.mandonothing.com').replace(/\/+$/, '');
    this.allowLoopbackHttp = options.allowLoopbackHttp ?? db.sandboxEnabled;
    this.venueDiscovery =
      options.venueDiscovery ??
      (options.venueProvider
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
    this.metadata = options.metadata ?? new Metadata(db);
    this.organizations = new Organizations(db);
    let selfFunctions: Functions;
    selfFunctions = new Functions(
      peerA2AFunctions(db, {
        allowLoopbackHttp: this.allowLoopbackHttp,
        venueDiscovery: this.venueDiscovery,
        getFunctions: () => options.getFunctions?.() ?? (options.computeRegistry ? selfFunctions : undefined),
        now: this.nowFn,
      }),
      peerCoordinationDefinition.functionTypes,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      options.computeRegistry ? { db, computeRegistry: options.computeRegistry } : undefined,
    );
    this.actions = new Actions(db, selfFunctions);
  }

  private get schema(): string {
    return this.db.schema;
  }

  private async activeModel(): Promise<PublishedOntology> {
    return this.metadata.active('Eigos');
  }

  private async loadOwnerAccess(owner: string): Promise<Access> {
    const accountCheck = await this.db.query<{ found: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM ${this.schema}.accounts WHERE owner = $1) AS found`,
      [owner],
    );
    const isConsumerAccount = accountCheck.rows[0]?.found === true;
    return Access.load(this.db, {
      owner,
      scopes: ['ontology:read', 'ontology:write'],
      ...(isConsumerAccount ? { memberAccess: true as const } : {}),
    });
  }

  private async inOwnerTx<T>(owner: string, fn: (client: PoolClient) => Promise<T>): Promise<T> {
    return this.db.transaction(async (client) => {
      await setLocalOwnerIfNeeded(this.db, client, owner);
      return fn(client);
    });
  }

  private async ensurePairOrganization(access: Access, otherOwner: string): Promise<string> {
    const orgId = pairOrgId(access.actorOwner, otherOwner);
    try {
      await this.organizations.create(access, {
        id: orgId,
        displayName: `Peer Pair ${orgId.slice(0, 17)}`,
        description: 'Bilateral consented Peer A2A collaboration Organization',
        members: [{ memberOwner: otherOwner, role: 'admin' }],
      });
    } catch (error) {
      if (!(error instanceof Conflict)) throw error;
      await access.refresh();
      // Ensure caller is a member of the existing pair organization.
      access.forOrganization(orgId);
    }
    return orgId;
  }

  private async readConnectedProfileCards(
    viewerOwner: string,
    targetOwners: readonly string[],
  ): Promise<
    Map<
      string,
      {
        owner: string;
        handle: string;
        displayName: string;
        discoverability: PeerDiscoverability;
        sharedCapabilities: PeerCapability[];
        federatedEndpointUrl: string | null;
        defaultCity: string | null;
      }
    >
  > {
    const unique = [...new Set(targetOwners.filter(Boolean))];
    if (unique.length === 0) return new Map();
    return this.inOwnerTx(viewerOwner, async (client) => {
      const res = await this.db.query<{
        owner: string;
        handle: string;
        display_name: string;
        discoverability: PeerDiscoverability;
        shared_capabilities: PeerCapability[];
        federated_endpoint_url: string | null;
        default_city: string | null;
      }>(
        `
        SELECT owner, handle, display_name, discoverability, shared_capabilities,
               federated_endpoint_url, default_city
        FROM ${this.schema}.peer_read_connected_profiles($1::text[])
        `,
        [unique],
        client,
      );
      return new Map(
        res.rows.map((r) => [
          r.owner,
          {
            owner: r.owner,
            handle: r.handle,
            displayName: r.display_name,
            discoverability: r.discoverability,
            sharedCapabilities: Array.isArray(r.shared_capabilities) ? [...r.shared_capabilities] : [],
            federatedEndpointUrl: r.federated_endpoint_url,
            defaultCity: r.default_city,
          },
        ]),
      );
    });
  }

  private formatConnectionView(
    viewerOwner: string,
    conn: PeerConnectionObject,
    knownPeer?: { handle?: string; displayName?: string },
  ): PeerConnectionView {
    return {
      id: conn.id,
      status: conn.status,
      requestedByMe: conn.requesterAccountId === viewerOwner,
      ...(knownPeer?.handle ? { peerHandle: knownPeer.handle } : {}),
      ...(knownPeer?.displayName ? { peerDisplayName: knownPeer.displayName } : {}),
      scopes: [...conn.scopes],
      inviteExpiresAt: null,
      createdAt: conn.createdAt,
      updatedAt: conn.updatedAt,
    };
  }

  // ---------------------------------------------------------------------------
  // 1. Peer Profiles & Consented Connections
  // ---------------------------------------------------------------------------

  async upsertPeerProfile(owner: string, rawInput: UpsertPeerProfileInput): Promise<PeerProfileView> {
    const input = upsertPeerProfileInputSchema.parse(rawInput);
    validatePeerEndpoints(input.a2aEndpointUrl ?? null, input.a2aJwksUri ?? null, this.allowLoopbackHttp);
    const [access, model] = await Promise.all([this.loadOwnerAccess(owner), this.activeModel()]);

    const ref = await this.actions.apply(
      access,
      model,
      peerCoordinationActions.upsertProfile,
      input,
      `peer-profile:${randomUUID()}`,
    );
    const obj = await new Objects(this.db, model, access).read(ref);
    return toProfileView(obj.properties as PeerProfileObject);
  }

  async getPeerProfile(owner: string): Promise<PeerProfileView | null> {
    const [access, model] = await Promise.all([this.loadOwnerAccess(owner), this.activeModel()]);
    const graph = new Objects(this.db, model, access);
    const existing = await graph
      .read({ type: peerProfileType, id: peerProfileObjectId(owner) })
      .catch((error) => {
        if (error instanceof NotFound) return undefined;
        throw error;
      });
    return existing ? toProfileView(existing.properties as PeerProfileObject) : null;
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
    const scopes = [...new Set(input.scopes ?? ([...DEFAULT_PEER_CAPABILITIES] as PeerCapability[]))];
    const ttlHours = input.ttlHours ?? 72;
    const now = this.nowFn();
    const expiresAt = new Date(now.getTime() + ttlHours * 3600_000);
    const { raw, hash } = generatePeerSecretToken();
    const id = randomUUID();

    await this.inOwnerTx(owner, async (client) => {
      await this.db.query(
        `
        INSERT INTO ${this.schema}.peer_auth_tokens (
          id, token_type, token_hash, owner_account_id, scopes, expires_at, created_at
        )
        VALUES ($1, 'invite', $2, $3, $4::jsonb, $5, $6)
        `,
        [id, hash, owner, JSON.stringify(scopes), expiresAt, now],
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

    // Peek inviter from hashed token table (RLS checks exact invite hash).
    const inviter = await this.inOwnerTx(owner, async (client) => {
      await this.db.query(
        `SELECT pg_catalog.set_config('eigos.peer_invite_hash', $1, true)`,
        [codeHash],
        client,
      );
      const res = await this.db.query<{
        owner_account_id: string;
        expires_at: Date;
        revoked_at: Date | null;
        used_at: Date | null;
      }>(
        `
        SELECT owner_account_id, expires_at, revoked_at, used_at
        FROM ${this.schema}.peer_auth_tokens
        WHERE token_type = 'invite' AND token_hash = $1
        `,
        [codeHash],
        client,
      );
      await this.db.query(`SELECT pg_catalog.set_config('eigos.peer_invite_hash', '', true)`, [], client);
      const row = res.rows[0];
      if (!row || row.revoked_at || row.used_at) {
        throw new NotFound('Peer invite link is invalid or has already been used');
      }
      if (row.expires_at.getTime() <= now.getTime()) {
        throw new Conflict('Peer invite link has expired');
      }
      if (row.owner_account_id === owner) {
        throw new InvalidInput('You cannot accept your own peer invite link');
      }
      return row.owner_account_id;
    });

    const [access, model] = await Promise.all([this.loadOwnerAccess(owner), this.activeModel()]);
    const orgId = await this.ensurePairOrganization(access, inviter);
    const orgAccess = access.forOrganization(orgId);

    const ref = await this.actions.apply(
      orgAccess,
      model,
      peerCoordinationActions.requestConnection,
      { inviteCode: input.code },
      `peer-invite-accept:${randomUUID()}`,
    );
    const obj = await new Objects(this.db, model, orgAccess).read(ref);
    const connProps = obj.properties as PeerConnectionObject;

    const cards = await this.readConnectedProfileCards(owner, [inviter]);
    const card = cards.get(inviter);
    return this.formatConnectionView(owner, connProps, card);
  }

  async requestPeerConnection(owner: string, rawInput: RequestPeerConnectionInput): Promise<PeerConnectionView> {
    const input = requestPeerConnectionInputSchema.parse(rawInput);
    const normalizedHandle = normalizePeerHandle(input.handle);

    const target = await this.inOwnerTx(owner, async (client) => {
      const res = await this.db.query<{
        owner: string;
        handle: string;
        display_name: string;
        discoverability: PeerDiscoverability;
      }>(
        `SELECT owner, handle, display_name, discoverability FROM ${this.schema}.peer_resolve_handle($1)`,
        [normalizedHandle],
        client,
      );
      return res.rows[0];
    });

    if (!target) {
      throw new NotFound('Peer handle is unavailable for direct connection requests');
    }
    if (target.owner === owner) {
      throw new InvalidInput('You cannot send a peer connection request to yourself');
    }

    const [access, model] = await Promise.all([this.loadOwnerAccess(owner), this.activeModel()]);
    const expectedPairOrg = pairOrgId(owner, target.owner);
    if (target.discoverability !== 'contacts_only') {
      let alreadyAccepted = false;
      if (access.canReadScope(`org:${expectedPairOrg}`)) {
        const existingAccepted = await new Objects(this.db, model, access.forOrganization(expectedPairOrg)).query({
          type: peerConnectionType,
          where: { status: 'accepted' },
          limit: 1,
        });
        alreadyAccepted = existingAccepted.items.length > 0;
      }
      if (!alreadyAccepted) {
        throw new NotFound('Peer handle is unavailable for direct connection requests');
      }
    }

    const orgId = await this.ensurePairOrganization(access, target.owner);
    const orgAccess = access.forOrganization(orgId);

    const ref = await this.actions.apply(
      orgAccess,
      model,
      peerCoordinationActions.requestConnection,
      {
        handle: input.handle,
        ...(input.scopes ? { scopes: input.scopes } : {}),
      },
      `peer-conn-request:${randomUUID()}`,
    );
    const obj = await new Objects(this.db, model, orgAccess).read(ref);
    const connProps = obj.properties as PeerConnectionObject;

    return this.formatConnectionView(owner, connProps, {
      handle: target.handle,
      displayName: target.display_name,
    });
  }

  async respondPeerConnection(owner: string, rawInput: RespondPeerConnectionInput): Promise<PeerConnectionView> {
    const input = respondPeerConnectionInputSchema.parse(rawInput);
    const now = this.nowFn();

    // 1. Check if connectionId refers to an open invite token owned by the caller.
    if (uuidPattern.test(input.connectionId)) {
      const inviteOutcome = await this.inOwnerTx(owner, async (client) => {
        const res = await this.db.query<{
          id: string;
          scopes: string[];
          expires_at: Date;
          revoked_at: Date | null;
          used_at: Date | null;
          created_at: Date;
        }>(
          `
          SELECT id, scopes, expires_at, revoked_at, used_at, created_at
          FROM ${this.schema}.peer_auth_tokens
          WHERE id = $1 AND token_type = 'invite' AND owner_account_id = $2
          FOR UPDATE
          `,
          [input.connectionId, owner],
          client,
        );
        const row = res.rows[0];
        if (!row || row.used_at || row.revoked_at) return null;
        if (input.action !== 'revoke') {
          throw new Conflict('Open invite links can only be revoked by their creator');
        }
        await this.db.query(
          `UPDATE ${this.schema}.peer_auth_tokens SET revoked_at = $2 WHERE id = $1`,
          [row.id, now],
          client,
        );
        return {
          id: row.id,
          status: 'revoked' as const,
          requestedByMe: true,
          scopes: Array.isArray(row.scopes) ? [...row.scopes] : [],
          inviteExpiresAt: row.expires_at.toISOString(),
          createdAt: row.created_at.toISOString(),
          updatedAt: now.toISOString(),
        };
      });
      if (inviteOutcome) return inviteOutcome;
    }

    // 2. Otherwise locate the bilateral PeerConnection object across the caller's pair_* orgs.
    const [access, model] = await Promise.all([this.loadOwnerAccess(owner), this.activeModel()]);
    const existing = await new Objects(this.db, model, access)
      .read({ type: peerConnectionType, id: input.connectionId })
      .catch((error) => {
        if (error instanceof NotFound) throw new NotFound('Peer connection not found');
        throw error;
      });

    const existingProps = existing.properties as PeerConnectionObject;
    const orgAccess = access.forOrganization(existingProps.organizationId);
    await this.actions.apply(
      orgAccess,
      model,
      peerCoordinationActions.respondConnection,
      { connection: existing.ref, action: input.action },
      `peer-conn-respond:${randomUUID()}`,
    );
    const updatedObj = await new Objects(this.db, model, orgAccess).read(existing.ref);
    const updatedProps = updatedObj.properties as PeerConnectionObject;

    const peerOwner = updatedProps.ownerA === owner ? updatedProps.ownerB : updatedProps.ownerA;
    const cards =
      updatedProps.status === 'accepted'
        ? await this.readConnectedProfileCards(owner, [peerOwner])
        : new Map();
    return this.formatConnectionView(owner, updatedProps, cards.get(peerOwner));
  }

  async listPeerConnections(owner: string): Promise<PeerConnectionView[]> {
    const [access, model] = await Promise.all([this.loadOwnerAccess(owner), this.activeModel()]);

    const connections = await queryAllObjects<PeerConnectionObject>(
      new Objects(this.db, model, access),
      { type: peerConnectionType },
    );

    const acceptedPeerOwners = connections
      .filter((c) => c.status === 'accepted')
      .map((c) => (c.ownerA === owner ? c.ownerB : c.ownerA));
    const cards = await this.readConnectedProfileCards(owner, acceptedPeerOwners);

    const openInvites = await this.inOwnerTx(owner, async (client) => {
      const res = await this.db.query<{
        id: string;
        scopes: string[];
        expires_at: Date;
        created_at: Date;
      }>(
        `
        SELECT id, scopes, expires_at, created_at
        FROM ${this.schema}.peer_auth_tokens
        WHERE token_type = 'invite'
          AND owner_account_id = $1
          AND used_at IS NULL
          AND revoked_at IS NULL
        ORDER BY created_at DESC
        LIMIT 50
        `,
        [owner],
        client,
      );
      return res.rows.map<PeerConnectionView>((row) => ({
        id: row.id,
        status: 'invite_open',
        requestedByMe: true,
        scopes: Array.isArray(row.scopes) ? [...row.scopes] : [],
        inviteExpiresAt: row.expires_at.toISOString(),
        createdAt: row.created_at.toISOString(),
        updatedAt: row.created_at.toISOString(),
      }));
    });

    const views: PeerConnectionView[] = [
      ...connections.map((c) => {
        const peerOwner = c.ownerA === owner ? c.ownerB : c.ownerA;
        return this.formatConnectionView(owner, c, c.status === 'accepted' ? cards.get(peerOwner) : undefined);
      }),
      ...openInvites,
    ];

    views.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return views;
  }

  async discoverPeerAgents(owner: string, rawInput: DiscoverPeerAgentsInput = {}): Promise<PeerAgentCard[]> {
    const input = discoverPeerAgentsInputSchema.parse(rawInput);
    const [access, model] = await Promise.all([this.loadOwnerAccess(owner), this.activeModel()]);

    const accepted = await queryAllObjects<PeerConnectionObject>(
      new Objects(this.db, model, access),
      { type: peerConnectionType, where: { status: 'accepted' } },
    );

    const peerOwners = accepted.map((c) => (c.ownerA === owner ? c.ownerB : c.ownerA));
    const cards = await this.readConnectedProfileCards(owner, peerOwners);
    const queryLower = input.query?.trim().toLowerCase();

    return [...cards.values()]
      .filter((card) => {
        if (input.capability && !card.sharedCapabilities.includes(input.capability)) return false;
        if (
          queryLower &&
          !card.handle.toLowerCase().includes(queryLower) &&
          !card.displayName.toLowerCase().includes(queryLower)
        ) {
          return false;
        }
        return true;
      })
      .sort((a, b) => a.handle.localeCompare(b.handle))
      .map<PeerAgentCard>((card) => ({
        handle: card.handle,
        displayName: card.displayName,
        sharedCapabilities: [...card.sharedCapabilities],
        deliveryMode: card.federatedEndpointUrl ? 'a2a_push' : 'inbox',
        ...(card.defaultCity ? { city: card.defaultCity } : {}),
      }));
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
    const orgId = coordOrgId(sessionId);
    const uniquePeerHandles = [...new Set(input.peerHandles.map(normalizePeerHandle))];

    const [access, model] = await Promise.all([this.loadOwnerAccess(hostOwner), this.activeModel()]);
    const hostProfile = await this.getPeerProfile(hostOwner);

    // Pre-verify every invited peer has an accepted PeerConnection BEFORE creating coord_<sessionId>.
    const resolvedPeers: Array<{
      owner: string;
      handle: string;
      displayName: string;
      federatedEndpointUrl: string | null;
    }> = [];

    if (uniquePeerHandles.length > 0) {
      await this.inOwnerTx(hostOwner, async (client) => {
        const resolvedOwners: Array<{ owner: string; handle: string; displayName: string }> = [];
        for (const handle of uniquePeerHandles) {
          const res = await this.db.query<{ owner: string; handle: string; display_name: string }>(
            `SELECT owner, handle, display_name FROM ${this.schema}.peer_resolve_handle($1)`,
            [handle],
            client,
          );
          const found = res.rows[0];
          if (!found || found.owner === hostOwner) {
            throw new PermissionDenied(`Cannot invite @${handle}: an accepted peer connection is required`);
          }
          resolvedOwners.push({ owner: found.owner, handle: found.handle, displayName: found.display_name });
        }

        const cardsRes = await this.db.query<{
          owner: string;
          handle: string;
          display_name: string;
          federated_endpoint_url: string | null;
        }>(
          `SELECT owner, handle, display_name, federated_endpoint_url
           FROM ${this.schema}.peer_read_connected_profiles($1::text[])`,
          [resolvedOwners.map((p) => p.owner)],
          client,
        );
        const cardByOwner = new Map(cardsRes.rows.map((r) => [r.owner, r]));

        for (const peer of resolvedOwners) {
          const pOrg = pairOrgId(hostOwner, peer.owner);
          let pairAccess: Access;
          try {
            pairAccess = access.forOrganization(pOrg);
          } catch {
            throw new PermissionDenied(`Cannot invite @${peer.handle}: an accepted peer connection is required`);
          }
          const accepted = await new Objects(this.db, model, pairAccess, client).query({
            type: peerConnectionType,
            where: { status: 'accepted' },
            limit: 1,
          });
          if (accepted.items.length === 0) {
            throw new PermissionDenied(`Cannot invite @${peer.handle}: an accepted peer connection is required`);
          }
          const card = cardByOwner.get(peer.owner);
          resolvedPeers.push({
            owner: peer.owner,
            handle: card?.handle ?? peer.handle,
            displayName: card?.display_name ?? peer.displayName,
            federatedEndpointUrl: card?.federated_endpoint_url ?? null,
          });
        }
      });
    }

    const guestTokens = input.guestLabels.map((label) => {
      const { raw, hash } = generatePeerSecretToken();
      const participantId = randomUUID();
      return { participantId, displayLabel: label, raw, hash };
    });

    const orgMembers: Array<{ memberOwner: string; role: 'editor' | 'admin' | 'viewer' }> = [
      ...resolvedPeers.map((peer) => ({ memberOwner: peer.owner, role: 'editor' as const })),
      { memberOwner: PEER_SOLVER_ACTOR, role: 'editor' as const },
      ...(guestTokens.length > 0 ? [{ memberOwner: PEER_GUEST_ACTOR, role: 'editor' as const }] : []),
    ];

    await this.organizations.create(access, {
      id: orgId,
      displayName: input.title,
      description: `Peer A2A dinner coordination (${input.city})`,
      members: orgMembers,
    });

    await ensureCoordinationSessionExpiryRules(this.db, this.metadata, this.actions, access, orgId, {
      expiresAt,
      now,
    });

    const orgAccess = access.forOrganization(orgId);
    const hostDietaryPrefs = input.hostDietaryPrefs ?? hostProfile?.defaultDietaryPrefs;
    const hostApproxArea = input.hostApproxArea ?? hostProfile?.defaultArea ?? undefined;

    await this.actions.apply(
      orgAccess,
      model,
      peerCoordinationActions.proposeDinner,
      {
        sessionId,
        title: input.title,
        city: input.city,
        durationMinutes: input.durationMinutes,
        ...(input.budgetMinorMin !== undefined ? { budgetMinorMin: input.budgetMinorMin } : {}),
        ...(input.budgetMinorMax !== undefined ? { budgetMinorMax: input.budgetMinorMax } : {}),
        currency: input.currency,
        candidateWindows: input.candidateWindows,
        peerHandles: uniquePeerHandles,
        guestLabels: input.guestLabels,
        ...(guestTokens.length > 0
          ? { guestParticipantIds: guestTokens.map((g) => g.participantId) }
          : {}),
        ...(input.hostFreeWindows ? { hostFreeWindows: input.hostFreeWindows } : {}),
        ...(hostDietaryPrefs ? { hostDietaryPrefs } : {}),
        ...(hostApproxArea ? { hostApproxArea } : {}),
        ...(input.venueCandidates ? { venueCandidates: input.venueCandidates } : {}),
        expiresInHours: input.expiresInHours,
        expiresAt: expiresAt.toISOString(),
      },
      `peer-propose:${sessionId}`,
    );

    const guestInvites: GuestInviteLink[] = [];
    if (guestTokens.length > 0) {
      await this.inOwnerTx(hostOwner, async (client) => {
        for (const guest of guestTokens) {
          await this.db.query(
            `
            INSERT INTO ${this.schema}.peer_auth_tokens (
              id, token_type, token_hash, session_id, org_id, participant_id, owner_account_id, expires_at, created_at
            )
            VALUES ($1, 'guest', $2, $3, $4, $5, $6, $7, $8)
            `,
            [randomUUID(), guest.hash, sessionId, orgId, guest.participantId, hostOwner, expiresAt, now],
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
    }

    // Mode 2 Federated A2A Push runs AFTER DB commit so unreachable peers never block session creation.
    const pushPeers = resolvedPeers.filter((p) => Boolean(p.federatedEndpointUrl));
    if (pushPeers.length > 0) {
      const participants = await new Objects(this.db, model, orgAccess).follow(
        { type: coordinationSessionType, id: sessionId },
        'participants',
        coordinationSessionType,
        100,
      );
      const participantByOwner = new Map(
        participants.map((item) => [(item.properties as CoordinationParticipantObject).participantOwner, item]),
      );

      const inquiry: PeerA2aInquiryPayload = {
        kind: 'eigos.peer.coordination_inquiry',
        version: '1',
        sessionId,
        title: input.title,
        city: input.city,
        durationMinutes: input.durationMinutes,
        candidateWindows: input.candidateWindows,
        hostHandle: hostProfile?.handle ?? 'host',
        hostDisplayName: hostProfile?.displayName ?? 'Host',
        budgetMinorMax: input.budgetMinorMax ?? null,
        currency: input.currency,
        expiresAt: expiresAt.toISOString(),
        replyInstructions:
          'Respond via EIGOS MCP peer_respond_coordination with freeWindows, dietaryPrefs, and coarse approxArea.',
      };

      const pushOutcomes = await Promise.all(
        pushPeers.map(async (peer) => ({
          peerOwner: peer.owner,
          result: await dispatchPeerA2aPush(peer.federatedEndpointUrl!, inquiry, {
            allowLoopbackHttp: this.allowLoopbackHttp,
          }),
        })),
      );

      const graph = new Objects(this.db, model, orgAccess);
      for (const outcome of pushOutcomes) {
        const participant = participantByOwner.get(outcome.peerOwner);
        if (!participant) continue;
        // P2-9: Re-read latest participant revision and handle revision Conflicts non-fatally so
        // concurrent peer responses during Mode-2 HTTP push never abort post-commit or drop guestInvites.
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const latest = await graph.read(participant.ref);
            await graph.edit(latest.ref, latest.revision, {
              pushStatus: outcome.result.status,
              updatedAt: this.nowFn().toISOString(),
            });
            break;
          } catch (error) {
            if (error instanceof Conflict && attempt === 0) continue;
            break;
          }
        }
      }
    }

    const session = await this.getCoordinationSession(hostOwner, sessionId);
    return { session, guestInvites };
  }

  async listPendingCoordinations(owner: string): Promise<CoordinationSessionView[]> {
    const [access, model] = await Promise.all([this.loadOwnerAccess(owner), this.activeModel()]);
    const graph = new Objects(this.db, model, access);
    const activeSessions = (
      await queryAllObjects<CoordinationSessionObject>(graph, {
        type: coordinationSessionType,
        filter: {
          op: 'in',
          property: 'status',
          values: ['collecting', 'proposed', 'confirmed'],
        },
        orderBy: [{ property: 'updatedAt', direction: 'desc' }],
      })
    )
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 50);

    const views: CoordinationSessionView[] = [];
    for (const session of activeSessions) {
      const orgAccess = access.forOrganization(session.organizationId);
      const orgGraph = new Objects(this.db, model, orgAccess);
      const linked = await orgGraph.follow(
        { type: coordinationSessionType, id: session.id },
        'participants',
        coordinationSessionType,
        100,
      );
      views.push(
        toSessionView(
          session,
          linked.map((item) => item.properties as CoordinationParticipantObject),
          owner,
        ),
      );
    }
    return views;
  }

  private resolveSessionOrgAccess(access: Access, sessionId: string): Access {
    if (!uuidPattern.test(sessionId)) {
      throw new NotFound('Coordination session not found');
    }
    try {
      return access.forOrganization(coordOrgId(sessionId));
    } catch {
      throw new NotFound('Coordination session not found');
    }
  }

  async getCoordinationSession(owner: string, sessionId: string): Promise<CoordinationSessionView> {
    const [access, model] = await Promise.all([this.loadOwnerAccess(owner), this.activeModel()]);
    const orgAccess = this.resolveSessionOrgAccess(access, sessionId);

    const graph = new Objects(this.db, model, orgAccess);
    const sessionObj = await graph
      .read({ type: coordinationSessionType, id: sessionId })
      .catch((error) => {
        if (error instanceof NotFound) throw new NotFound('Coordination session not found');
        throw error;
      });
    const linked = await graph.follow(sessionObj.ref, 'participants', coordinationSessionType, 100);
    return toSessionView(
      sessionObj.properties as CoordinationSessionObject,
      linked.map((item) => item.properties as CoordinationParticipantObject),
      owner,
    );
  }

  async submitCoordinationResponse(
    owner: string,
    rawInput: SubmitCoordinationResponseInput,
  ): Promise<CoordinationSessionView> {
    const input = submitCoordinationResponseInputSchema.parse(rawInput);
    const [access, model] = await Promise.all([this.loadOwnerAccess(owner), this.activeModel()]);
    const orgAccess = this.resolveSessionOrgAccess(access, input.sessionId);
    const sessionRef: ObjectRef = { type: coordinationSessionType, id: input.sessionId };

    await this.actions.apply(
      orgAccess,
      model,
      peerCoordinationActions.respondCoordination,
      {
        session: sessionRef,
        status: input.status,
        ...(input.freeWindows ? { freeWindows: input.freeWindows } : {}),
        ...(input.dietaryPrefs ? { dietaryPrefs: input.dietaryPrefs } : {}),
        ...(input.approxArea ? { approxArea: input.approxArea } : {}),
      },
      `peer-respond:${randomUUID()}`,
    );

    const graph = new Objects(this.db, model, orgAccess);
    const linked = await graph.follow(sessionRef, 'participants', coordinationSessionType, 100);
    const participants = linked.map((item) => item.properties as CoordinationParticipantObject);
    const allResponded = participants.every((p) => p.responseStatus !== 'invited');
    const activeParticipants = participants.filter((p) => p.responseStatus !== 'declined');
    const hasNonOrganizerActive = activeParticipants.some((p) => p.role !== 'organizer');

    if (allResponded && activeParticipants.length >= 2 && hasNonOrganizerActive) {
      try {
        await this.actions.apply(
          orgAccess,
          model,
          peerCoordinationActions.computeProposals,
          { session: sessionRef },
          `peer-autocompute:${randomUUID()}`,
        );
      } catch (error) {
        if (!(error instanceof Conflict)) throw error;
      }
    }

    return this.getCoordinationSession(owner, input.sessionId);
  }

  async computeCoordinationProposals(
    owner: string,
    rawInput: ComputeCoordinationProposalsInput,
  ): Promise<CoordinationSessionView> {
    const input = computeCoordinationProposalsInputSchema.parse(rawInput);
    const [access, model] = await Promise.all([this.loadOwnerAccess(owner), this.activeModel()]);
    const orgAccess = this.resolveSessionOrgAccess(access, input.sessionId);
    const sessionRef: ObjectRef = { type: coordinationSessionType, id: input.sessionId };

    await this.actions.apply(
      orgAccess,
      model,
      peerCoordinationActions.computeProposals,
      {
        session: sessionRef,
        ...(input.venueCandidates ? { venueCandidates: input.venueCandidates } : {}),
      },
      `peer-compute:${randomUUID()}`,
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
    const [access, model] = await Promise.all([this.loadOwnerAccess(owner), this.activeModel()]);
    const orgAccess = this.resolveSessionOrgAccess(access, input.sessionId);
    const sessionRef: ObjectRef = { type: coordinationSessionType, id: input.sessionId };

    await this.actions.apply(
      orgAccess,
      model,
      peerCoordinationActions.confirmProposal,
      {
        session: sessionRef,
        termsDigest: input.termsDigest,
      },
      `peer-confirm:${randomUUID()}`,
    );

    return this.getCoordinationSession(owner, input.sessionId);
  }

  async cancelCoordinationSession(
    owner: string,
    rawInput: CancelCoordinationSessionInput,
  ): Promise<CoordinationSessionView> {
    const input = cancelCoordinationSessionInputSchema.parse(rawInput);
    const [access, model] = await Promise.all([this.loadOwnerAccess(owner), this.activeModel()]);
    const orgAccess = this.resolveSessionOrgAccess(access, input.sessionId);
    const sessionRef: ObjectRef = { type: coordinationSessionType, id: input.sessionId };

    await this.actions.apply(
      orgAccess,
      model,
      peerCoordinationActions.cancelSession,
      {
        session: sessionRef,
        ...(input.reason ? { reason: input.reason } : {}),
      },
      `peer-cancel:${randomUUID()}`,
    );

    return this.getCoordinationSession(owner, input.sessionId);
  }

  async expireCoordinationSession(owner: string, sessionId: string): Promise<CoordinationSessionView> {
    const [access, model] = await Promise.all([this.loadOwnerAccess(owner), this.activeModel()]);
    const orgAccess = this.resolveSessionOrgAccess(access, sessionId);
    const sessionRef: ObjectRef = { type: coordinationSessionType, id: sessionId };

    await this.actions.apply(
      orgAccess,
      model,
      peerCoordinationActions.expireSession,
      { session: sessionRef },
      `peer-expire:${randomUUID()}`,
    );

    return this.getCoordinationSession(owner, sessionId);
  }

  // ---------------------------------------------------------------------------
  // 3. Thin /c/:token Guest BFF (Backed by peer_auth_tokens + Governed Actions)
  // ---------------------------------------------------------------------------

  private async resolveGuestPrincipal(rawToken: string): Promise<{
    sessionId: string;
    orgId: string;
    participantId: string;
    guestOrgAccess: Access;
    model: PublishedOntology;
  }> {
    const token = rawToken.trim();
    if (token.length < 16 || token.length > 256) {
      throw new NotFound('Guest coordination link is invalid');
    }
    const tokenHash = hashPeerSecretToken(token);
    const now = this.nowFn();

    const row = await this.db.transaction(async (client) => {
      await this.db.query(
        `SELECT pg_catalog.set_config('eigos.peer_guest_token_hash', $1, true)`,
        [tokenHash],
        client,
      );
      const res = await this.db.query<{
        session_id: string | null;
        org_id: string | null;
        participant_id: string | null;
        expires_at: Date;
        revoked_at: Date | null;
      }>(
        `
        SELECT session_id, org_id, participant_id, expires_at, revoked_at
        FROM ${this.schema}.peer_auth_tokens
        WHERE token_type = 'guest' AND token_hash = $1
        `,
        [tokenHash],
        client,
      );
      return res.rows[0];
    });

    if (!row || !row.session_id || !row.org_id || !row.participant_id) {
      throw new NotFound('Guest coordination link is invalid');
    }
    if (row.revoked_at) {
      throw new Conflict('Coordination session has been canceled');
    }
    if (row.expires_at.getTime() <= now.getTime()) {
      throw new Conflict('Guest coordination link has expired');
    }

    const model = await this.activeModel();
    const baseGuestAccess = await Access.load(this.db, {
      owner: PEER_GUEST_ACTOR,
      clientId: `guest:${row.participant_id}`,
      scopes: ['ontology:read', 'ontology:write'],
    });
    const guestOrgAccess = baseGuestAccess.forOrganization(row.org_id);
    return {
      sessionId: row.session_id,
      orgId: row.org_id,
      participantId: row.participant_id,
      guestOrgAccess,
      model,
    };
  }

  async readGuestCoordinationByToken(rawToken: string): Promise<GuestCoordinationView> {
    const { sessionId, participantId, guestOrgAccess, model } = await this.resolveGuestPrincipal(rawToken);
    const now = this.nowFn();

    return this.db.withOwner(PEER_GUEST_ACTOR, async () => {
      const graph = new Objects(this.db, model, guestOrgAccess);
      const sessionObj = await graph
        .read({ type: coordinationSessionType, id: sessionId })
        .catch((error) => {
          if (error instanceof NotFound) throw new NotFound('Coordination session not found');
          throw error;
        });
      const session = sessionObj.properties as CoordinationSessionObject;
      if (session.status === 'canceled') {
        throw new Conflict('Coordination session has been canceled');
      }
      if (session.status === 'expired' || Date.parse(session.expiresAt) <= now.getTime()) {
        throw new Conflict('Coordination session has expired');
      }
      const linked = await graph.follow(sessionObj.ref, 'participants', coordinationSessionType, 100);
      const participants = linked.map((item) => item.properties as CoordinationParticipantObject);
      const guestRow = participants.find((p) => p.id === participantId && p.role === 'guest');
      if (!guestRow) {
        throw new NotFound('Guest coordination link is invalid');
      }
      return toGuestView(session, participants, guestRow);
    });
  }

  async submitGuestCoordinationResponse(
    rawToken: string,
    rawInput: SubmitGuestCoordinationResponseInput,
  ): Promise<GuestCoordinationView> {
    const input = submitGuestCoordinationResponseInputSchema.parse(rawInput);
    const { sessionId, participantId, guestOrgAccess, model } = await this.resolveGuestPrincipal(rawToken);
    const sessionRef: ObjectRef = { type: coordinationSessionType, id: sessionId };

    await this.db.withOwner(PEER_GUEST_ACTOR, async () => {
      await this.actions.apply(
        guestOrgAccess,
        model,
        peerCoordinationActions.respondCoordination,
        {
          session: sessionRef,
          status: input.status,
          participantId,
          ...(input.freeWindows ? { freeWindows: input.freeWindows } : {}),
          ...(input.dietaryPrefs ? { dietaryPrefs: input.dietaryPrefs } : {}),
          ...(input.approxArea ? { approxArea: input.approxArea } : {}),
        },
        `peer-guest-respond:${randomUUID()}`,
      );

      const graph = new Objects(this.db, model, guestOrgAccess);
      const linked = await graph.follow(sessionRef, 'participants', coordinationSessionType, 100);
      const participants = linked.map((item) => item.properties as CoordinationParticipantObject);
      const allResponded = participants.every((p) => p.responseStatus !== 'invited');
      const activeParticipants = participants.filter((p) => p.responseStatus !== 'declined');
      const hasNonOrganizerActive = activeParticipants.some((p) => p.role !== 'organizer');

      if (allResponded && activeParticipants.length >= 2 && hasNonOrganizerActive) {
        try {
          await this.actions.apply(
            guestOrgAccess,
            model,
            peerCoordinationActions.computeProposals,
            { session: sessionRef },
            `peer-guest-autocompute:${randomUUID()}`,
          );
        } catch (error) {
          if (!(error instanceof Conflict)) throw error;
        }
      }
    });

    return this.readGuestCoordinationByToken(rawToken);
  }

  async confirmGuestCoordinationProposal(
    rawToken: string,
    rawInput: ConfirmGuestCoordinationProposalInput,
  ): Promise<GuestCoordinationView> {
    const input = confirmGuestCoordinationProposalInputSchema.parse(rawInput);
    const { sessionId, participantId, guestOrgAccess, model } = await this.resolveGuestPrincipal(rawToken);
    const sessionRef: ObjectRef = { type: coordinationSessionType, id: sessionId };

    await this.db.withOwner(PEER_GUEST_ACTOR, async () => {
      await this.actions.apply(
        guestOrgAccess,
        model,
        peerCoordinationActions.confirmProposal,
        {
          session: sessionRef,
          termsDigest: input.termsDigest,
          participantId,
        },
        `peer-guest-confirm:${randomUUID()}`,
      );
    });

    return this.readGuestCoordinationByToken(rawToken);
  }
}
