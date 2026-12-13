import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Conflict, InvalidInput, NotFound, PermissionDenied, digest } from '../../core/identity.js';
import {
  PEER_DINNER_ML_ORG_ID,
  PEER_GUEST_ACTOR,
  PEER_GUEST_GROUP,
  PEER_SOLVER_ACTOR,
  PEER_SOLVER_GROUP,
  cancelCoordinationSessionActionInputSchema,
  computeCoordinationProposalsActionInputSchema,
  confirmCoordinationProposalActionInputSchema,
  coordOrgId,
  coordinationParticipantType,
  coordinationSessionParticipantsLink,
  coordinationSessionType,
  coordinationStatusToCommitmentState,
  expireCoordinationSessionActionInputSchema,
  pairOrgId,
  peerConnectionType,
  peerCoordinationActions,
  peerCoordinationFunctionNames,
  peerProfileObjectId,
  peerProfileType,
  proposeDinnerCoordinationActionInputSchema,
  rankCoordinationDinnerProposalsInputSchema,
  rankCoordinationDinnerProposalsResultSchema,
  requestPeerConnectionActionInputSchema,
  respondCoordinationActionInputSchema,
  respondPeerConnectionActionInputSchema,
  upsertPeerProfileActionInputSchema,
  type CoordinationParticipantObject,
  type CoordinationSessionObject,
  type OntologyPeerConnectionStatus,
  type PeerConnectionObject,
  type PeerProfileObject,
  type RankCoordinationDinnerProposalsResult,
} from '../../ontology/peer-a2a.js';
import type { ObjectRef } from '../../ontology/schema.js';
import { Access } from '../../runtime/access.js';
import { ComputeRegistry, type PredictionOutcomeRecord } from '../../runtime/compute-registry.js';
import type { Database, Sql } from '../../runtime/database.js';
import { appendTrace } from '../../runtime/execution-trace.js';
import type { FunctionContext, FunctionHandler, Functions } from '../../runtime/functions.js';
import type { PublishedOntology } from '../../runtime/metadata.js';
import { Objects } from '../../runtime/objects.js';
import { orgScopeOwner, parseOrgScopeOwner } from '../../runtime/organizations.js';
import { syncCoordinationSessionExpiryRuleForTransition } from '../../solutions/eigos/automations.js';
import { timingSafeHexEquals } from '../scheduling/multi-leg-replan-model.js';
import {
  DEFAULT_PEER_DINNER_ENDPOINT_NAME,
  PEER_DINNER_FEATURE_SPEC_DIGEST,
  generatePeerDinnerCandidatesWithFeatures,
  peerDinnerScoreResponseSchema,
  type PeerDinnerCandidateWithFeatures,
  type PeerDinnerScoreResponse,
} from './dinner-ranker-model.js';
import { buildDinnerIcs } from './ics.js';
import { validatePeerEndpoints } from './push.js';
import {
  buildSharedRestaurantHandoff,
  computeCoarseMidpoint,
  mergeDietaryAndBudget,
  solveDinnerProposals,
  type SolverParticipantInput,
} from './solver.js';
import {
  DEFAULT_PEER_CAPABILITIES,
  normalizePeerHandle,
  peerCapabilitySchema,
  quantizeApproxArea,
  venueCandidateSchema,
  type CoordinationHandoffs,
  type DinnerProposal,
  type ParticipantRole,
  type VenueCandidate,
} from './types.js';
import type { z } from 'zod';
type PeerCapability = z.infer<typeof peerCapabilitySchema>;
import { LIVE_VENUE_DEFAULT_LIMIT, type VenueDiscoveryProvider } from './venue-discovery.js';

export interface PeerA2AFunctionOptions {
  allowLoopbackHttp?: boolean;
  venueDiscovery?: VenueDiscoveryProvider;
  getFunctions?: () => Functions | undefined;
  now?: () => Date;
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

export function toLegacyParticipantRole(role: CoordinationParticipantObject['role']): ParticipantRole {
  if (role === 'organizer') return 'host';
  if (role === 'member') return 'peer';
  return 'guest';
}

export function parseSessionProposals(proposalsJson: string): DinnerProposal[] {
  try {
    const parsed = JSON.parse(proposalsJson) as unknown;
    return Array.isArray(parsed) ? (parsed as DinnerProposal[]) : [];
  } catch {
    return [];
  }
}

export function parseSessionHandoffs(handoffsJson: string | null | undefined): CoordinationHandoffs | null {
  if (!handoffsJson) return null;
  try {
    const parsed = JSON.parse(handoffsJson) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as CoordinationHandoffs) : null;
  } catch {
    return null;
  }
}

export async function setLocalOwnerIfNeeded(db: Database, client: Sql, actorOwner: string): Promise<void> {
  if (!db.ownerIsolation) {
    await db.query(`SELECT pg_catalog.set_config('eigos.owner', $1, true)`, [actorOwner], client);
  }
}

function assertSessionMutable(session: CoordinationSessionObject, now: Date): void {
  if (session.status === 'canceled') {
    throw new Conflict('Coordination session has been canceled');
  }
  if (session.status === 'confirmed') {
    throw new Conflict('Coordination session is already confirmed and locked');
  }
  if (session.status === 'expired' || Date.parse(session.expiresAt) <= now.getTime()) {
    throw new Conflict('Coordination session has expired');
  }
}

function toSolverInputs(participants: readonly CoordinationParticipantObject[]): SolverParticipantInput[] {
  return participants.map((p) => ({
    id: p.id,
    displayLabel: p.displayName,
    role: toLegacyParticipantRole(p.role),
    declined: p.responseStatus === 'declined',
    freeWindows: p.freeWindows ?? null,
    dietaryPrefs: p.dietaryPrefs ?? null,
    approxArea: p.approxArea ?? null,
  }));
}

function sortParticipants(
  items: Array<{ ref: ObjectRef; revision: number; properties: Record<string, unknown> }>,
): Array<{ ref: ObjectRef; revision: number; properties: CoordinationParticipantObject }> {
  return items
    .map((item) => ({
      ref: item.ref,
      revision: item.revision,
      properties: item.properties as CoordinationParticipantObject,
    }))
    .sort(
      (a, b) =>
        a.properties.createdAt.localeCompare(b.properties.createdAt) ||
        a.properties.id.localeCompare(b.properties.id),
    );
}

/**
 * Governed server-side solver read of all `CoordinationParticipant` records (with revisions) in `org:coord_<sessionId>`.
 * Runs strictly as `PEER_SOLVER_ACTOR` (member of `peer-coordination-solver`, zero grants on any
 * private user `owner` tables) so native Foundry PSP exposes `freeWindows`, `dietaryPrefs`, and
 * `approxArea` exclusively to the deterministic dinner solver.
 */
export async function readParticipantRecordsAsSolver(
  db: Database,
  model: PublishedOntology,
  sessionId: string,
  organizationId: string,
): Promise<Array<{ ref: ObjectRef; revision: number; properties: CoordinationParticipantObject }>> {
  return db.withOwner(PEER_SOLVER_ACTOR, async () => {
    const base = await Access.load(db, {
      owner: PEER_SOLVER_ACTOR,
      scopes: ['ontology:read'],
    });
    const scoped = base.forOrganization(organizationId);
    const graph = new Objects(db, model, scoped);
    const linked = await graph.follow(
      { type: coordinationSessionType, id: sessionId },
      'participants',
      coordinationSessionType,
      100,
    );
    return sortParticipants(linked);
  });
}

/** Convenience wrapper returning participant property payloads via the governed solver principal. */
export async function readParticipantsAsSolver(
  db: Database,
  model: PublishedOntology,
  sessionId: string,
  organizationId: string,
): Promise<CoordinationParticipantObject[]> {
  const records = await readParticipantRecordsAsSolver(db, model, sessionId, organizationId);
  return records.map((item) => item.properties);
}

interface VerifiedPeerDinnerInvocation {
  id: string;
  modelArtifactDigest: string | null;
  modelName: string | null;
  modelVersion: string | null;
  modelBindingId: string | null;
  scoreResult: PeerDinnerScoreResponse;
}

const PEER_DINNER_ML_SCOPE_OWNER = orgScopeOwner(PEER_DINNER_ML_ORG_ID);

/**
 * Checks whether the shared cross-user Peer A2A dinner ML endpoint is registered, active,
 * and bound to an immutable ModelArtifact inside `org:peer_dinner_ml`.
 * Safely returns `false` when ML has not been bootstrapped (preserving offline deterministic fallback).
 */
async function hasActivePeerDinnerMlEndpoint(
  db: Database,
  model: PublishedOntology,
  endpointName: string,
  endpointVersion?: string,
): Promise<boolean> {
  try {
    return await db.withOwner(PEER_SOLVER_ACTOR, async () => {
      const solverAccess = await Access.load(db, {
        owner: PEER_SOLVER_ACTOR,
        scopes: ['ontology:read', 'ontology:write'],
      });
      if (!solverAccess.canReadScope(PEER_DINNER_ML_SCOPE_OWNER)) {
        return false;
      }
      const params: unknown[] = [PEER_DINNER_ML_SCOPE_OWNER, model.document.id, endpointName];
      let sql = `
        SELECT 1
          FROM ${db.schema}.compute_endpoints ce
          JOIN ${db.schema}.ml_endpoint_model_bindings b
            ON b.endpoint_id = ce.id
           AND b.owner = ce.owner
           AND b.ontology = ce.ontology
           AND b.binding_status = 'active'
         WHERE ce.owner = $1
           AND ce.ontology = $2
           AND ce.name = $3
           AND ce.status = 'active'
      `;
      if (endpointVersion) {
        params.push(endpointVersion);
        sql += ` AND ce.version = $${params.length}`;
      }
      sql += ' LIMIT 1';
      const { rows } = await db.query(sql, params);
      return rows.length > 0;
    });
  } catch {
    return false;
  }
}

/**
 * Authoritatively verifies inside the active transaction that `invocationId` in
 * `org:peer_dinner_ml` succeeded for `rankCoordinationDinnerProposals` AND was generated
 * for `expectedSessionId`. Fails closed with `Conflict` on cross-session / cross-function spoofing.
 */
async function verifyPeerDinnerComputeInvocationInTx(
  db: Database,
  model: PublishedOntology,
  client: Sql,
  invocationId: string,
  expectedSessionId: string,
): Promise<{ verified: VerifiedPeerDinnerInvocation; solverMlAccess: Access }> {
  return db.withTransactionOwner(client, PEER_SOLVER_ACTOR, async () => {
    const solverBase = await Access.load(
      db,
      {
        owner: PEER_SOLVER_ACTOR,
        scopes: ['ontology:read', 'ontology:write'],
      },
      client,
    );
    let solverMlAccess: Access;
    try {
      solverMlAccess = solverBase.forOrganization(PEER_DINNER_ML_ORG_ID);
    } catch {
      throw new Conflict(`Compute invocation '${invocationId}' is unavailable in '${PEER_DINNER_ML_ORG_ID}'`);
    }

    const { rows } = await db.query<{
      id: string;
      status: string;
      function_name: string | null;
      classification: unknown;
      model_artifact_digest: string | null;
      model_name: string | null;
      model_version: string | null;
      model_binding_id: string | null;
      request_payload: unknown;
      result: unknown;
    }>(
      `SELECT id, status, function_name, classification,
              model_artifact_digest, model_name, model_version, model_binding_id,
              request_payload, result
         FROM ${db.schema}.compute_invocations
        WHERE id = $1 AND owner = $2 AND ontology = $3`,
      [invocationId, PEER_DINNER_ML_SCOPE_OWNER, model.document.id],
      client,
    );
    const row = rows[0];
    if (!row) {
      throw new Conflict(`Compute invocation '${invocationId}' was not found in the active ML scope`);
    }
    if (row.classification && typeof row.classification === 'object') {
      solverMlAccess.requireDataClassification(
        row.classification as Parameters<typeof solverMlAccess.requireDataClassification>[0],
      );
    }
    if (row.status !== 'succeeded') {
      throw new Conflict(
        `Compute invocation '${invocationId}' has status '${row.status}' (requires 'succeeded')`,
      );
    }
    if (row.function_name !== peerCoordinationFunctionNames.rankDinnerProposals) {
      throw new Conflict(
        `Compute invocation '${invocationId}' belongs to function '${row.function_name ?? '(none)'}', expected '${peerCoordinationFunctionNames.rankDinnerProposals}'`,
      );
    }

    const reqPayload =
      row.request_payload && typeof row.request_payload === 'object' && !Array.isArray(row.request_payload)
        ? (row.request_payload as Record<string, unknown>)
        : null;
    const reqInput =
      reqPayload?.input && typeof reqPayload.input === 'object' && !Array.isArray(reqPayload.input)
        ? (reqPayload.input as Record<string, unknown>)
        : reqPayload;
    const sessionSummary =
      reqInput?.sessionSummary && typeof reqInput.sessionSummary === 'object' && !Array.isArray(reqInput.sessionSummary)
        ? (reqInput.sessionSummary as Record<string, unknown>)
        : null;
    const recordedSessionId = typeof sessionSummary?.sessionId === 'string' ? sessionSummary.sessionId : null;
    if (recordedSessionId !== expectedSessionId) {
      throw new Conflict(
        `Compute invocation '${invocationId}' is bound to CoordinationSession '${recordedSessionId ?? '(unknown)'}', not '${expectedSessionId}'`,
      );
    }

    const parsedScore = peerDinnerScoreResponseSchema.safeParse(row.result);
    if (!parsedScore.success) {
      throw new Conflict(
        `Compute invocation '${invocationId}' does not contain a valid peer dinner ranker score result`,
      );
    }

    return {
      verified: {
        id: String(row.id),
        modelArtifactDigest: row.model_artifact_digest ? String(row.model_artifact_digest).toLowerCase() : null,
        modelName: row.model_name ? String(row.model_name) : null,
        modelVersion: row.model_version ? String(row.model_version) : null,
        modelBindingId: row.model_binding_id ? String(row.model_binding_id) : null,
        scoreResult: parsedScore.data,
      },
      solverMlAccess,
    };
  });
}

async function recordPeerDinnerOutcomeInTx(
  db: Database,
  model: PublishedOntology,
  client: Sql,
  solverMlAccess: Access,
  payload: Parameters<ComputeRegistry['recordComputeOutcome']>[2],
): Promise<PredictionOutcomeRecord & { duplicate?: boolean }> {
  return db.withTransactionOwner(client, PEER_SOLVER_ACTOR, async () => {
    const computeRegistry = new ComputeRegistry(db);
    return computeRegistry.recordComputeOutcome(solverMlAccess, model, payload, client);
  });
}

async function resolveVenueCandidatesForSession(
  session: CoordinationSessionObject,
  solverParticipants: readonly SolverParticipantInput[],
  venueDiscovery: VenueDiscoveryProvider | undefined,
  explicitCandidates?: VenueCandidate[],
): Promise<VenueCandidate[]> {
  if (explicitCandidates && explicitCandidates.length > 0) return explicitCandidates;
  if (Array.isArray(session.venueCandidates) && session.venueCandidates.length > 0) {
    return session.venueCandidates;
  }
  if (!venueDiscovery) return [];

  const merged = mergeDietaryAndBudget(session.budgetMax, solverParticipants);
  const midpoint = computeCoarseMidpoint(solverParticipants);
  // Only forward a district hint when at least 2 active participants share that district (never expose a single participant's PSP district).
  const districtCounts = new Map<string, { label: string; count: number }>();
  for (const p of solverParticipants) {
    if (p.declined || !p.approxArea?.district) continue;
    const key = p.approxArea.district.trim().toLowerCase();
    const prev = districtCounts.get(key);
    if (prev) prev.count += 1;
    else districtCounts.set(key, { label: p.approxArea.district, count: 1 });
  }
  const sharedDistrict = [...districtCounts.values()]
    .filter((entry) => entry.count >= 2)
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))[0]?.label;

  try {
    const provided = await venueDiscovery.discoverVenues({
      city: session.city,
      ...(sharedDistrict ? { district: sharedDistrict } : {}),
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

async function recordPeerActionTrace(
  db: Database,
  txObjects: Objects,
  context: FunctionContext,
  functionName: string,
  approval?: { revision: number; snapshot: string; reviewer: string },
): Promise<void> {
  if (!context.operationId && !context.taskId) return;
  const anchor = {
    owner: txObjects.owner,
    release: txObjects.model.release,
    projection: txObjects.model.projection,
    ...(context.operationId ? { requestId: context.operationId } : {}),
    ...(context.taskId ? { taskId: context.taskId } : {}),
  };
  await appendTrace(db, anchor, { kind: 'action-read', function: functionName }, txObjects.client);
  if (approval) {
    await appendTrace(
      db,
      anchor,
      {
        kind: 'approval',
        revision: approval.revision,
        snapshot: approval.snapshot,
        reviewer: approval.reviewer,
      },
      txObjects.client,
    );
  }
}

function locateActingParticipant(
  participants: ReadonlyArray<{ ref: ObjectRef; revision: number; properties: CoordinationParticipantObject }>,
  actorOwner: string,
  clientId: string | undefined,
  requestedParticipantId?: string,
) {
  if (actorOwner === PEER_GUEST_ACTOR) {
    if (!clientId || !clientId.startsWith('guest:')) {
      throw new PermissionDenied('Guest coordination mutations require a verified guest participant identity');
    }
    const guestId = clientId.slice('guest:'.length);
    if (requestedParticipantId && requestedParticipantId !== guestId) {
      throw new PermissionDenied('Guest token is not authorized for another participant');
    }
    const target = participants.find(
      (p) => p.properties.id === guestId && p.properties.role === 'guest' && p.properties.participantOwner === clientId,
    );
    if (!target) {
      throw new PermissionDenied('Guest participant is not a member of this coordination session');
    }
    return target;
  }

  const target = participants.find(
    (p) =>
      p.properties.participantOwner === actorOwner &&
      (!requestedParticipantId || p.properties.id === requestedParticipantId),
  );
  if (!target) {
    throw new PermissionDenied('You are not a participant in this coordination session');
  }
  return target;
}

/**
 * Governed EIGOS Ontology edit Functions backing all 9 Peer A2A Actions.
 * Every state write flows through `context.edit` (`Actions.apply`), preserving
 * full `edit_history`, `execution_trace`, `CoordinationSessionStateLog` Machinery
 * provenance, and native Foundry PSP enforcement.
 */
export function peerA2AFunctions(
  db: Database,
  options: PeerA2AFunctionOptions = {},
): Map<string, FunctionHandler> {
  const allowLoopbackHttp = options.allowLoopbackHttp ?? db.sandboxEnabled;
  const nowFn = options.now ?? (() => new Date());

  const handlers = new Map<string, FunctionHandler>();

  // 1. UpsertPeerProfile
  handlers.set(peerCoordinationFunctionNames.upsertProfile, async (rawInput, context) => {
    const input = upsertPeerProfileActionInputSchema.parse(rawInput);
    const actorOwner = context.objects.access.actorOwner;
    const normalizedHandle = normalizePeerHandle(input.handle);
    const a2aEndpointUrl = input.a2aEndpointUrl ?? null;
    const a2aJwksUri = input.a2aJwksUri ?? null;
    validatePeerEndpoints(a2aEndpointUrl, a2aJwksUri, allowLoopbackHttp);

    const discoverability = input.discoverability ?? 'contacts_only';
    const sharedCapabilities = [
      ...new Set(input.sharedCapabilities ?? ([...DEFAULT_PEER_CAPABILITIES] as PeerCapability[])),
    ];
    const defaultDietaryPrefs = input.defaultDietaryPrefs ?? {};
    const defaultArea = quantizeApproxArea(input.defaultArea);
    const profileId = peerProfileObjectId(actorOwner);
    const ref: ObjectRef = { type: peerProfileType, id: profileId };

    if (!context.edit) {
      throw new Conflict('UpsertPeerProfile requires an Action execution context');
    }

    return context.edit(ref, async (txObjects) => {
      await setLocalOwnerIfNeeded(db, txObjects.client, actorOwner);
      await db.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [db.lockKey('peer-handle', normalizedHandle)],
        txObjects.client,
      );
      const takenRes = await db.query<{ taken: boolean }>(
        `SELECT ${db.schema}.peer_handle_taken_by_other($1) AS taken`,
        [normalizedHandle],
        txObjects.client,
      );
      if (takenRes.rows[0]?.taken) {
        throw new Conflict(`Handle @${normalizedHandle} is already taken`);
      }

      const nowIso = nowFn().toISOString();
      const existing = await txObjects.read(ref).catch((error) => {
        if (error instanceof NotFound) return undefined;
        throw error;
      });
      const existingProps = existing?.properties as PeerProfileObject | undefined;
      const nextProps: PeerProfileObject = {
        id: profileId,
        ownerAccountId: actorOwner,
        handle: normalizedHandle,
        displayName: input.displayName,
        discoverability,
        deliveryMode: a2aEndpointUrl ? 'a2a_push' : 'inbox',
        federatedEndpointUrl: a2aEndpointUrl,
        federatedJwksUri: a2aJwksUri,
        sharedCapabilities,
        defaultDietaryPrefs,
        defaultArea,
        createdAt: existingProps?.createdAt ?? nowIso,
        updatedAt: nowIso,
      };

      if (existing) {
        await txObjects.edit(ref, existing.revision, {
          handle: nextProps.handle,
          displayName: nextProps.displayName,
          discoverability: nextProps.discoverability,
          deliveryMode: nextProps.deliveryMode,
          federatedEndpointUrl: nextProps.federatedEndpointUrl,
          federatedJwksUri: nextProps.federatedJwksUri,
          sharedCapabilities: nextProps.sharedCapabilities,
          defaultDietaryPrefs: nextProps.defaultDietaryPrefs,
          defaultArea: nextProps.defaultArea,
          updatedAt: nextProps.updatedAt,
        });
      } else {
        await txObjects.create(ref, nextProps);
      }

      await recordPeerActionTrace(db, txObjects, context, peerCoordinationFunctionNames.upsertProfile);
      return ref;
    });
  });

  // 2. RequestPeerConnection (contacts_only handle request OR one-time invite redemption)
  handlers.set(peerCoordinationFunctionNames.requestConnection, async (rawInput, context) => {
    const input = requestPeerConnectionActionInputSchema.parse(rawInput);
    const actorOwner = context.objects.access.actorOwner;
    const orgId = parseOrgScopeOwner(context.objects.access.principal.owner);
    if (!orgId || !orgId.startsWith('pair_')) {
      throw new PermissionDenied('RequestPeerConnection requires a pair_<hash> organization scope');
    }
    if (!context.edit) {
      throw new Conflict('RequestPeerConnection requires an Action execution context');
    }

    const placeholderRef: ObjectRef = { type: peerConnectionType, id: randomUUID() };
    return context.edit(placeholderRef, async (txObjects) => {
      await setLocalOwnerIfNeeded(db, txObjects.client, actorOwner);
      const now = nowFn();
      const nowIso = now.toISOString();

      let targetOwner: string;
      let isInviteRedemption = false;
      let targetDiscoverability: 'contacts_only' | 'invite_link' | undefined;
      let effectiveScopes: PeerCapability[] = [
        ...new Set(input.scopes ?? ([...DEFAULT_PEER_CAPABILITIES] as PeerCapability[])),
      ];

      if (input.inviteCode) {
        const codeHash = hashPeerSecretToken(input.inviteCode);
        await db.query(
          `SELECT pg_catalog.set_config('eigos.peer_invite_hash', $1, true)`,
          [codeHash],
          txObjects.client,
        );
        const tokenRes = await db.query<{
          id: string;
          owner_account_id: string;
          scopes: PeerCapability[];
          expires_at: Date;
          revoked_at: Date | null;
          used_at: Date | null;
        }>(
          `
          SELECT id, owner_account_id, scopes, expires_at, revoked_at, used_at
          FROM ${db.schema}.peer_auth_tokens
          WHERE token_type = 'invite' AND token_hash = $1
          FOR UPDATE
          `,
          [codeHash],
          txObjects.client,
        );
        const inviteRow = tokenRes.rows[0];
        if (!inviteRow || inviteRow.revoked_at || inviteRow.used_at) {
          await db.query(`SELECT pg_catalog.set_config('eigos.peer_invite_hash', '', true)`, [], txObjects.client);
          throw new NotFound('Peer invite link is invalid or has already been used');
        }
        if (inviteRow.expires_at.getTime() <= now.getTime()) {
          await db.query(`SELECT pg_catalog.set_config('eigos.peer_invite_hash', '', true)`, [], txObjects.client);
          throw new Conflict('Peer invite link has expired');
        }
        if (inviteRow.owner_account_id === actorOwner) {
          await db.query(`SELECT pg_catalog.set_config('eigos.peer_invite_hash', '', true)`, [], txObjects.client);
          throw new InvalidInput('You cannot accept your own peer invite link');
        }
        if (pairOrgId(inviteRow.owner_account_id, actorOwner) !== orgId) {
          await db.query(`SELECT pg_catalog.set_config('eigos.peer_invite_hash', '', true)`, [], txObjects.client);
          throw new PermissionDenied('Pair organization does not match invite peer pair');
        }
        await db.query(
          `UPDATE ${db.schema}.peer_auth_tokens SET used_at = $2 WHERE id = $1`,
          [inviteRow.id, now],
          txObjects.client,
        );
        await db.query(`SELECT pg_catalog.set_config('eigos.peer_invite_hash', '', true)`, [], txObjects.client);

        targetOwner = inviteRow.owner_account_id;
        isInviteRedemption = true;
        effectiveScopes = [
          ...new Set([
            ...(Array.isArray(inviteRow.scopes) ? inviteRow.scopes : [...DEFAULT_PEER_CAPABILITIES]),
            ...(input.scopes ?? []),
          ]),
        ];
      } else if (input.handle) {
        const normalizedHandle = normalizePeerHandle(input.handle);
        const resolvedRes = await db.query<{
          owner: string;
          handle: string;
          display_name: string;
          discoverability: 'contacts_only' | 'invite_link';
        }>(
          `SELECT owner, handle, display_name, discoverability FROM ${db.schema}.peer_resolve_handle($1)`,
          [normalizedHandle],
          txObjects.client,
        );
        const resolved = resolvedRes.rows[0];
        if (!resolved) {
          throw new NotFound('Peer handle is unavailable for direct connection requests');
        }
        if (resolved.owner === actorOwner) {
          throw new InvalidInput('You cannot send a peer connection request to yourself');
        }
        if (pairOrgId(actorOwner, resolved.owner) !== orgId) {
          throw new PermissionDenied('Pair organization does not match resolved peer pair');
        }
        targetOwner = resolved.owner;
        targetDiscoverability = resolved.discoverability;
      } else {
        targetOwner = input.targetOwner!;
        if (targetOwner === actorOwner) {
          throw new InvalidInput('You cannot send a peer connection request to yourself');
        }
        if (pairOrgId(actorOwner, targetOwner) !== orgId) {
          throw new PermissionDenied('Pair organization does not match target peer pair');
        }
        const allowsRes = await db.query<{ allowed: boolean }>(
          `SELECT ${db.schema}.peer_target_allows_direct_request($1) AS allowed`,
          [targetOwner],
          txObjects.client,
        );
        targetDiscoverability = allowsRes.rows[0]?.allowed ? 'contacts_only' : 'invite_link';
      }

      const [ownerA, ownerB] = canonicalPair(actorOwner, targetOwner);
      const existingPage = await txObjects.query({
        type: peerConnectionType,
        where: { organizationId: orgId },
        limit: 1,
      });
      const existing = existingPage.items[0];
      let resultRef: ObjectRef;

      if (existing) {
        const props = existing.properties as PeerConnectionObject;
        resultRef = existing.ref;
        if (props.status === 'blocked') {
          throw new PermissionDenied('Connection with this peer is blocked');
        }
        if (isInviteRedemption) {
          const mergedScopes = [...new Set([...props.scopes, ...effectiveScopes])];
          await txObjects.edit(existing.ref, existing.revision, {
            status: 'accepted',
            scopes: mergedScopes,
            respondedAt: nowIso,
            updatedAt: nowIso,
          });
        } else if (props.status === 'accepted') {
          // Idempotent no-op
        } else if (props.status === 'pending' && props.requesterAccountId !== actorOwner) {
          const mergedScopes = [...new Set([...props.scopes, ...effectiveScopes])];
          await txObjects.edit(existing.ref, existing.revision, {
            status: 'accepted',
            scopes: mergedScopes,
            respondedAt: nowIso,
            updatedAt: nowIso,
          });
        } else if (props.status === 'pending') {
          // Idempotent pending request
        } else {
          if (targetDiscoverability !== 'contacts_only') {
            throw new NotFound('Peer handle is unavailable for direct connection requests');
          }
          await txObjects.edit(existing.ref, existing.revision, {
            status: 'pending',
            requesterAccountId: actorOwner,
            targetAccountId: targetOwner,
            scopes: effectiveScopes,
            respondedAt: null,
            updatedAt: nowIso,
          });
        }
      } else {
        if (!isInviteRedemption && targetDiscoverability !== 'contacts_only') {
          throw new NotFound('Peer handle is unavailable for direct connection requests');
        }
        const connectionId = randomUUID();
        resultRef = { type: peerConnectionType, id: connectionId };
        const initialStatus: OntologyPeerConnectionStatus = isInviteRedemption ? 'accepted' : 'pending';
        const props: PeerConnectionObject = {
          id: connectionId,
          title: `Peer pair ${orgId.slice(0, 17)}`,
          organizationId: orgId,
          ownerA,
          ownerB,
          requesterAccountId: isInviteRedemption ? targetOwner : actorOwner,
          targetAccountId: isInviteRedemption ? actorOwner : targetOwner,
          status: initialStatus,
          scopes: effectiveScopes,
          createdAt: nowIso,
          updatedAt: nowIso,
          respondedAt: isInviteRedemption ? nowIso : null,
        };
        await txObjects.create(resultRef, props);
      }

      await recordPeerActionTrace(db, txObjects, context, peerCoordinationFunctionNames.requestConnection);
      return resultRef;
    });
  });

  // 3. RespondPeerConnection
  handlers.set(peerCoordinationFunctionNames.respondConnection, async (rawInput, context) => {
    const input = respondPeerConnectionActionInputSchema.parse(rawInput);
    const actorOwner = context.objects.access.actorOwner;
    if (!context.edit) {
      throw new Conflict('RespondPeerConnection requires an Action execution context');
    }

    return context.edit(input.connection, async (txObjects) => {
      const existing = await txObjects.read(input.connection);
      const props = existing.properties as PeerConnectionObject;
      if (props.ownerA !== actorOwner && props.ownerB !== actorOwner) {
        throw new NotFound('Peer connection not found');
      }

      if (input.action === 'accept' || input.action === 'decline') {
        if (props.status !== 'pending') {
          throw new Conflict(`Cannot ${input.action} a connection in status ${props.status}`);
        }
        if (props.requesterAccountId === actorOwner) {
          throw new PermissionDenied(`Only the recipient can ${input.action} a pending connection request`);
        }
      } else if (input.action === 'revoke') {
        if (props.status !== 'accepted' && props.status !== 'pending') {
          throw new Conflict(`Cannot revoke a connection in status ${props.status}`);
        }
      } else if (input.action === 'block') {
        if (props.status === 'blocked') {
          if (props.requesterAccountId === actorOwner) {
            await recordPeerActionTrace(db, txObjects, context, peerCoordinationFunctionNames.respondConnection);
            return existing.ref;
          }
          throw new PermissionDenied('Connection with this peer is already blocked');
        }
      }

      const nextStatus: OntologyPeerConnectionStatus =
        input.action === 'accept'
          ? 'accepted'
          : input.action === 'decline'
            ? 'declined'
            : input.action === 'block'
              ? 'blocked'
              : 'revoked';

      const nowIso = nowFn().toISOString();
      await txObjects.edit(existing.ref, existing.revision, {
        status: nextStatus,
        ...(nextStatus === 'blocked' ? { requesterAccountId: actorOwner } : {}),
        respondedAt: nowIso,
        updatedAt: nowIso,
      });

      await recordPeerActionTrace(db, txObjects, context, peerCoordinationFunctionNames.respondConnection);
      return existing.ref;
    });
  });

  // 4. ProposeDinnerCoordination
  handlers.set(peerCoordinationFunctionNames.proposeDinner, async (rawInput, context) => {
    const input = proposeDinnerCoordinationActionInputSchema.parse(rawInput);
    const actorOwner = context.objects.access.actorOwner;
    const orgId = parseOrgScopeOwner(context.objects.access.principal.owner);
    if (!orgId || !orgId.startsWith('coord_')) {
      throw new PermissionDenied('ProposeDinnerCoordination requires a coord_<sessionId> organization scope');
    }
    const sessionId = input.sessionId ?? orgId.slice('coord_'.length);
    if (coordOrgId(sessionId) !== orgId) {
      throw new PermissionDenied('Coordination session ID does not match organization scope');
    }
    if (!context.edit) {
      throw new Conflict('ProposeDinnerCoordination requires an Action execution context');
    }

    if (input.guestParticipantIds !== undefined) {
      if (input.guestParticipantIds.length !== input.guestLabels.length) {
        throw new InvalidInput('guestParticipantIds length must match guestLabels length');
      }
      const normalizedGuestIds = input.guestParticipantIds.map((id) => id.toLowerCase());
      if (new Set(normalizedGuestIds).size !== normalizedGuestIds.length) {
        throw new InvalidInput('guestParticipantIds must not contain duplicates');
      }
    }
    if (input.expiresAt !== undefined) {
      const preNowMs = nowFn().getTime();
      const expMs = Date.parse(input.expiresAt);
      if (!Number.isFinite(expMs) || expMs <= preNowMs || expMs > preNowMs + 336 * 3600_000) {
        throw new InvalidInput('expiresAt must be strictly after now and within 336 hours');
      }
    }

    const uniqueHandles = [...new Set(input.peerHandles.map(normalizePeerHandle))];
    const resolvedPeers: Array<{
      owner: string;
      handle: string;
      displayName: string;
      federatedEndpointUrl: string | null;
    }> = [];
    let hostHandle: string | null = null;
    let hostDisplayName = 'Host';

    // Pre-commit: resolve peer handles, verify accepted bilateral PeerConnection in pair_<hash>,
    // and check organization membership under RLS.
    await db.transaction(async (client) => {
      await setLocalOwnerIfNeeded(db, client, actorOwner);

      const hostCardRes = await db.query<{ handle: string; display_name: string }>(
        `SELECT handle, display_name FROM ${db.schema}.peer_read_connected_profiles($1::text[])`,
        [[actorOwner]],
        client,
      );
      if (hostCardRes.rows[0]) {
        hostHandle = hostCardRes.rows[0].handle;
        hostDisplayName = hostCardRes.rows[0].display_name;
      }

      const resolvedOwners: Array<{ owner: string; handle: string; displayName: string }> = [];
      for (const handle of uniqueHandles) {
        const res = await db.query<{ owner: string; handle: string; display_name: string }>(
          `SELECT owner, handle, display_name FROM ${db.schema}.peer_resolve_handle($1)`,
          [handle],
          client,
        );
        const found = res.rows[0];
        if (!found || found.owner === actorOwner) {
          throw new PermissionDenied(`Cannot invite @${handle}: an accepted peer connection is required`);
        }
        resolvedOwners.push({ owner: found.owner, handle: found.handle, displayName: found.display_name });
      }

      if (resolvedOwners.length > 0) {
        const cardsRes = await db.query<{
          owner: string;
          handle: string;
          display_name: string;
          federated_endpoint_url: string | null;
        }>(
          `SELECT owner, handle, display_name, federated_endpoint_url
           FROM ${db.schema}.peer_read_connected_profiles($1::text[])`,
          [resolvedOwners.map((p) => p.owner)],
          client,
        );
        const cardByOwner = new Map(cardsRes.rows.map((r) => [r.owner, r]));

        for (const peer of resolvedOwners) {
          const pOrg = pairOrgId(actorOwner, peer.owner);
          let pairAccess: Access;
          try {
            pairAccess = context.objects.access.forOrganization(pOrg);
          } catch {
            throw new PermissionDenied(`Cannot invite @${peer.handle}: an accepted peer connection is required`);
          }
          const pairGraph = new Objects(db, context.objects.model, pairAccess, client);
          const accepted = await pairGraph.query({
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
      }
    });

    const sessionRef: ObjectRef = { type: coordinationSessionType, id: sessionId };
    return context.edit(sessionRef, async (txObjects) => {
      const now = nowFn();
      const nowIso = now.toISOString();

      // Verify invited peers are active members of org:coord_<sessionId>.
      if (resolvedPeers.length > 0) {
        const memRes = await db.query<{ member_owner: string }>(
          `SELECT member_owner FROM ${db.schema}.organization_members WHERE organization_id = $1`,
          [orgId],
          txObjects.client,
        );
        const members = new Set(memRes.rows.map((r) => r.member_owner));
        for (const peer of resolvedPeers) {
          if (!members.has(peer.owner)) {
            throw new PermissionDenied(`Invited peer @${peer.handle} is not a member of organization ${orgId}`);
          }
        }
      }

      const starts = input.candidateWindows.map((w) => Date.parse(w.start));
      const ends = input.candidateWindows.map((w) => Date.parse(w.end));
      const windowStart = new Date(Math.min(...starts)).toISOString();
      const windowEnd = new Date(Math.max(...ends)).toISOString();
      if (input.expiresAt !== undefined) {
        const expMs = Date.parse(input.expiresAt);
        if (!Number.isFinite(expMs) || expMs <= now.getTime() || expMs > now.getTime() + 336 * 3600_000) {
          throw new InvalidInput('expiresAt must be strictly after now and within 336 hours');
        }
      }
      const expiresAt = input.expiresAt ?? new Date(now.getTime() + input.expiresInHours * 3600_000).toISOString();
      const initialDigest = digest({
        kind: 'coordination_session_init',
        sessionId,
        title: input.title,
        city: input.city,
        candidateWindows: input.candidateWindows,
      });

      const sessionProps: CoordinationSessionObject = {
        id: sessionId,
        title: input.title,
        organizationId: orgId,
        kind: 'dinner',
        organizerAccountId: actorOwner,
        status: 'collecting',
        state: 'collecting',
        commitmentState: coordinationStatusToCommitmentState('collecting'),
        city: input.city,
        durationMinutes: input.durationMinutes,
        budgetMin: input.budgetMinorMin ?? null,
        budgetMax: input.budgetMinorMax ?? null,
        currency: input.currency,
        windowStart,
        windowEnd,
        candidateWindows: input.candidateWindows,
        venueCandidates: input.venueCandidates ?? [],
        expiresAt,
        proposalsJson: '[]',
        selectedProposalId: null,
        confirmedProposalIndex: null,
        confirmedTermsDigest: null,
        termsDigest: initialDigest,
        icsPayload: null,
        handoffsJson: null,
        receipts: [],
        lastComputeInvocationId: null,
        lastModelArtifactDigest: null,
        lastModelName: null,
        lastModelVersion: null,
        lastModelBindingId: null,
        lastRankedCandidatesJson: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      const participantObjects: Array<{ ref: ObjectRef; properties: CoordinationParticipantObject }> = [];
      let seqMs = now.getTime();
      const nextCreatedIso = () => new Date(seqMs++).toISOString();

      // 1. Host participant (auto-responded)
      const hostParticipantId = randomUUID();
      const hostWindows = input.hostFreeWindows ?? input.candidateWindows;
      const hostDietary = input.hostDietaryPrefs ?? {};
      const hostArea = quantizeApproxArea(input.hostApproxArea);
      participantObjects.push({
        ref: { type: coordinationParticipantType, id: hostParticipantId },
        properties: {
          id: hostParticipantId,
          sessionId,
          organizationId: orgId,
          participantOwner: actorOwner,
          displayName: hostHandle ? `@${hostHandle}` : hostDisplayName,
          handle: hostHandle,
          role: 'organizer',
          deliveryMode: 'inbox',
          pushStatus: 'not_applicable',
          responseStatus: 'responded',
          freeWindows: hostWindows,
          dietaryPrefs: hostDietary,
          approxArea: hostArea,
          selectedProposalId: null,
          approvedTermsDigest: null,
          solverReadGroup: PEER_SOLVER_GROUP,
          guestWriteGroup: null,
          respondedAt: nowIso,
          confirmedAt: null,
          createdAt: nextCreatedIso(),
          updatedAt: nowIso,
        },
      });

      // 2. Consented peer participants
      for (const peer of resolvedPeers) {
        const participantId = randomUUID();
        const hasEndpoint = Boolean(peer.federatedEndpointUrl);
        participantObjects.push({
          ref: { type: coordinationParticipantType, id: participantId },
          properties: {
            id: participantId,
            sessionId,
            organizationId: orgId,
            participantOwner: peer.owner,
            displayName: `@${peer.handle}`,
            handle: peer.handle,
            role: 'member',
            deliveryMode: hasEndpoint ? 'a2a_push' : 'inbox',
            pushStatus: hasEndpoint ? null : 'not_applicable',
            responseStatus: 'invited',
            freeWindows: null,
            dietaryPrefs: null,
            approxArea: null,
            selectedProposalId: null,
            approvedTermsDigest: null,
            solverReadGroup: PEER_SOLVER_GROUP,
            guestWriteGroup: null,
            respondedAt: null,
            confirmedAt: null,
            createdAt: nextCreatedIso(),
            updatedAt: nowIso,
          },
        });
      }

      // 3. External guest participants (only guest rows carry guestWriteGroup!)
      for (let i = 0; i < input.guestLabels.length; i++) {
        const label = input.guestLabels[i]!;
        const participantId = input.guestParticipantIds?.[i] ?? randomUUID();
        participantObjects.push({
          ref: { type: coordinationParticipantType, id: participantId },
          properties: {
            id: participantId,
            sessionId,
            organizationId: orgId,
            participantOwner: `guest:${participantId}`,
            displayName: label,
            handle: null,
            role: 'guest',
            deliveryMode: 'guest_link',
            pushStatus: 'not_applicable',
            responseStatus: 'invited',
            freeWindows: null,
            dietaryPrefs: null,
            approxArea: null,
            selectedProposalId: null,
            approvedTermsDigest: null,
            solverReadGroup: PEER_SOLVER_GROUP,
            guestWriteGroup: PEER_GUEST_GROUP,
            respondedAt: null,
            confirmedAt: null,
            createdAt: nextCreatedIso(),
            updatedAt: nowIso,
          },
        });
      }

      await txObjects.createBatch([
        { ref: sessionRef, properties: sessionProps },
        ...participantObjects,
      ]);
      await txObjects.linkBatch(
        participantObjects.map((p) => ({
          type: coordinationSessionParticipantsLink,
          from: sessionRef,
          to: p.ref,
        })),
      );

      await recordPeerActionTrace(db, txObjects, context, peerCoordinationFunctionNames.proposeDinner);
      return sessionRef;
    });
  });

  // 5. RespondCoordination
  handlers.set(peerCoordinationFunctionNames.respondCoordination, async (rawInput, context) => {
    const input = respondCoordinationActionInputSchema.parse(rawInput);
    const actorOwner = context.objects.access.actorOwner;
    const clientId = context.principal.clientId;
    const area = quantizeApproxArea(input.approxArea);
    if (!context.edit) {
      throw new Conflict('RespondCoordination requires an Action execution context');
    }

    // Pre-commit: if responding while session is `proposed` (which will transition `proposed -> collecting`),
    // re-anchor the `collecting` Automate expiry rule to remaining time before `session.expiresAt` so expiry never drifts.
    const preNow = nowFn();
    const preSessionObj = await context.objects.read(input.session);
    const preSession = preSessionObj.properties as CoordinationSessionObject;
    assertSessionMutable(preSession, preNow);
    const preLinked = await context.objects.follow(preSessionObj.ref, 'participants', coordinationSessionType, 100);
    locateActingParticipant(sortParticipants(preLinked), actorOwner, clientId, input.participantId);
    if (preSession.status === 'proposed') {
      await syncCoordinationSessionExpiryRuleForTransition(
        db,
        preSession.organizationId,
        'collecting',
        preSession.expiresAt,
        {
          now: preNow,
          sessionId: preSession.id,
          expectedFromState: 'proposed',
          ...(actorOwner !== PEER_GUEST_ACTOR ? { fallbackAccess: context.objects.access } : {}),
        },
      );
    }

    return context.edit(input.session, async (txObjects) => {
      const now = nowFn();
      const nowIso = now.toISOString();
      const sessionObj = await txObjects.read(input.session);
      const session = sessionObj.properties as CoordinationSessionObject;
      assertSessionMutable(session, now);

      const linked = await txObjects.follow(sessionObj.ref, 'participants', coordinationSessionType, 100);
      const participants = sortParticipants(linked);
      const target = locateActingParticipant(participants, actorOwner, clientId, input.participantId);

      await txObjects.edit(target.ref, target.revision, {
        responseStatus: input.status,
        freeWindows: input.freeWindows ?? null,
        dietaryPrefs: input.dietaryPrefs ?? null,
        approxArea: area ?? null,
        selectedProposalId: null,
        approvedTermsDigest: null,
        confirmedAt: null,
        respondedAt: nowIso,
        updatedAt: nowIso,
      });

      // P1-6: Changing any participant response after proposals were generated invalidates stale proposals
      // and prior confirmations, transitioning the session cleanly back to `collecting`.
      if (session.status === 'proposed') {
        if (!txObjects.model.scenario && session.lastComputeInvocationId) {
          const { verified, solverMlAccess } = await verifyPeerDinnerComputeInvocationInTx(
            db,
            txObjects.model,
            txObjects.client,
            session.lastComputeInvocationId,
            session.id,
          );
          const top = verified.scoreResult.rankedCandidates[0]!;
          const brierError = Math.round((0 - top.predictedConsensusProbability) ** 2 * 1_000_000) / 1_000_000;
          await recordPeerDinnerOutcomeInTx(db, txObjects.model, txObjects.client, solverMlAccess, {
            invocationId: verified.id,
            outcomeLabel: 'proposal_invalidated_by_response',
            actualValue: {
              sessionId: session.id,
              previousStatus: 'proposed',
              responseStatus: input.status,
              invalidated: true,
            },
            errorMetrics: {
              top1Hit: 0,
              invalidated: 1,
              brierError,
            },
            linkedObjectType: coordinationSessionType,
            linkedObjectId: session.id,
            metadata: {
              action: peerCoordinationActions.respondCoordination,
              sessionRevision: sessionObj.revision,
            },
            idempotencyKey: `eigos:peer-invalidated:${session.id.slice(0, 16)}:r${sessionObj.revision}:${verified.id.slice(0, 24)}`,
          });
        }

        await txObjects.edit(sessionObj.ref, sessionObj.revision, {
          status: 'collecting',
          state: 'collecting',
          commitmentState: coordinationStatusToCommitmentState('collecting'),
          proposalsJson: '[]',
          selectedProposalId: null,
          confirmedProposalIndex: null,
          confirmedTermsDigest: null,
          lastComputeInvocationId: null,
          lastModelArtifactDigest: null,
          lastModelName: null,
          lastModelVersion: null,
          lastModelBindingId: null,
          lastRankedCandidatesJson: null,
          updatedAt: nowIso,
        });
        for (const item of participants) {
          if (item.properties.id === target.properties.id) continue;
          const p = item.properties;
          if (
            p.approvedTermsDigest ||
            p.selectedProposalId ||
            p.confirmedAt ||
            p.responseStatus === 'confirmed'
          ) {
            // Only edits non-PSP public fields so native Foundry PSP allows clearing stale confirmations.
            await txObjects.edit(item.ref, item.revision, {
              approvedTermsDigest: null,
              selectedProposalId: null,
              confirmedAt: null,
              responseStatus: p.responseStatus === 'confirmed' ? 'responded' : p.responseStatus,
              updatedAt: nowIso,
            });
          }
        }
      }

      await recordPeerActionTrace(db, txObjects, context, peerCoordinationFunctionNames.respondCoordination);
      return sessionObj.ref;
    });
  });

  // 6. ComputeCoordinationProposals
  handlers.set(peerCoordinationFunctionNames.computeProposals, async (rawInput, context) => {
    const input = computeCoordinationProposalsActionInputSchema.parse(rawInput);
    const actorOwner = context.objects.access.actorOwner;
    if (!context.edit) {
      throw new Conflict('ComputeCoordinationProposals requires an Action execution context');
    }

    // Pre-commit: verify caller read access, gather unmasked inputs + revisions via governed PSP solver,
    // optionally run live Amap venue discovery outside the commit transaction, and solve Top-3.
    const now = nowFn();
    const preSessionObj = await context.objects.read(input.session);
    const preSession = preSessionObj.properties as CoordinationSessionObject;
    assertSessionMutable(preSession, now);

    const solverParticipantRecords = await readParticipantRecordsAsSolver(
      db,
      context.objects.model,
      preSession.id,
      preSession.organizationId,
    );
    const preParticipantRevisions = new Map(
      solverParticipantRecords.map((item) => [item.properties.id, item.revision]),
    );
    const solverParticipants = toSolverInputs(solverParticipantRecords.map((item) => item.properties));
    const venueCandidates = await resolveVenueCandidatesForSession(
      preSession,
      solverParticipants,
      options.venueDiscovery,
      input.venueCandidates,
    );

    const endpointName = input.endpointName ?? DEFAULT_PEER_DINNER_ENDPOINT_NAME;
    const fns = options.getFunctions?.();
    const useMlRanker =
      Boolean(fns) &&
      (input.endpointName !== undefined ||
        (await hasActivePeerDinnerMlEndpoint(db, context.objects.model, endpointName, input.endpointVersion)));

    let proposals: DinnerProposal[];
    let mlResult: RankCoordinationDinnerProposalsResult | null = null;

    if (useMlRanker && fns) {
      mlResult = (await db.withOwner(PEER_SOLVER_ACTOR, async () => {
        const solverBase = await Access.load(db, {
          owner: PEER_SOLVER_ACTOR,
          scopes: ['ontology:read', 'ontology:write'],
        });
        const solverMlAccess = solverBase.forOrganization(PEER_DINNER_ML_ORG_ID);
        return fns.invoke(
          context.objects.model,
          peerCoordinationFunctionNames.rankDinnerProposals,
          {
            session: input.session,
            ...(venueCandidates.length > 0 ? { venueCandidates } : {}),
            ...(input.endpointName ? { endpointName: input.endpointName } : {}),
            ...(input.endpointVersion ? { endpointVersion: input.endpointVersion } : {}),
          },
          {
            principal: solverMlAccess.principal,
            objects: new Objects(db, context.objects.model, solverMlAccess),
            signal: context.signal,
            operationId: context.operationId,
            taskId: context.taskId,
          },
        );
      })) as RankCoordinationDinnerProposalsResult;
      proposals = mlResult.proposals;
    } else {
      proposals = solveDinnerProposals({
        sessionId: preSession.id,
        title: preSession.title,
        city: preSession.city,
        durationMinutes: preSession.durationMinutes,
        budgetMinorMin: preSession.budgetMin,
        budgetMinorMax: preSession.budgetMax,
        currency: preSession.currency,
        candidateWindows: preSession.candidateWindows,
        participants: solverParticipants,
        venueCandidates,
      });
    }

    // P1-7 & New P2-1: When transitioning `collecting -> proposed`, re-anchor ONLY the `proposed` Automate rule
    // to remaining time before `session.expiresAt` right BEFORE committing the transition, verifying live session
    // status + revision under Rule Lock -> Owner Edit Lock so concurrent transitions never disarm expiry.
    if (preSession.status === 'collecting') {
      await syncCoordinationSessionExpiryRuleForTransition(
        db,
        preSession.organizationId,
        'proposed',
        preSession.expiresAt,
        {
          now: nowFn(),
          sessionId: preSession.id,
          expectedFromState: 'collecting',
          expectedSessionRevision: preSessionObj.revision,
          ...(actorOwner !== PEER_GUEST_ACTOR ? { fallbackAccess: context.objects.access } : {}),
        },
      );
    }

    const saveVenueCandidates = Boolean(input.venueCandidates && input.venueCandidates.length > 0);

    return context.edit(input.session, async (txObjects) => {
      const commitNow = nowFn();
      const nowIso = commitNow.toISOString();
      const sessionObj = await txObjects.read(input.session);
      const session = sessionObj.properties as CoordinationSessionObject;
      assertSessionMutable(session, commitNow);

      // Nit-3: Verify session and all participant revisions inside the commit lock so a concurrent
      // RespondCoordination update (e.g. newly added allergy or decline) cannot be overwritten by a stale solve.
      const linked = await txObjects.follow(sessionObj.ref, 'participants', coordinationSessionType, 100);
      const currentParticipants = sortParticipants(linked);
      if (
        sessionObj.revision !== preSessionObj.revision ||
        currentParticipants.length !== preParticipantRevisions.size ||
        currentParticipants.some((item) => preParticipantRevisions.get(item.properties.id) !== item.revision)
      ) {
        throw new Conflict('Coordination session or participant responses changed while computing proposals; retry');
      }

      const oldProposals = parseSessionProposals(session.proposalsJson);
      const oldDigests = new Set(oldProposals.map((p) => p.termsDigest));
      const newDigests = new Set(proposals.map((p) => p.termsDigest));
      const proposalsChanged =
        oldDigests.size !== newDigests.size || [...newDigests].some((d) => !oldDigests.has(d));

      await txObjects.edit(sessionObj.ref, sessionObj.revision, {
        status: 'proposed',
        state: 'proposed',
        commitmentState: coordinationStatusToCommitmentState('proposed'),
        proposalsJson: JSON.stringify(proposals),
        termsDigest: proposals[0]?.termsDigest ?? session.termsDigest,
        ...(saveVenueCandidates ? { venueCandidates } : {}),
        lastComputeInvocationId: mlResult ? mlResult.computeProvenance.invocationId : null,
        lastModelArtifactDigest: mlResult ? mlResult.computeProvenance.modelArtifactDigest : null,
        lastModelName: mlResult ? mlResult.computeProvenance.modelName : null,
        lastModelVersion: mlResult ? mlResult.computeProvenance.modelVersion : null,
        lastModelBindingId: mlResult ? (mlResult.computeProvenance.modelBindingId ?? null) : null,
        lastRankedCandidatesJson: mlResult ? JSON.stringify(mlResult.rankedCandidates) : null,
        updatedAt: nowIso,
      });

      if (proposalsChanged) {
        for (const item of currentParticipants) {
          const p = item.properties;
          if (p.approvedTermsDigest && !newDigests.has(p.approvedTermsDigest)) {
            // Only touches public non-PSP fields so Foundry PSP allows clearing stale confirmations.
            await txObjects.edit(item.ref, item.revision, {
              approvedTermsDigest: null,
              selectedProposalId: null,
              confirmedAt: null,
              responseStatus: p.responseStatus === 'confirmed' ? 'responded' : p.responseStatus,
              updatedAt: nowIso,
            });
          }
        }
      }

      await recordPeerActionTrace(db, txObjects, context, peerCoordinationFunctionNames.computeProposals);
      return sessionObj.ref;
    });
  });

  // 7. ConfirmCoordinationProposal
  handlers.set(peerCoordinationFunctionNames.confirmProposal, async (rawInput, context) => {
    const input = confirmCoordinationProposalActionInputSchema.parse(rawInput);
    const targetDigest = input.termsDigest ?? input.approval?.termsDigest;
    if (!targetDigest) {
      throw new InvalidInput('termsDigest is required to confirm a coordination proposal');
    }
    const actorOwner = context.objects.access.actorOwner;
    const clientId = context.principal.clientId;
    if (!context.edit) {
      throw new Conflict('ConfirmCoordinationProposal requires an Action execution context');
    }

    return context.edit(input.session, async (txObjects) => {
      const now = nowFn();
      const nowIso = now.toISOString();
      const sessionObj = await txObjects.read(input.session);
      const session = sessionObj.properties as CoordinationSessionObject;

      if (session.status === 'canceled') {
        throw new Conflict('Coordination session has been canceled');
      }
      if (session.status === 'expired' || Date.parse(session.expiresAt) <= now.getTime()) {
        throw new Conflict('Coordination session has expired');
      }
      // Anti-spoofing: if caller explicitly supplied computeInvocationId, always verify it authoritatively
      // against this session's active ML ranking and `rankCoordinationDinnerProposals` (even on retries).
      if (input.computeInvocationId !== undefined) {
        if (!session.lastComputeInvocationId || session.lastComputeInvocationId !== input.computeInvocationId) {
          throw new Conflict(
            `Supplied computeInvocationId '${input.computeInvocationId}' does not match session's active ranking invocation '${session.lastComputeInvocationId ?? 'none'}'`,
          );
        }
        await verifyPeerDinnerComputeInvocationInTx(
          db,
          txObjects.model,
          txObjects.client,
          input.computeInvocationId,
          session.id,
        );
      }
      if (session.status === 'confirmed') {
        if (session.confirmedTermsDigest === targetDigest) {
          await recordPeerActionTrace(db, txObjects, context, peerCoordinationFunctionNames.confirmProposal);
          return sessionObj.ref;
        }
        throw new Conflict('Coordination session is already confirmed with a different proposal');
      }

      const proposals = parseSessionProposals(session.proposalsJson);
      if (session.status !== 'proposed' || proposals.length === 0) {
        throw new Conflict('Coordination session has no computed proposals to confirm yet');
      }
      const matchedProposal = proposals.find((p) => p.termsDigest === targetDigest);
      if (!matchedProposal) {
        throw new Conflict('Provided termsDigest does not match any active proposal');
      }

      const linked = await txObjects.follow(sessionObj.ref, 'participants', coordinationSessionType, 100);
      const participants = sortParticipants(linked);
      const target = locateActingParticipant(participants, actorOwner, clientId, input.participantId);
      if (target.properties.responseStatus === 'declined') {
        throw new Conflict('Declined participants cannot confirm a proposal without responding as available');
      }

      // P1-6: Prevent 1-person solo lock — require at least 2 active non-declined participants,
      // including at least 1 non-organizer participant.
      const activeBeforeConfirm = participants.filter((item) => item.properties.responseStatus !== 'declined');
      if (
        activeBeforeConfirm.length < 2 ||
        !activeBeforeConfirm.some((item) => item.properties.role !== 'organizer')
      ) {
        throw new Conflict(
          'Cannot confirm coordination session because at least two active participants (including a non-organizer) are required',
        );
      }

      const selectedProposalId = `proposal-${matchedProposal.proposalIndex}`;
      await txObjects.edit(target.ref, target.revision, {
        responseStatus: 'confirmed',
        selectedProposalId,
        approvedTermsDigest: targetDigest,
        confirmedAt: nowIso,
        updatedAt: nowIso,
      });

      const updatedParticipants = participants.map((item) =>
        item.properties.id === target.properties.id
          ? {
              ...item.properties,
              responseStatus: 'confirmed' as const,
              selectedProposalId,
              approvedTermsDigest: targetDigest,
              confirmedAt: nowIso,
            }
          : item.properties,
      );
      const active = updatedParticipants.filter((p) => p.responseStatus !== 'declined');
      const allConfirmedSameDigest =
        active.length >= 2 &&
        active.some((p) => p.role !== 'organizer') &&
        active.every((p) => p.responseStatus === 'confirmed' && p.approvedTermsDigest === targetDigest);

      if (allConfirmedSameDigest) {
        const targetInvocationId = input.computeInvocationId ?? session.lastComputeInvocationId ?? undefined;
        if (!txObjects.model.scenario && targetInvocationId) {
          const { verified, solverMlAccess } = await verifyPeerDinnerComputeInvocationInTx(
            db,
            txObjects.model,
            txObjects.client,
            targetInvocationId,
            session.id,
          );
          const matchedRanked = verified.scoreResult.rankedCandidates.find((cand) =>
            timingSafeHexEquals(cand.termsDigest, targetDigest),
          );
          if (!matchedRanked) {
            throw new Conflict(
              `Confirmed termsDigest '${targetDigest}' does not match any ranked candidate persisted in compute invocation '${targetInvocationId}'`,
            );
          }
          const authoritativeRank = matchedRanked.rank;
          const outcomeLabel = authoritativeRank === 1 ? 'consensus_rank_1' : 'consensus_lower_rank';
          const top1Hit = authoritativeRank === 1 ? 1 : 0;
          const rankRegret = Math.max(0, authoritativeRank - 1);
          const brierError =
            Math.round((1 - matchedRanked.predictedConsensusProbability) ** 2 * 1_000_000) / 1_000_000;
          await recordPeerDinnerOutcomeInTx(db, txObjects.model, txObjects.client, solverMlAccess, {
            invocationId: verified.id,
            outcomeLabel,
            actualValue: {
              sessionId: session.id,
              termsDigest: targetDigest,
              selectedRank: authoritativeRank,
              selectedCandidateIndex: matchedRanked.candidateIndex,
              consensusReached: true,
              activeParticipantCount: active.length,
            },
            errorMetrics: {
              top1Hit,
              rankRegret,
              brierError,
            },
            linkedObjectType: coordinationSessionType,
            linkedObjectId: session.id,
            metadata: {
              action: peerCoordinationActions.confirmProposal,
              sessionRevision: sessionObj.revision,
              proposalIndex: matchedProposal.proposalIndex,
            },
            idempotencyKey: `eigos:peer-confirm:${session.id.slice(0, 16)}:${targetDigest.slice(0, 16)}:${verified.id.slice(0, 24)}`,
          });
        }

        const icsPayload = buildDinnerIcs({
          sessionId: session.id,
          title: session.title,
          proposal: matchedProposal,
          participantLabels: active.map((p) => p.displayName),
          generatedAt: now,
        });
        // P0-2: Persist ONLY the shared restaurant handoff in CoordinationSession.handoffsJson (ZERO participant rides[]
        // or origin areas!). Each viewer derives only their own ride handoff on read from their PSP-authorized approxArea.
        const sharedHandoffs = {
          restaurant: buildSharedRestaurantHandoff({
            proposal: matchedProposal,
            activeParticipantCount: active.length,
          }),
          rides: [],
        };
        const confirmReceipt = {
          step: 'confirm' as const,
          merchantRef: session.id,
          termsDigest: targetDigest,
          observedAt: nowIso,
          evidence: 'pa_reported' as const,
        };
        const nextReceipts = [...session.receipts, confirmReceipt].slice(-20);

        await txObjects.edit(sessionObj.ref, sessionObj.revision, {
          status: 'confirmed',
          state: 'confirmed',
          commitmentState: coordinationStatusToCommitmentState('confirmed'),
          selectedProposalId,
          confirmedProposalIndex: matchedProposal.proposalIndex,
          confirmedTermsDigest: targetDigest,
          termsDigest: targetDigest,
          icsPayload,
          handoffsJson: JSON.stringify(sharedHandoffs),
          receipts: nextReceipts,
          updatedAt: nowIso,
        });
      }

      const reviewer = actorOwner === PEER_GUEST_ACTOR ? (clientId ?? PEER_GUEST_ACTOR) : actorOwner;
      await recordPeerActionTrace(db, txObjects, context, peerCoordinationFunctionNames.confirmProposal, {
        revision: sessionObj.revision + (allConfirmedSameDigest ? 1 : 0),
        snapshot: targetDigest,
        reviewer,
      });
      return sessionObj.ref;
    });
  });

  // 8. CancelCoordinationSession
  handlers.set(peerCoordinationFunctionNames.cancelSession, async (rawInput, context) => {
    const input = cancelCoordinationSessionActionInputSchema.parse(rawInput);
    const actorOwner = context.objects.access.actorOwner;
    if (!context.edit) {
      throw new Conflict('CancelCoordinationSession requires an Action execution context');
    }

    return context.edit(input.session, async (txObjects) => {
      await setLocalOwnerIfNeeded(db, txObjects.client, actorOwner);
      const now = nowFn();
      const nowIso = now.toISOString();
      const sessionObj = await txObjects.read(input.session);
      const session = sessionObj.properties as CoordinationSessionObject;

      if (session.organizerAccountId !== actorOwner) {
        throw new PermissionDenied('Only the session host can cancel a coordination session');
      }
      if (input.computeInvocationId !== undefined) {
        if (!session.lastComputeInvocationId || session.lastComputeInvocationId !== input.computeInvocationId) {
          throw new Conflict(
            `Supplied computeInvocationId '${input.computeInvocationId}' does not match session's active ranking invocation '${session.lastComputeInvocationId ?? 'none'}'`,
          );
        }
        await verifyPeerDinnerComputeInvocationInTx(
          db,
          txObjects.model,
          txObjects.client,
          input.computeInvocationId,
          session.id,
        );
      }
      if (session.status === 'canceled') {
        await recordPeerActionTrace(db, txObjects, context, peerCoordinationFunctionNames.cancelSession);
        return sessionObj.ref;
      }

      const targetInvocationId = input.computeInvocationId ?? session.lastComputeInvocationId ?? undefined;
      if (!txObjects.model.scenario && targetInvocationId && session.status !== 'confirmed') {
        const { verified, solverMlAccess } = await verifyPeerDinnerComputeInvocationInTx(
          db,
          txObjects.model,
          txObjects.client,
          targetInvocationId,
          session.id,
        );
        const top = verified.scoreResult.rankedCandidates[0]!;
        const brierError = Math.round((0 - top.predictedConsensusProbability) ** 2 * 1_000_000) / 1_000_000;
        await recordPeerDinnerOutcomeInTx(db, txObjects.model, txObjects.client, solverMlAccess, {
          invocationId: verified.id,
          outcomeLabel: 'session_canceled',
          actualValue: {
            sessionId: session.id,
            previousStatus: session.status,
            canceled: true,
          },
          errorMetrics: {
            top1Hit: 0,
            canceled: 1,
            brierError,
          },
          linkedObjectType: coordinationSessionType,
          linkedObjectId: session.id,
          metadata: {
            action: peerCoordinationActions.cancelSession,
            sessionRevision: sessionObj.revision,
          },
          idempotencyKey: `eigos:peer-canceled:${session.id.slice(0, 16)}:r${sessionObj.revision}:${verified.id.slice(0, 24)}`,
        });
      }

      const cancelReceipt = {
        step: 'cancel' as const,
        merchantRef: session.id,
        termsDigest: session.termsDigest,
        observedAt: nowIso,
        evidence: 'pa_reported' as const,
      };
      const nextReceipts = [...session.receipts, cancelReceipt].slice(-20);

      await txObjects.edit(sessionObj.ref, sessionObj.revision, {
        status: 'canceled',
        state: 'canceled',
        commitmentState: coordinationStatusToCommitmentState('canceled'),
        receipts: nextReceipts,
        updatedAt: nowIso,
      });

      await db.query(
        `
        UPDATE ${db.schema}.peer_auth_tokens
        SET revoked_at = $2
        WHERE token_type = 'guest'
          AND session_id = $1
          AND revoked_at IS NULL
        `,
        [session.id, now],
        txObjects.client,
      );

      await recordPeerActionTrace(db, txObjects, context, peerCoordinationFunctionNames.cancelSession);
      return sessionObj.ref;
    });
  });

  // 9. ExpireCoordinationSession (idempotent SLA expiry Action for Palantir Automate)
  handlers.set(peerCoordinationFunctionNames.expireSession, async (rawInput, context) => {
    const input = expireCoordinationSessionActionInputSchema.parse(rawInput);
    const actorOwner = context.objects.access.actorOwner;
    if (!context.edit) {
      throw new Conflict('ExpireCoordinationSession requires an Action execution context');
    }

    return context.edit(input.session, async (txObjects) => {
      await setLocalOwnerIfNeeded(db, txObjects.client, actorOwner);
      const now = nowFn();
      const nowIso = now.toISOString();
      const sessionObj = await txObjects.read(input.session);
      const session = sessionObj.properties as CoordinationSessionObject;

      if (
        session.status === 'expired' ||
        session.status === 'confirmed' ||
        session.status === 'canceled'
      ) {
        await recordPeerActionTrace(db, txObjects, context, peerCoordinationFunctionNames.expireSession);
        return sessionObj.ref;
      }

      if (now.getTime() < Date.parse(session.expiresAt)) {
        throw new Conflict('Coordination session has not yet reached expiresAt');
      }

      if (!txObjects.model.scenario && session.lastComputeInvocationId) {
        const { verified, solverMlAccess } = await verifyPeerDinnerComputeInvocationInTx(
          db,
          txObjects.model,
          txObjects.client,
          session.lastComputeInvocationId,
          session.id,
        );
        const top = verified.scoreResult.rankedCandidates[0]!;
        const brierError = Math.round((0 - top.predictedConsensusProbability) ** 2 * 1_000_000) / 1_000_000;
        await recordPeerDinnerOutcomeInTx(db, txObjects.model, txObjects.client, solverMlAccess, {
          invocationId: verified.id,
          outcomeLabel: 'session_expired',
          actualValue: {
            sessionId: session.id,
            previousStatus: session.status,
            expired: true,
          },
          errorMetrics: {
            top1Hit: 0,
            expired: 1,
            brierError,
          },
          linkedObjectType: coordinationSessionType,
          linkedObjectId: session.id,
          metadata: {
            action: peerCoordinationActions.expireSession,
            sessionRevision: sessionObj.revision,
          },
          idempotencyKey: `eigos:peer-expired:${session.id.slice(0, 16)}:r${sessionObj.revision}:${verified.id.slice(0, 24)}`,
        });
      }

      await txObjects.edit(sessionObj.ref, sessionObj.revision, {
        status: 'expired',
        state: 'expired',
        commitmentState: coordinationStatusToCommitmentState('expired'),
        updatedAt: nowIso,
      });

      await db.query(
        `
        UPDATE ${db.schema}.peer_auth_tokens
        SET revoked_at = $2
        WHERE token_type = 'guest'
          AND session_id = $1
          AND revoked_at IS NULL
        `,
        [session.id, now],
        txObjects.client,
      );

      await recordPeerActionTrace(db, txObjects, context, peerCoordinationFunctionNames.expireSession);
      return sessionObj.ref;
    });
  });

  // 10. rankCoordinationDinnerProposals (read-only Ontology Function invoking governed ML ComputeRegistry)
  handlers.set(
    peerCoordinationFunctionNames.rankDinnerProposals,
    async (rawInput, context): Promise<RankCoordinationDinnerProposalsResult> => {
      const input = rankCoordinationDinnerProposalsInputSchema.parse(rawInput);
      if (input.session.type !== coordinationSessionType) {
        throw new InvalidInput(`Expected a ${coordinationSessionType} reference`);
      }

      const sessionId = input.session.id;
      const sessionOrgId = coordOrgId(sessionId);
      const actorOwner = context.objects.access.actorOwner;
      const scopeOwner = context.objects.access.principal.owner;

      // Step 1: Authorize caller against org:coord_<sessionId> (only PEER_SOLVER_ACTOR or an active
      // member of this specific session's organization may rank proposals for it).
      let sessionObj: { ref: ObjectRef; revision: number; properties: Record<string, unknown> };
      if (actorOwner === PEER_SOLVER_ACTOR) {
        sessionObj = await db.withOwner(PEER_SOLVER_ACTOR, async () => {
          const solverBase = await Access.load(db, {
            owner: PEER_SOLVER_ACTOR,
            scopes: ['ontology:read'],
          });
          const sessionAccess = solverBase.forOrganization(sessionOrgId);
          return new Objects(db, context.objects.model, sessionAccess).read(input.session);
        });
      } else if (scopeOwner === orgScopeOwner(sessionOrgId)) {
        sessionObj = await context.objects.read(input.session);
      } else {
        let sessionAccess: Access;
        try {
          sessionAccess = context.objects.access.forOrganization(sessionOrgId);
        } catch {
          throw new PermissionDenied(`Caller is not a member of organization ${sessionOrgId}`);
        }
        sessionObj = await new Objects(db, context.objects.model, sessionAccess).read(input.session);
      }

      const session = sessionObj.properties as CoordinationSessionObject;
      assertSessionMutable(session, nowFn());

      // Step 2: If invoked outside org:peer_dinner_ml (e.g., directly by a participant in coord_<sessionId>
      // or consumer /mcp), delegate cleanly to PEER_SOLVER_ACTOR scoped to org:peer_dinner_ml via
      // Functions.invoke so Foundry's native context.compute bridge runs in org:peer_dinner_ml.
      if (scopeOwner !== PEER_DINNER_ML_SCOPE_OWNER) {
        const fns = options.getFunctions?.();
        if (!fns) {
          throw new Conflict(
            'Governed Function runtime is unavailable to delegate rankCoordinationDinnerProposals to peer_dinner_ml',
          );
        }
        return db.withOwner(PEER_SOLVER_ACTOR, async () => {
          const solverBase = await Access.load(db, {
            owner: PEER_SOLVER_ACTOR,
            scopes: ['ontology:read', 'ontology:write'],
          });
          const solverMlAccess = solverBase.forOrganization(PEER_DINNER_ML_ORG_ID);
          return fns.invoke(
            context.objects.model,
            peerCoordinationFunctionNames.rankDinnerProposals,
            input,
            {
              principal: solverMlAccess.principal,
              objects: new Objects(db, context.objects.model, solverMlAccess),
              signal: context.signal,
              operationId: context.operationId,
              taskId: context.taskId,
            },
          );
        }) as Promise<RankCoordinationDinnerProposalsResult>;
      }

      if (!context.compute) {
        throw new Conflict(
          'Governed ComputeRegistry bridge (context.compute) is unavailable for rankCoordinationDinnerProposals',
        );
      }

      // Step 3: Inside PEER_SOLVER_ACTOR, read PSP-unmasked participants, generate candidate proposals,
      // and extract STRICTLY 10 anonymized aggregate features (ZERO raw PSP in computeInput!).
      const solverParticipantRecords = await readParticipantRecordsAsSolver(
        db,
        context.objects.model,
        session.id,
        session.organizationId,
      );
      const solverParticipants = toSolverInputs(solverParticipantRecords.map((item) => item.properties));
      const venueCandidates = await resolveVenueCandidatesForSession(
        session,
        solverParticipants,
        options.venueDiscovery,
        input.venueCandidates,
      );

      const candidatesWithFeatures = generatePeerDinnerCandidatesWithFeatures(
        {
          sessionId: session.id,
          title: session.title,
          city: session.city,
          durationMinutes: session.durationMinutes,
          budgetMinorMin: session.budgetMin,
          budgetMinorMax: session.budgetMax,
          currency: session.currency,
          candidateWindows: session.candidateWindows,
          participants: solverParticipants,
          venueCandidates,
        },
        9,
      );
      if (candidatesWithFeatures.length === 0) {
        throw new Conflict('Stage 1 dinner candidate generator produced zero feasible proposals');
      }

      const activeParticipantCount = solverParticipants.filter((p) => !p.declined).length;
      const candidateByKey = new Map<string, PeerDinnerCandidateWithFeatures>(
        candidatesWithFeatures.map((c) => [`${c.candidateIndex}:${c.proposal.termsDigest}`, c]),
      );

      // STRICT PRIVACY BOUNDARY: ONLY sessionId UUID, counts, durationMinutes, candidateIndex,
      // termsDigest, and the 10 finite anonymized aggregate features are sent to ComputeRegistry!
      const computeInput = {
        featureSpecDigest: PEER_DINNER_FEATURE_SPEC_DIGEST,
        sessionSummary: {
          sessionId: session.id,
          candidateCount: candidatesWithFeatures.length,
          activeParticipantCount,
          durationMinutes: session.durationMinutes,
        },
        candidates: candidatesWithFeatures.map((c) => ({
          candidateIndex: c.candidateIndex,
          termsDigest: c.proposal.termsDigest,
          features: c.features,
        })),
      };

      const endpointName = input.endpointName ?? DEFAULT_PEER_DINNER_ENDPOINT_NAME;
      const candidatesDigest = digest(computeInput.candidates).slice(0, 16);
      const idempotencyKey =
        input.idempotencyKey ??
        (context.operationId
          ? `eigos:rank-dinner:${session.id.slice(0, 16)}:r${sessionObj.revision}:${digest([context.operationId, candidatesDigest]).slice(0, 24)}`
          : `eigos:rank-dinner:${session.id.slice(0, 16)}:r${sessionObj.revision}:${candidatesDigest}:${randomUUID().slice(0, 12)}`);

      // Step 4: Governed external ML inference via Foundry ComputeRegistry (ZERO silent fallback)
      const invocation = await context.compute.invoke(endpointName, computeInput, {
        ...(input.endpointVersion ? { version: input.endpointVersion } : {}),
        idempotencyKey,
      });

      if (invocation.status !== 'succeeded') {
        throw new Conflict(
          `Compute endpoint "${endpointName}" invocation "${invocation.invocationId}" did not succeed (status=${invocation.status}${invocation.error ? `: ${invocation.error}` : ''})`,
        );
      }
      if (invocation.servedDigestMismatch) {
        throw new Conflict(
          `Compute endpoint "${endpointName}" served model artifact digest mismatch for invocation "${invocation.invocationId}"`,
        );
      }

      const scoreResp = peerDinnerScoreResponseSchema.parse(invocation.result);
      if (!timingSafeHexEquals(scoreResp.featureSpecDigest, PEER_DINNER_FEATURE_SPEC_DIGEST)) {
        throw new Conflict(
          `Compute endpoint "${endpointName}" returned featureSpecDigest '${scoreResp.featureSpecDigest}' != runtime '${PEER_DINNER_FEATURE_SPEC_DIGEST}'`,
        );
      }
      if (
        invocation.modelArtifactDigest &&
        !timingSafeHexEquals(scoreResp.modelArtifactDigest, invocation.modelArtifactDigest)
      ) {
        throw new Conflict(
          `Compute endpoint "${endpointName}" body modelArtifactDigest '${scoreResp.modelArtifactDigest}' does not match bound invocation digest '${invocation.modelArtifactDigest}'`,
        );
      }

      const authoritativeDigest = invocation.modelArtifactDigest ?? scoreResp.modelArtifactDigest;
      const authoritativeModelName = invocation.modelName ?? scoreResp.modelName;
      const authoritativeModelVersion = invocation.modelVersion ?? scoreResp.modelVersion;
      const authoritativeBindingId = invocation.modelBindingId ?? null;

      if (scoreResp.rankedCandidates.length !== candidatesWithFeatures.length) {
        throw new Conflict(
          `Compute endpoint "${endpointName}" returned ${scoreResp.rankedCandidates.length} ranked candidate(s), expected ${candidatesWithFeatures.length}`,
        );
      }

      const topRanked = scoreResp.rankedCandidates[0];
      if (
        !topRanked ||
        topRanked.rank !== 1 ||
        scoreResp.topCandidateIndex !== topRanked.candidateIndex ||
        !timingSafeHexEquals(scoreResp.topTermsDigest, topRanked.termsDigest)
      ) {
        throw new Conflict(
          `Compute endpoint "${endpointName}" returned inconsistent top candidate vs rank-1 candidate`,
        );
      }

      const orderedProposals: DinnerProposal[] = [];
      const seenKeys = new Set<string>();
      for (let idx = 0; idx < scoreResp.rankedCandidates.length; idx++) {
        const ranked = scoreResp.rankedCandidates[idx]!;
        if (ranked.rank !== idx + 1) {
          throw new Conflict(
            `Compute endpoint "${endpointName}" returned non-sequential rank ${ranked.rank} at position ${idx + 1}`,
          );
        }
        const key = `${ranked.candidateIndex}:${ranked.termsDigest}`;
        if (seenKeys.has(key)) {
          throw new Conflict(
            `Compute endpoint "${endpointName}" returned duplicate candidate (${ranked.candidateIndex}, ${ranked.termsDigest})`,
          );
        }
        const source = candidateByKey.get(key);
        if (!source) {
          throw new Conflict(
            `Compute endpoint "${endpointName}" returned unrecognized candidate (${ranked.candidateIndex}, ${ranked.termsDigest})`,
          );
        }
        seenKeys.add(key);
        if (orderedProposals.length < 3) {
          orderedProposals.push({
            ...source.proposal,
            proposalIndex: orderedProposals.length,
          });
        }
      }

      return rankCoordinationDinnerProposalsResultSchema.parse({
        session: sessionObj.ref,
        sessionId: session.id,
        revision: sessionObj.revision,
        topCandidateIndex: topRanked.candidateIndex,
        topTermsDigest: topRanked.termsDigest,
        proposals: orderedProposals,
        rankedCandidates: scoreResp.rankedCandidates,
        computeProvenance: {
          invocationId: invocation.invocationId,
          endpointId: invocation.endpointId,
          endpointRid: invocation.endpointRid,
          endpointName,
          modelArtifactDigest: authoritativeDigest,
          servedModelArtifactDigest: invocation.servedModelArtifactDigest ?? authoritativeDigest,
          modelName: authoritativeModelName,
          modelVersion: authoritativeModelVersion,
          modelBindingId: authoritativeBindingId,
          featureSpecDigest: PEER_DINNER_FEATURE_SPEC_DIGEST,
          latencyMs: scoreResp.latencyMs,
        },
      });
    },
  );

  return handlers;
}
