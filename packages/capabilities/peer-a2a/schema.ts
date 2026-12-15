import { randomUUID } from 'node:crypto';
import { digest } from '../../core/identity.js';
import {
  PEER_GUEST_ACTOR,
  PEER_GUEST_GROUP,
  PEER_SOLVER_ACTOR,
  PEER_SOLVER_GROUP,
  coordOrgId,
  coordinationParticipantObjectSchema,
  coordinationParticipantType,
  coordinationSessionObjectSchema,
  coordinationSessionParticipantsLink,
  coordinationSessionStateLogType,
  coordinationSessionType,
  coordinationStatusToCommitmentState,
  ontologyPeerConnectionStatusSchema,
  pairOrgId,
  peerConnectionObjectSchema,
  peerConnectionType,
  peerCoordinationActions,
  peerCoordinationFunctionNames,
  peerProfileObjectId,
  peerProfileObjectSchema,
  peerProfileType,
  type CoordinationParticipantObject,
  type CoordinationSessionObject,
  type OntologyPeerConnectionStatus,
  type PeerConnectionObject,
  type PeerProfileObject,
} from '../../ontology/peer-a2a.js';
import type { Database, Sql } from '../../runtime/database.js';
import { notifySecurityCacheInvalidated, objectPolicySchema } from '../../runtime/security.js';
import {
  DEFAULT_PEER_CAPABILITIES,
  approxAreaSchema,
  coordinationStatusSchema,
  deliveryModeSchema,
  dietaryPrefsSchema,
  freeWindowSchema,
  normalizePeerHandle,
  participantStatusSchema,
  peerCapabilitySchema,
  pushStatusSchema,
  quantizeApproxArea,
  venueCandidateSchema,
  type DinnerProposal,
  type FreeWindow,
} from './types.js';

export const PEER_A2A_TABLES = ['peer_auth_tokens'] as const;

export const LEGACY_PEER_A2A_SHADOW_TABLES = [
  'peer_profiles',
  'peer_connections',
  'coordination_sessions',
  'coordination_participants',
] as const;

/**
 * Native Foundry Property Security Policy (PSP) for `CoordinationParticipant`.
 *
 * Non-owner members of `org:coord_<sessionId>` receive `null` for `freeWindows`,
 * `dietaryPrefs`, and `approxArea`, and cannot filter on or edit them.
 * - `participantOwner` (`op: 'subject'`) sees and edits their own private fields.
 * - `PEER_SOLVER_ACTOR` (`member` of `peer-coordination-solver`) reads all participants
 *   strictly inside governed server-side solver / confirmation handoff execution.
 * - `PEER_GUEST_ACTOR` (`member` of `peer-coordination-guest-writer`) sees/edits ONLY
 *   `role = 'guest'` rows (host and peer rows set `guestWriteGroup = null`).
 */
export const COORDINATION_PARTICIPANT_PSP_POLICY = objectPolicySchema.parse({
  properties: {
    freeWindows: {
      all: [],
      any: [
        { op: 'subject', property: 'participantOwner' },
        { op: 'member', property: 'solverReadGroup' },
        { op: 'member', property: 'guestWriteGroup' },
      ],
    },
    dietaryPrefs: {
      all: [],
      any: [
        { op: 'subject', property: 'participantOwner' },
        { op: 'member', property: 'solverReadGroup' },
        { op: 'member', property: 'guestWriteGroup' },
      ],
    },
    approxArea: {
      all: [],
      any: [
        { op: 'subject', property: 'participantOwner' },
        { op: 'member', property: 'solverReadGroup' },
        { op: 'member', property: 'guestWriteGroup' },
      ],
    },
  },
});

const currentOwnerExpr = "nullif(pg_catalog.current_setting('eigos.owner', true), '')";
const inviteHashExpr = "nullif(pg_catalog.current_setting('eigos.peer_invite_hash', true), '')";
const guestHashExpr = "nullif(pg_catalog.current_setting('eigos.peer_guest_token_hash', true), '')";

const PEER_SYSTEM_GRANTS: ReadonlyArray<{ subject: string; resource: string; permission: string }> = [
  // Governed server-side solver principal: zero access to any private user owner tables.
  { subject: PEER_SOLVER_ACTOR, resource: 'Eigos', permission: 'view_definition' },
  { subject: PEER_SOLVER_ACTOR, resource: `Eigos/object/${coordinationSessionType}`, permission: 'view_objects' },
  { subject: PEER_SOLVER_ACTOR, resource: `Eigos/object/${coordinationParticipantType}`, permission: 'view_objects' },
  { subject: PEER_SOLVER_ACTOR, resource: `Eigos/object/${coordinationSessionStateLogType}`, permission: 'view_objects' },
  { subject: PEER_SOLVER_ACTOR, resource: `Eigos/action/${peerCoordinationActions.computeProposals}`, permission: 'apply_action' },
  { subject: PEER_SOLVER_ACTOR, resource: `Eigos/action/${peerCoordinationActions.confirmProposal}`, permission: 'apply_action' },
  { subject: PEER_SOLVER_ACTOR, resource: `Eigos/action/${peerCoordinationActions.expireSession}`, permission: 'apply_action' },
  { subject: PEER_SOLVER_ACTOR, resource: `Eigos/function/${peerCoordinationFunctionNames.computeProposals}`, permission: 'execute_function' },
  { subject: PEER_SOLVER_ACTOR, resource: `Eigos/function/${peerCoordinationFunctionNames.confirmProposal}`, permission: 'execute_function' },
  { subject: PEER_SOLVER_ACTOR, resource: `Eigos/function/${peerCoordinationFunctionNames.expireSession}`, permission: 'execute_function' },
  { subject: PEER_SOLVER_ACTOR, resource: `Eigos/function/${peerCoordinationFunctionNames.rankDinnerProposals}`, permission: 'execute_function' },

  // Scoped guest BFF principal for `/c/:token`: strictly CoordinationSession + CoordinationParticipant only.
  { subject: PEER_GUEST_ACTOR, resource: 'Eigos', permission: 'view_definition' },
  { subject: PEER_GUEST_ACTOR, resource: `Eigos/object/${coordinationSessionType}`, permission: 'view_objects' },
  { subject: PEER_GUEST_ACTOR, resource: `Eigos/object/${coordinationParticipantType}`, permission: 'view_objects' },
  { subject: PEER_GUEST_ACTOR, resource: `Eigos/action/${peerCoordinationActions.respondCoordination}`, permission: 'apply_action' },
  { subject: PEER_GUEST_ACTOR, resource: `Eigos/action/${peerCoordinationActions.computeProposals}`, permission: 'apply_action' },
  { subject: PEER_GUEST_ACTOR, resource: `Eigos/action/${peerCoordinationActions.confirmProposal}`, permission: 'apply_action' },
  { subject: PEER_GUEST_ACTOR, resource: `Eigos/function/${peerCoordinationFunctionNames.respondCoordination}`, permission: 'execute_function' },
  { subject: PEER_GUEST_ACTOR, resource: `Eigos/function/${peerCoordinationFunctionNames.computeProposals}`, permission: 'execute_function' },
  { subject: PEER_GUEST_ACTOR, resource: `Eigos/function/${peerCoordinationFunctionNames.confirmProposal}`, permission: 'execute_function' },
];

/**
 * Provisions the minimal strict-private `peer_auth_tokens` table (hashed invite & guest tokens),
 * FORCE RLS policies, native Foundry PSP policy for `CoordinationParticipant`, least-privilege
 * Peer A2A system actors, and fail-closed `PeerProfile` handle/connected-card SQL helpers.
 *
 * Must be invoked only from schema initialization / upgrade / VM role provisioning
 * (never lazily at request time).
 */
export async function ensurePeerA2ATables(db: Database, client?: Sql): Promise<void> {
  const s = db.schema;

  await db.query(
    `
    CREATE TABLE IF NOT EXISTS ${s}.peer_auth_tokens (
      id UUID PRIMARY KEY,
      token_type TEXT NOT NULL CHECK (token_type IN ('invite', 'guest')),
      token_hash TEXT NOT NULL UNIQUE,
      session_id UUID,
      org_id TEXT,
      participant_id UUID,
      owner_account_id TEXT NOT NULL,
      scopes JSONB NOT NULL DEFAULT '["dinner_planning","free_busy_exchange"]'::jsonb,
      expires_at TIMESTAMPTZ NOT NULL,
      revoked_at TIMESTAMPTZ,
      used_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS peer_auth_tokens_owner_idx
      ON ${s}.peer_auth_tokens (owner_account_id, token_type, created_at DESC);
    CREATE INDEX IF NOT EXISTS peer_auth_tokens_session_idx
      ON ${s}.peer_auth_tokens (session_id)
      WHERE session_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS peer_auth_tokens_org_idx
      ON ${s}.peer_auth_tokens (org_id)
      WHERE org_id IS NOT NULL;
    `,
    [],
    client,
  );

  await installPeerA2ARlsPolicies(db, client);
  await installPeerA2ASecurityPolicies(db, client);
  await installPeerA2AProfileHelpers(db, client);
}

/** Installs/refreshes strict RESTRICTIVE + PERMISSIVE FORCE RLS policies on `peer_auth_tokens`. */
export async function installPeerA2ARlsPolicies(db: Database, client?: Sql): Promise<void> {
  const s = db.schema;
  const orgWriterExpr = `
    ${currentOwnerExpr} IS NOT NULL
    AND token_type = 'guest'
    AND org_id IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM ${s}.organizations o
      JOIN ${s}.organization_members m ON m.organization_id = o.id
      WHERE o.id = peer_auth_tokens.org_id
        AND o.status = 'active'
        AND m.member_owner = ${currentOwnerExpr}
        AND (m.role = 'admin' OR m.member_owner = '${PEER_SOLVER_ACTOR}')
    )
  `;

  await db.query(
    `
    DROP POLICY IF EXISTS peer_auth_tokens_rls_select ON ${s}.peer_auth_tokens;
    DROP POLICY IF EXISTS peer_auth_tokens_rls_insert ON ${s}.peer_auth_tokens;
    DROP POLICY IF EXISTS peer_auth_tokens_rls_update ON ${s}.peer_auth_tokens;
    DROP POLICY IF EXISTS peer_auth_tokens_rls_delete ON ${s}.peer_auth_tokens;
    DROP POLICY IF EXISTS peer_auth_tokens_rls_access ON ${s}.peer_auth_tokens;

    CREATE POLICY peer_auth_tokens_rls_select ON ${s}.peer_auth_tokens AS RESTRICTIVE FOR SELECT
      USING (
        owner_account_id = ${currentOwnerExpr}
        OR (
          ${currentOwnerExpr} IS NOT NULL
          AND token_type = 'invite'
          AND token_hash = ${inviteHashExpr}
        )
        OR (
          ${guestHashExpr} IS NOT NULL
          AND token_type = 'guest'
          AND token_hash = ${guestHashExpr}
        )
        OR (${orgWriterExpr})
      );

    CREATE POLICY peer_auth_tokens_rls_insert ON ${s}.peer_auth_tokens AS RESTRICTIVE FOR INSERT
      WITH CHECK (
        ${currentOwnerExpr} IS NOT NULL
        AND owner_account_id = ${currentOwnerExpr}
      );

    CREATE POLICY peer_auth_tokens_rls_update ON ${s}.peer_auth_tokens AS RESTRICTIVE FOR UPDATE
      USING (
        owner_account_id = ${currentOwnerExpr}
        OR (
          ${currentOwnerExpr} IS NOT NULL
          AND token_type = 'invite'
          AND token_hash = ${inviteHashExpr}
        )
        OR (${orgWriterExpr})
      )
      WITH CHECK (
        owner_account_id = ${currentOwnerExpr}
        OR (
          ${currentOwnerExpr} IS NOT NULL
          AND token_type = 'invite'
          AND token_hash = ${inviteHashExpr}
        )
        OR (${orgWriterExpr})
      );

    CREATE POLICY peer_auth_tokens_rls_delete ON ${s}.peer_auth_tokens AS RESTRICTIVE FOR DELETE
      USING (
        ${currentOwnerExpr} IS NOT NULL
        AND owner_account_id = ${currentOwnerExpr}
      );

    CREATE POLICY peer_auth_tokens_rls_access ON ${s}.peer_auth_tokens
      USING (true) WITH CHECK (true);

    ALTER TABLE ${s}.peer_auth_tokens ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ${s}.peer_auth_tokens FORCE ROW LEVEL SECURITY;
    `,
    [],
    client,
  );
}

/**
 * Installs the native Foundry `object_policies` PSP rule for `CoordinationParticipant` and
 * least-privilege security memberships / resource grants for the Peer A2A system actors.
 */
export async function installPeerA2ASecurityPolicies(db: Database, client?: Sql): Promise<void> {
  const s = db.schema;

  await db.query(
    `
    INSERT INTO ${s}.object_policies (ontology, type, policy)
    VALUES ('Eigos', $1, $2::jsonb)
    ON CONFLICT (ontology, type) DO UPDATE
      SET policy = EXCLUDED.policy
    `,
    [coordinationParticipantType, JSON.stringify(COORDINATION_PARTICIPANT_PSP_POLICY)],
    client,
  );

  await db.query(
    `
    INSERT INTO ${s}.security_memberships (subject, kind, name)
    VALUES
      ($1, 'group', $2),
      ($3, 'group', $4)
    ON CONFLICT (subject, kind, name) DO NOTHING
    `,
    [PEER_SOLVER_ACTOR, PEER_SOLVER_GROUP, PEER_GUEST_ACTOR, PEER_GUEST_GROUP],
    client,
  );

  await db.query(
    `
    INSERT INTO ${s}.resource_grants (subject, resource, permission)
    SELECT g.subject, g.resource, g.permission
    FROM jsonb_to_recordset($1::jsonb) AS g(subject text, resource text, permission text)
    ON CONFLICT DO NOTHING
    `,
    [JSON.stringify(PEER_SYSTEM_GRANTS)],
    client,
  );

  notifySecurityCacheInvalidated(db);
}

/**
 * Installs fail-closed `SECURITY DEFINER` SQL read helpers over `PeerProfile` rows in
 * `${s}.objects` so owner-isolated `PeerProfile` objects support global handle uniqueness,
 * `contacts_only` handle resolution, and connected peer-card lookup without relaxing RLS
 * or exposing private `defaultDietaryPrefs` / `defaultArea` coordinates.
 */
export async function installPeerA2AProfileHelpers(db: Database, client?: Sql): Promise<void> {
  const s = db.schema;

  await db.query(
    `
    CREATE OR REPLACE FUNCTION ${s}.peer_handle_taken_by_other(target_handle text)
    RETURNS boolean
    LANGUAGE plpgsql
    STABLE
    SECURITY DEFINER
    SET search_path = pg_catalog
    AS $peer_fn$
    DECLARE
      caller text := nullif(pg_catalog.current_setting('eigos.owner', true), '');
      active_proj text;
    BEGIN
      IF caller IS NULL THEN
        RAISE EXCEPTION 'row-level security policy requires authenticated eigos.owner context'
          USING ERRCODE = '42501';
      END IF;
      IF target_handle IS NULL THEN
        RETURN true;
      END IF;
      SELECT r.projection INTO active_proj
      FROM ${s}.ontology o
      JOIN ${s}.releases r ON r.digest = o.release
      WHERE o.id = 'Eigos';
      IF active_proj IS NULL THEN
        RETURN false;
      END IF;
      RETURN EXISTS (
        SELECT 1
        FROM ${s}.objects obj
        WHERE obj.projection = active_proj
          AND obj.type = 'PeerProfile'
          AND obj.owner <> caller
          AND obj.properties->>'handle' = target_handle
      );
    END $peer_fn$;

    CREATE OR REPLACE FUNCTION ${s}.peer_target_allows_direct_request(target_owner text)
    RETURNS boolean
    LANGUAGE plpgsql
    STABLE
    SECURITY DEFINER
    SET search_path = pg_catalog
    AS $peer_fn$
    DECLARE
      caller text := nullif(pg_catalog.current_setting('eigos.owner', true), '');
      active_proj text;
    BEGIN
      IF caller IS NULL OR target_owner IS NULL OR target_owner = caller THEN
        RETURN false;
      END IF;
      SELECT r.projection INTO active_proj
      FROM ${s}.ontology o
      JOIN ${s}.releases r ON r.digest = o.release
      WHERE o.id = 'Eigos';
      IF active_proj IS NULL THEN
        RETURN false;
      END IF;
      RETURN EXISTS (
        SELECT 1
        FROM ${s}.objects obj
        WHERE obj.projection = active_proj
          AND obj.type = 'PeerProfile'
          AND obj.owner = target_owner
          AND obj.properties->>'discoverability' = 'contacts_only'
      ) AND NOT EXISTS (
        SELECT 1
        FROM ${s}.objects blk
        WHERE blk.projection = active_proj
          AND blk.type = 'PeerConnection'
          AND blk.properties->>'status' = 'blocked'
          AND (
            (blk.properties->>'ownerA' = caller AND blk.properties->>'ownerB' = target_owner)
            OR (blk.properties->>'ownerB' = caller AND blk.properties->>'ownerA' = target_owner)
          )
      );
    END $peer_fn$;

    CREATE OR REPLACE FUNCTION ${s}.peer_resolve_handle(target_handle text)
    RETURNS TABLE (
      owner text,
      handle text,
      display_name text,
      discoverability text
    )
    LANGUAGE plpgsql
    STABLE
    SECURITY DEFINER
    SET search_path = pg_catalog
    AS $peer_fn$
    DECLARE
      caller text := nullif(pg_catalog.current_setting('eigos.owner', true), '');
      active_proj text;
    BEGIN
      IF caller IS NULL OR target_handle IS NULL THEN
        RETURN;
      END IF;
      SELECT r.projection INTO active_proj
      FROM ${s}.ontology o
      JOIN ${s}.releases r ON r.digest = o.release
      WHERE o.id = 'Eigos';
      IF active_proj IS NULL THEN
        RETURN;
      END IF;
      RETURN QUERY
      SELECT
        obj.owner,
        obj.properties->>'handle',
        obj.properties->>'displayName',
        obj.properties->>'discoverability'
      FROM ${s}.objects obj
      WHERE obj.projection = active_proj
        AND obj.type = 'PeerProfile'
        AND obj.properties->>'handle' = target_handle
        AND (
          obj.owner = caller
          OR (
            NOT EXISTS (
              SELECT 1
              FROM ${s}.objects blk
              WHERE blk.projection = active_proj
                AND blk.type = 'PeerConnection'
                AND blk.properties->>'status' = 'blocked'
                AND (
                  (blk.properties->>'ownerA' = caller AND blk.properties->>'ownerB' = obj.owner)
                  OR (blk.properties->>'ownerB' = caller AND blk.properties->>'ownerA' = obj.owner)
                )
            )
            AND (
              obj.properties->>'discoverability' = 'contacts_only'
              OR EXISTS (
                SELECT 1
                FROM ${s}.organizations org
                JOIN ${s}.organization_members m1 ON m1.organization_id = org.id AND m1.member_owner = caller
                JOIN ${s}.organization_members m2 ON m2.organization_id = org.id AND m2.member_owner = obj.owner
                JOIN ${s}.objects conn
                  ON conn.projection = active_proj
                 AND conn.owner = 'org:' || org.id
                 AND conn.type = 'PeerConnection'
                 AND conn.properties->>'status' = 'accepted'
                 AND (
                   (conn.properties->>'ownerA' = caller AND conn.properties->>'ownerB' = obj.owner)
                   OR (conn.properties->>'ownerB' = caller AND conn.properties->>'ownerA' = obj.owner)
                 )
                WHERE org.status = 'active'
                  AND org.id LIKE 'pair_%'
              )
            )
          )
        )
      LIMIT 1;
    END $peer_fn$;

    CREATE OR REPLACE FUNCTION ${s}.peer_read_connected_profiles(target_owners text[])
    RETURNS TABLE (
      owner text,
      handle text,
      display_name text,
      discoverability text,
      shared_capabilities jsonb,
      federated_endpoint_url text,
      default_city text
    )
    LANGUAGE plpgsql
    STABLE
    SECURITY DEFINER
    SET search_path = pg_catalog
    AS $peer_fn$
    DECLARE
      caller text := nullif(pg_catalog.current_setting('eigos.owner', true), '');
      active_proj text;
    BEGIN
      IF caller IS NULL OR target_owners IS NULL OR pg_catalog.array_length(target_owners, 1) IS NULL THEN
        RETURN;
      END IF;
      SELECT r.projection INTO active_proj
      FROM ${s}.ontology o
      JOIN ${s}.releases r ON r.digest = o.release
      WHERE o.id = 'Eigos';
      IF active_proj IS NULL THEN
        RETURN;
      END IF;
      RETURN QUERY
      SELECT
        obj.owner,
        obj.properties->>'handle',
        obj.properties->>'displayName',
        obj.properties->>'discoverability',
        COALESCE(obj.properties->'sharedCapabilities', '[]'::jsonb),
        obj.properties->>'federatedEndpointUrl',
        obj.properties->'defaultArea'->>'city'
      FROM ${s}.objects obj
      WHERE obj.projection = active_proj
        AND obj.type = 'PeerProfile'
        AND obj.owner = ANY(target_owners)
        AND (
          obj.owner = caller
          OR EXISTS (
            SELECT 1
            FROM ${s}.organizations org
            JOIN ${s}.organization_members m1 ON m1.organization_id = org.id AND m1.member_owner = caller
            JOIN ${s}.organization_members m2 ON m2.organization_id = org.id AND m2.member_owner = obj.owner
            JOIN ${s}.objects conn
              ON conn.projection = active_proj
             AND conn.owner = 'org:' || org.id
             AND conn.type = 'PeerConnection'
             AND conn.properties->>'status' = 'accepted'
             AND (
               (conn.properties->>'ownerA' = caller AND conn.properties->>'ownerB' = obj.owner)
               OR (conn.properties->>'ownerB' = caller AND conn.properties->>'ownerA' = obj.owner)
             )
            WHERE org.status = 'active'
              AND org.id LIKE 'pair_%'
          )
          OR EXISTS (
            SELECT 1
            FROM ${s}.organizations org
            JOIN ${s}.organization_members m1 ON m1.organization_id = org.id AND m1.member_owner = caller
            JOIN ${s}.organization_members m2 ON m2.organization_id = org.id AND m2.member_owner = obj.owner
            JOIN ${s}.objects cs
              ON cs.projection = active_proj
             AND cs.owner = 'org:' || org.id
             AND cs.type = 'CoordinationSession'
             AND cs.properties->>'status' IN ('collecting', 'proposed', 'confirmed')
            JOIN ${s}.objects cp1
              ON cp1.projection = active_proj
             AND cp1.owner = 'org:' || org.id
             AND cp1.type = 'CoordinationParticipant'
             AND cp1.properties->>'sessionId' = cs.id
             AND cp1.properties->>'participantOwner' = caller
             AND cp1.properties->>'responseStatus' <> 'declined'
            JOIN ${s}.objects cp2
              ON cp2.projection = active_proj
             AND cp2.owner = 'org:' || org.id
             AND cp2.type = 'CoordinationParticipant'
             AND cp2.properties->>'sessionId' = cs.id
             AND cp2.properties->>'participantOwner' = obj.owner
             AND cp2.properties->>'responseStatus' <> 'declined'
            WHERE org.status = 'active'
              AND org.id LIKE 'coord_%'
          )
        );
    END $peer_fn$;

    GRANT EXECUTE ON FUNCTION ${s}.peer_handle_taken_by_other(text) TO PUBLIC;
    GRANT EXECUTE ON FUNCTION ${s}.peer_target_allows_direct_request(text) TO PUBLIC;
    GRANT EXECUTE ON FUNCTION ${s}.peer_resolve_handle(text) TO PUBLIC;
    GRANT EXECUTE ON FUNCTION ${s}.peer_read_connected_profiles(text[]) TO PUBLIC;
    `,
    [],
    client,
  );
}

export interface LegacyPeerShadowRetirementResult {
  retiredTables: string[];
  migratedProfiles: number;
  migratedConnections: number;
  migratedSessions: number;
  migratedParticipants: number;
  migratedInviteTokens: number;
  migratedGuestTokens: number;
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sha256Pattern = /^[a-f0-9]{64}$/;

function toIsoTimestamp(raw: unknown, fallback: Date): string {
  if (raw instanceof Date && Number.isFinite(raw.getTime())) return raw.toISOString();
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return fallback.toISOString();
}

function sanitizeCapabilities(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [...DEFAULT_PEER_CAPABILITIES];
  const valid = [...new Set(raw.filter((item): item is string => typeof item === 'string' && peerCapabilitySchema.safeParse(item).success))];
  return valid.length > 0 ? valid.slice(0, 16) : [...DEFAULT_PEER_CAPABILITIES];
}

function sanitizeMigratedProposals(raw: unknown, coordCount: number): DinnerProposal[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((proposal) => {
      const commute =
        proposal.commuteSummary && typeof proposal.commuteSummary === 'object'
          ? (proposal.commuteSummary as Record<string, unknown>)
          : {};
      const nextCommute: Record<string, unknown> = {
        ...(coordCount >= 3 && commute.midpoint ? { midpoint: commute.midpoint } : {}),
        ...(typeof commute.averageKm === 'number' ? { averageKm: commute.averageKm } : {}),
        ...(typeof commute.maxKm === 'number' ? { maxKm: commute.maxKm } : {}),
        ...(typeof commute.participantCount === 'number'
          ? { participantCount: commute.participantCount }
          : Array.isArray(commute.participants)
            ? { participantCount: commute.participants.length }
            : {}),
        participants: [],
      };
      return {
        ...proposal,
        commuteSummary: nextCommute,
      } as unknown as DinnerProposal;
    });
}

function sanitizeMigratedHandoffsJson(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (!obj.restaurant || typeof obj.restaurant !== 'object') return null;
  // Strip per-participant rides[] so shared CoordinationSession.handoffsJson never leaks private origin areas.
  return JSON.stringify({ restaurant: obj.restaurant, rides: [] });
}

/**
 * Atomically migrates existing legacy Peer A2A business data (`peer_profiles`, `peer_connections`,
 * `coordination_sessions`, `coordination_participants`) into active EIGOS Ontology objects,
 * collaboration Organizations (`pair_*`, `coord_*`), links, and `peer_auth_tokens` — ONLY AFTER
 * the unified Peer A2A Ontology release is active — then drops the 4 legacy shadow tables.
 *
 * Temporarily relaxes `FORCE ROW LEVEL SECURITY` on `peer_auth_tokens` and the legacy source
 * tables inside the atomic migration transaction and restores `FORCE ROW LEVEL SECURITY` on
 * `peer_auth_tokens` before commit so non-superuser `NOBYPASSRLS` table-owner upgrade roles
 * execute without `42501` RLS failures.
 */
export async function retireLegacyPeerA2AShadowTables(
  db: Database,
  client?: Sql,
): Promise<LegacyPeerShadowRetirementResult> {
  const s = db.schema;
  const schemaName = s.replace(/^"|"$/g, '').replaceAll('""', '"');

  const run = async (tx: Sql): Promise<LegacyPeerShadowRetirementResult> => {
    const existingRes = await db.query<{ relname: string }>(
      `
      SELECT rel.relname
      FROM pg_class rel
      JOIN pg_namespace ns ON ns.oid = rel.relnamespace
      WHERE ns.nspname = $1
        AND rel.relkind = 'r'
        AND rel.relname = ANY($2::text[])
      ORDER BY rel.relname
      `,
      [schemaName, [...LEGACY_PEER_A2A_SHADOW_TABLES]],
      tx,
    );
    const present = new Set(existingRes.rows.map((row) => row.relname));
    if (present.size === 0) {
      return {
        retiredTables: [],
        migratedProfiles: 0,
        migratedConnections: 0,
        migratedSessions: 0,
        migratedParticipants: 0,
        migratedInviteTokens: 0,
        migratedGuestTokens: 0,
      };
    }

    const activeRes = await db.query<{
      projection: string;
      body: { objectTypes?: Array<{ apiName?: string }> };
    }>(
      `
      SELECT r.projection, r.body
      FROM ${s}.ontology o
      JOIN ${s}.releases r ON r.digest = o.release
      WHERE o.id = 'Eigos'
      `,
      [],
      tx,
    );
    const active = activeRes.rows[0];
    const activeObjectTypes = new Set((active?.body?.objectTypes ?? []).map((t) => t.apiName).filter(Boolean));
    if (
      !active?.projection ||
      !activeObjectTypes.has(peerProfileType) ||
      !activeObjectTypes.has(peerConnectionType) ||
      !activeObjectTypes.has(coordinationSessionType) ||
      !activeObjectTypes.has(coordinationParticipantType)
    ) {
      throw new Error(
        'Cannot retire legacy Peer A2A shadow tables before unified Peer A2A Ontology release is active',
      );
    }
    const activeProj = active.projection;
    const now = new Date();

    // Relax FORCE RLS inside the single atomic transaction so non-superuser NOBYPASSRLS table-owner
    // upgrade roles can read legacy rows and insert migrated auth tokens cleanly.
    await db.query(`ALTER TABLE ${s}.peer_auth_tokens NO FORCE ROW LEVEL SECURITY`, [], tx);
    for (const table of present) {
      await db.query(`ALTER TABLE ${s}.${table} NO FORCE ROW LEVEL SECURITY`, [], tx);
    }

    let migratedProfiles = 0;
    let migratedConnections = 0;
    let migratedSessions = 0;
    let migratedParticipants = 0;
    let migratedInviteTokens = 0;
    let migratedGuestTokens = 0;

    // 1. Migrate legacy peer_profiles -> owner-isolated PeerProfile objects.
    if (present.has('peer_profiles')) {
      const profileRows = await db.query<{ row: Record<string, unknown> }>(
        `SELECT to_jsonb(t) AS row FROM ${s}.peer_profiles t`,
        [],
        tx,
      );
      for (const { row } of profileRows.rows) {
        const owner = typeof row.owner === 'string' && row.owner.trim() ? row.owner.trim() : null;
        const rawHandle = typeof row.handle === 'string' && row.handle.trim() ? row.handle.trim() : null;
        if (!owner || !rawHandle) continue;
        const handle = normalizePeerHandle(rawHandle);
        const displayName =
          typeof row.display_name === 'string' && row.display_name.trim()
            ? row.display_name.trim().slice(0, 60)
            : handle;
        const discoverability = row.discoverability === 'invite_link' ? 'invite_link' : 'contacts_only';
        const endpointUrl = typeof row.a2a_endpoint_url === 'string' && row.a2a_endpoint_url.trim()
          ? row.a2a_endpoint_url.trim().slice(0, 500)
          : null;
        const jwksUri = typeof row.a2a_jwks_uri === 'string' && row.a2a_jwks_uri.trim()
          ? row.a2a_jwks_uri.trim().slice(0, 500)
          : null;
        const dietaryParsed = dietaryPrefsSchema.safeParse(row.default_dietary_prefs);
        const areaParsed = approxAreaSchema.safeParse(row.default_area);
        const createdAt = toIsoTimestamp(row.created_at, now);
        const updatedAt = toIsoTimestamp(row.updated_at ?? row.created_at, now);
        const profileId = peerProfileObjectId(owner);

        const candidate: PeerProfileObject = {
          id: profileId,
          ownerAccountId: owner,
          handle,
          displayName,
          discoverability,
          deliveryMode: endpointUrl ? 'a2a_push' : 'inbox',
          federatedEndpointUrl: endpointUrl,
          federatedJwksUri: jwksUri,
          sharedCapabilities: sanitizeCapabilities(row.shared_capabilities),
          defaultDietaryPrefs: dietaryParsed.success ? dietaryParsed.data : {},
          defaultArea: areaParsed.success ? quantizeApproxArea(areaParsed.data) : null,
          createdAt,
          updatedAt,
        };
        const validated = peerProfileObjectSchema.safeParse(candidate);
        if (!validated.success) continue;

        const inserted = await db.query(
          `
          INSERT INTO ${s}.objects (projection, owner, type, id, revision, properties)
          VALUES ($1, $2, $3, $4, 1, $5::jsonb)
          ON CONFLICT (projection, owner, type, id) DO NOTHING
          `,
          [activeProj, owner, peerProfileType, profileId, JSON.stringify(validated.data)],
          tx,
        );
        migratedProfiles += inserted.rowCount ?? 0;
      }
    }

    // 2. Migrate legacy peer_connections -> pair_<hash> Organizations + PeerConnection objects + active invites.
    if (present.has('peer_connections')) {
      const connRows = await db.query<{ row: Record<string, unknown> }>(
        `SELECT to_jsonb(t) AS row FROM ${s}.peer_connections t`,
        [],
        tx,
      );
      for (const { row } of connRows.rows) {
        const statusRaw = typeof row.status === 'string' ? row.status : '';
        const ownerAInput = typeof row.owner_a === 'string' && row.owner_a.trim() ? row.owner_a.trim() : null;
        const ownerBInput = typeof row.owner_b === 'string' && row.owner_b.trim() ? row.owner_b.trim() : null;
        const scopes = sanitizeCapabilities(row.scopes);
        const createdAt = toIsoTimestamp(row.created_at, now);
        const updatedAt = toIsoTimestamp(row.updated_at ?? row.created_at, now);

        if (statusRaw === 'invite_open') {
          const inviteHash =
            typeof row.invite_code_hash === 'string' && row.invite_code_hash.trim()
              ? row.invite_code_hash.trim()
              : null;
          if (!ownerAInput || !inviteHash) continue;
          const expiresIso = toIsoTimestamp(
            row.invite_expires_at,
            new Date(now.getTime() + 72 * 3600_000),
          );
          if (Date.parse(expiresIso) <= now.getTime()) continue;
          const tokenId = typeof row.id === 'string' && uuidPattern.test(row.id) ? row.id.toLowerCase() : randomUUID();
          const inserted = await db.query(
            `
            INSERT INTO ${s}.peer_auth_tokens (
              id, token_type, token_hash, owner_account_id, scopes, expires_at, created_at
            )
            VALUES ($1, 'invite', $2, $3, $4::jsonb, $5::timestamptz, $6::timestamptz)
            ON CONFLICT (token_hash) DO NOTHING
            `,
            [tokenId, inviteHash, ownerAInput, JSON.stringify(scopes), expiresIso, createdAt],
            tx,
          );
          migratedInviteTokens += inserted.rowCount ?? 0;
          continue;
        }

        const parsedStatus = ontologyPeerConnectionStatusSchema.safeParse(statusRaw);
        if (!parsedStatus.success || !ownerAInput || !ownerBInput || ownerAInput === ownerBInput) continue;
        const [ownerA, ownerB] = ownerAInput < ownerBInput ? [ownerAInput, ownerBInput] : [ownerBInput, ownerAInput];
        const requesterAccountId =
          typeof row.requested_by === 'string' && (row.requested_by === ownerA || row.requested_by === ownerB)
            ? row.requested_by
            : ownerA;
        const targetAccountId = requesterAccountId === ownerA ? ownerB : ownerA;
        const orgId = pairOrgId(ownerA, ownerB);
        const orgOwner = `org:${orgId}`;
        const connId = typeof row.id === 'string' && uuidPattern.test(row.id) ? row.id.toLowerCase() : randomUUID();

        await db.query(
          `
          INSERT INTO ${s}.organizations (id, display_name, description, status, created_by, created_at, updated_at)
          VALUES ($1, $2, 'Bilateral consented Peer A2A collaboration Organization', 'active', $3, $4::timestamptz, $5::timestamptz)
          ON CONFLICT (id) DO NOTHING
          `,
          [orgId, `Peer Pair ${orgId.slice(0, 17)}`, requesterAccountId, createdAt, updatedAt],
          tx,
        );
        for (const memberOwner of [ownerA, ownerB]) {
          await db.query(
            `
            INSERT INTO ${s}.organization_members (organization_id, member_owner, role, added_by, created_at, updated_at)
            VALUES ($1, $2, 'admin', $3, $4::timestamptz, $5::timestamptz)
            ON CONFLICT (organization_id, member_owner) DO NOTHING
            `,
            [orgId, memberOwner, requesterAccountId, createdAt, updatedAt],
            tx,
          );
        }

        const connProps: PeerConnectionObject = {
          id: connId,
          title: `Peer pair ${orgId.slice(0, 17)}`,
          organizationId: orgId,
          ownerA,
          ownerB,
          requesterAccountId,
          targetAccountId,
          status: parsedStatus.data as OntologyPeerConnectionStatus,
          scopes,
          createdAt,
          updatedAt,
          respondedAt: parsedStatus.data === 'pending' ? null : updatedAt,
        };
        const validated = peerConnectionObjectSchema.safeParse(connProps);
        if (!validated.success) continue;

        const inserted = await db.query(
          `
          INSERT INTO ${s}.objects (projection, owner, type, id, revision, properties)
          VALUES ($1, $2, $3, $4, 1, $5::jsonb)
          ON CONFLICT (projection, owner, type, id) DO NOTHING
          `,
          [activeProj, orgOwner, peerConnectionType, connId, JSON.stringify(validated.data)],
          tx,
        );
        migratedConnections += inserted.rowCount ?? 0;
      }
    }

    // 3. Migrate legacy coordination_sessions & coordination_participants -> coord_<sessionId> Orgs + Objects + Links + Guest tokens.
    if (present.has('coordination_sessions')) {
      const sessionRows = await db.query<{ row: Record<string, unknown> }>(
        `SELECT to_jsonb(t) AS row FROM ${s}.coordination_sessions t`,
        [],
        tx,
      );
      const participantsByLegacySession = new Map<string, Array<Record<string, unknown>>>();
      if (present.has('coordination_participants')) {
        const partRows = await db.query<{ row: Record<string, unknown> }>(
          `SELECT to_jsonb(t) AS row FROM ${s}.coordination_participants t`,
          [],
          tx,
        );
        for (const { row } of partRows.rows) {
          const sid = typeof row.session_id === 'string' ? row.session_id : '';
          if (!sid) continue;
          const list = participantsByLegacySession.get(sid) ?? [];
          list.push(row);
          participantsByLegacySession.set(sid, list);
        }
      }

      for (const { row } of sessionRows.rows) {
        const rawSessionId = typeof row.id === 'string' ? row.id.trim() : '';
        const hostOwner = typeof row.host_owner === 'string' && row.host_owner.trim() ? row.host_owner.trim() : null;
        const parsedStatus = coordinationStatusSchema.safeParse(row.status);
        if (!rawSessionId || !hostOwner || !parsedStatus.success) continue;

        const sessionId = uuidPattern.test(rawSessionId) ? rawSessionId.toLowerCase() : randomUUID();
        const orgId = coordOrgId(sessionId);
        const orgOwner = `org:${orgId}`;
        const legacyParticipants = participantsByLegacySession.get(rawSessionId) ?? [];

        const createdAt = toIsoTimestamp(row.created_at, now);
        const updatedAt = toIsoTimestamp(row.updated_at ?? row.created_at, now);
        const expiresAt = toIsoTimestamp(row.expires_at, new Date(now.getTime() + 72 * 3600_000));
        const title =
          typeof row.title === 'string' && row.title.trim() ? row.title.trim().slice(0, 120) : 'Dinner Coordination';
        const city =
          typeof row.city === 'string' && row.city.trim() ? row.city.trim().slice(0, 80) : 'Shanghai';
        const durationMinutes =
          typeof row.duration_minutes === 'number' &&
          Number.isInteger(row.duration_minutes) &&
          row.duration_minutes >= 30 &&
          row.duration_minutes <= 360
            ? row.duration_minutes
            : 120;
        const currency =
          typeof row.currency === 'string' && row.currency.trim().length >= 3
            ? row.currency.trim().slice(0, 8)
            : 'CNY';

        const rawWindows = Array.isArray(row.candidate_windows) ? row.candidate_windows : [];
        const validWindows: FreeWindow[] = rawWindows
          .map((w) => freeWindowSchema.safeParse(w))
          .filter((r): r is { success: true; data: FreeWindow } => r.success)
          .map((r) => r.data)
          .slice(0, 14);
        const fallbackEnd = new Date(Math.max(Date.parse(expiresAt), Date.parse(createdAt) + durationMinutes * 60_000)).toISOString();
        const candidateWindows: FreeWindow[] =
          validWindows.length > 0 ? validWindows : [{ start: createdAt, end: fallbackEnd }];
        const starts = candidateWindows.map((w) => Date.parse(w.start));
        const ends = candidateWindows.map((w) => Date.parse(w.end));
        const windowStart = new Date(Math.min(...starts)).toISOString();
        const windowEnd = new Date(Math.max(...ends)).toISOString();

        const rawVenues = Array.isArray(row.venue_candidates) ? row.venue_candidates : [];
        const venueCandidates = rawVenues
          .map((v) => venueCandidateSchema.safeParse(v))
          .filter((r) => r.success)
          .map((r) => r.data)
          .slice(0, 25);

        const coordCount = legacyParticipants.filter((p) => {
          const area = approxAreaSchema.safeParse(p.approx_area);
          return p.status !== 'declined' && area.success && area.data.lat !== undefined && area.data.lng !== undefined;
        }).length;
        const sanitizedProposals = sanitizeMigratedProposals(row.proposals, coordCount);
        const confirmedDigest =
          typeof row.confirmed_terms_digest === 'string' && sha256Pattern.test(row.confirmed_terms_digest)
            ? row.confirmed_terms_digest
            : null;
        const confirmedIndex =
          typeof row.confirmed_proposal_index === 'number' &&
          Number.isInteger(row.confirmed_proposal_index) &&
          row.confirmed_proposal_index >= 0 &&
          row.confirmed_proposal_index <= 10
            ? row.confirmed_proposal_index
            : null;
        const fallbackDigest = digest({
          kind: 'coordination_session_init',
          sessionId,
          title,
          city,
          candidateWindows,
        });
        const firstProposalDigest =
          sanitizedProposals[0]?.termsDigest && sha256Pattern.test(sanitizedProposals[0].termsDigest)
            ? sanitizedProposals[0].termsDigest
            : null;
        const termsDigest = confirmedDigest ?? firstProposalDigest ?? fallbackDigest;
        const handoffsJson = sanitizeMigratedHandoffsJson(row.handoffs);

        const hasGuests =
          legacyParticipants.some(
            (p) => p.role === 'guest' || (!p.participant_owner && Boolean(p.guest_token_hash)),
          ) || (Array.isArray(row.guest_token_hashes) && row.guest_token_hashes.length > 0);

        const memberOwners = new Map<string, 'admin' | 'editor'>();
        memberOwners.set(hostOwner, 'admin');
        if (Array.isArray(row.participant_owners)) {
          for (const po of row.participant_owners) {
            if (typeof po === 'string' && po.trim() && !po.startsWith('org:') && !po.startsWith('shared:') && !memberOwners.has(po)) {
              memberOwners.set(po.trim(), 'editor');
            }
          }
        }
        for (const p of legacyParticipants) {
          if (typeof p.participant_owner === 'string' && p.participant_owner.trim() && !p.participant_owner.startsWith('org:') && !p.participant_owner.startsWith('shared:')) {
            if (!memberOwners.has(p.participant_owner.trim())) {
              memberOwners.set(p.participant_owner.trim(), 'editor');
            }
          }
        }
        memberOwners.set(PEER_SOLVER_ACTOR, 'editor');
        if (hasGuests) {
          memberOwners.set(PEER_GUEST_ACTOR, 'editor');
        }

        await db.query(
          `
          INSERT INTO ${s}.organizations (id, display_name, description, status, created_by, created_at, updated_at)
          VALUES ($1, $2, $3, 'active', $4, $5::timestamptz, $6::timestamptz)
          ON CONFLICT (id) DO NOTHING
          `,
          [orgId, title, `Peer A2A dinner coordination (${city})`, hostOwner, createdAt, updatedAt],
          tx,
        );
        for (const [memberOwner, role] of memberOwners) {
          await db.query(
            `
            INSERT INTO ${s}.organization_members (organization_id, member_owner, role, added_by, created_at, updated_at)
            VALUES ($1, $2, $3, $4, $5::timestamptz, $6::timestamptz)
            ON CONFLICT (organization_id, member_owner) DO NOTHING
            `,
            [orgId, memberOwner, role, hostOwner, createdAt, updatedAt],
            tx,
          );
        }

        const sessionProps: CoordinationSessionObject = {
          id: sessionId,
          title,
          organizationId: orgId,
          kind: 'dinner',
          organizerAccountId: hostOwner,
          status: parsedStatus.data,
          state: parsedStatus.data,
          commitmentState: coordinationStatusToCommitmentState(parsedStatus.data),
          city,
          durationMinutes,
          budgetMin: typeof row.budget_minor_min === 'number' ? Math.max(0, Math.trunc(row.budget_minor_min)) : null,
          budgetMax: typeof row.budget_minor_max === 'number' ? Math.max(0, Math.trunc(row.budget_minor_max)) : null,
          currency,
          windowStart,
          windowEnd,
          candidateWindows,
          venueCandidates,
          expiresAt,
          proposalsJson: JSON.stringify(sanitizedProposals),
          selectedProposalId: confirmedIndex !== null ? `proposal-${confirmedIndex}` : null,
          confirmedProposalIndex: confirmedIndex,
          confirmedTermsDigest: confirmedDigest,
          termsDigest,
          icsPayload: typeof row.ics_content === 'string' ? row.ics_content : null,
          handoffsJson,
          receipts:
            parsedStatus.data === 'confirmed' && confirmedDigest
              ? [
                  {
                    step: 'confirm',
                    merchantRef: sessionId,
                    termsDigest: confirmedDigest,
                    observedAt: updatedAt,
                    evidence: 'pa_reported',
                  },
                ]
              : [],
          createdAt,
          updatedAt,
        };
        const validatedSession = coordinationSessionObjectSchema.safeParse(sessionProps);
        if (!validatedSession.success) continue;

        const sessionInserted = await db.query(
          `
          INSERT INTO ${s}.objects (projection, owner, type, id, revision, properties)
          VALUES ($1, $2, $3, $4, 1, $5::jsonb)
          ON CONFLICT (projection, owner, type, id) DO NOTHING
          `,
          [activeProj, orgOwner, coordinationSessionType, sessionId, JSON.stringify(validatedSession.data)],
          tx,
        );
        migratedSessions += sessionInserted.rowCount ?? 0;

        // Confirm session exists in active projection before migrating participants or guest tokens.
        const sessionExistsRes = await db.query(
          `
          SELECT 1 FROM ${s}.objects
          WHERE projection = $1 AND owner = $2 AND type = $3 AND id = $4
          `,
          [activeProj, orgOwner, coordinationSessionType, sessionId],
          tx,
        );
        if ((sessionExistsRes.rowCount ?? 0) === 0) continue;

        for (const pRow of legacyParticipants) {
          const rawPartId = typeof pRow.id === 'string' ? pRow.id.trim() : '';
          const participantId = uuidPattern.test(rawPartId) ? rawPartId.toLowerCase() : randomUUID();
          const isGuest =
            pRow.role === 'guest' || (!pRow.participant_owner && Boolean(pRow.guest_token_hash));
          const role =
            pRow.role === 'host' ? 'organizer' : isGuest ? 'guest' : 'member';
          const participantOwner = isGuest
            ? `guest:${participantId}`
            : typeof pRow.participant_owner === 'string' && pRow.participant_owner.trim()
              ? pRow.participant_owner.trim()
              : role === 'organizer'
                ? hostOwner
                : `guest:${participantId}`;
          const displayName =
            typeof pRow.display_label === 'string' && pRow.display_label.trim()
              ? pRow.display_label.trim().slice(0, 80)
              : role === 'organizer'
                ? 'Host'
                : 'Guest';
          const handle = displayName.startsWith('@') ? displayName.slice(1, 41) : null;
          const parsedDelivery = deliveryModeSchema.safeParse(pRow.delivery_mode);
          const deliveryMode = parsedDelivery.success
            ? parsedDelivery.data
            : isGuest
              ? 'guest_link'
              : 'inbox';
          const parsedPush = pushStatusSchema.safeParse(pRow.push_status);
          const pushStatus = parsedPush.success ? parsedPush.data : 'not_applicable';
          const parsedRespStatus = participantStatusSchema.safeParse(pRow.status);
          const responseStatus = parsedRespStatus.success
            ? parsedRespStatus.data
            : role === 'organizer'
              ? 'responded'
              : 'invited';
          const rawFree = Array.isArray(pRow.free_windows) ? pRow.free_windows : null;
          const freeWindows = rawFree
            ? rawFree
                .map((w) => freeWindowSchema.safeParse(w))
                .filter((r): r is { success: true; data: FreeWindow } => r.success)
                .map((r) => r.data)
                .slice(0, 20)
            : null;
          const parsedDietary = dietaryPrefsSchema.safeParse(pRow.dietary_prefs);
          const parsedArea = approxAreaSchema.safeParse(pRow.approx_area);
          const approvedDigest =
            typeof pRow.approved_terms_digest === 'string' && sha256Pattern.test(pRow.approved_terms_digest)
              ? pRow.approved_terms_digest
              : null;
          const pCreatedAt = toIsoTimestamp(pRow.created_at, new Date(Date.parse(createdAt)));
          const pUpdatedAt = toIsoTimestamp(pRow.updated_at ?? pRow.created_at, new Date(Date.parse(updatedAt)));
          const respondedAt = pRow.responded_at ? toIsoTimestamp(pRow.responded_at, now) : null;
          const confirmedAt = pRow.confirmed_at ? toIsoTimestamp(pRow.confirmed_at, now) : null;

          const partProps: CoordinationParticipantObject = {
            id: participantId,
            sessionId,
            organizationId: orgId,
            participantOwner,
            displayName,
            handle,
            role,
            deliveryMode,
            pushStatus,
            responseStatus,
            freeWindows,
            dietaryPrefs: parsedDietary.success ? parsedDietary.data : null,
            approxArea: parsedArea.success ? quantizeApproxArea(parsedArea.data) : null,
            selectedProposalId:
              approvedDigest && confirmedIndex !== null ? `proposal-${confirmedIndex}` : null,
            approvedTermsDigest: approvedDigest,
            solverReadGroup: PEER_SOLVER_GROUP,
            guestWriteGroup: isGuest ? PEER_GUEST_GROUP : null,
            respondedAt,
            confirmedAt,
            createdAt: pCreatedAt,
            updatedAt: pUpdatedAt,
          };
          const validatedPart = coordinationParticipantObjectSchema.safeParse(partProps);
          if (!validatedPart.success) continue;

          const partInserted = await db.query(
            `
            INSERT INTO ${s}.objects (projection, owner, type, id, revision, properties)
            VALUES ($1, $2, $3, $4, 1, $5::jsonb)
            ON CONFLICT (projection, owner, type, id) DO NOTHING
            `,
            [activeProj, orgOwner, coordinationParticipantType, participantId, JSON.stringify(validatedPart.data)],
            tx,
          );
          migratedParticipants += partInserted.rowCount ?? 0;

          await db.query(
            `
            INSERT INTO ${s}.links (
              projection, owner, type, from_type, from_id, to_type, to_id, single_from, single_to
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, false, true)
            ON CONFLICT (projection, owner, type, from_type, from_id, to_type, to_id) DO NOTHING
            `,
            [
              activeProj,
              orgOwner,
              coordinationSessionParticipantsLink,
              coordinationSessionType,
              sessionId,
              coordinationParticipantType,
              participantId,
            ],
            tx,
          );

          // Migrate active guest token ONLY for sessions & participants confirmed present in active projection!
          const guestHash =
            typeof pRow.guest_token_hash === 'string' && pRow.guest_token_hash.trim()
              ? pRow.guest_token_hash.trim()
              : null;
          if (
            guestHash &&
            (parsedStatus.data === 'collecting' ||
              parsedStatus.data === 'proposed' ||
              parsedStatus.data === 'confirmed')
          ) {
            const tokenExpiresIso = toIsoTimestamp(pRow.guest_token_expires_at ?? row.expires_at, new Date(Date.parse(expiresAt)));
            if (Date.parse(tokenExpiresIso) > now.getTime()) {
              const tokInserted = await db.query(
                `
                INSERT INTO ${s}.peer_auth_tokens (
                  id, token_type, token_hash, session_id, org_id, participant_id, owner_account_id, expires_at, created_at
                )
                VALUES ($1, 'guest', $2, $3, $4, $5, $6, $7::timestamptz, $8::timestamptz)
                ON CONFLICT (token_hash) DO NOTHING
                `,
                [
                  randomUUID(),
                  guestHash,
                  sessionId,
                  orgId,
                  participantId,
                  hostOwner,
                  tokenExpiresIso,
                  pCreatedAt,
                ],
                tx,
              );
              migratedGuestTokens += tokInserted.rowCount ?? 0;
            }
          }
        }
      }
    }

    // 4. ONLY AFTER all data & active auth tokens are migrated cleanly, drop the 4 legacy tables
    //    and restore FORCE ROW LEVEL SECURITY on peer_auth_tokens before committing.
    await db.query(
      `
      DROP TABLE IF EXISTS
        ${s}.coordination_participants,
        ${s}.coordination_sessions,
        ${s}.peer_connections,
        ${s}.peer_profiles
      `,
      [],
      tx,
    );
    await db.query(`ALTER TABLE ${s}.peer_auth_tokens FORCE ROW LEVEL SECURITY`, [], tx);

    notifySecurityCacheInvalidated(db);
    return {
      retiredTables: [...present].sort(),
      migratedProfiles,
      migratedConnections,
      migratedSessions,
      migratedParticipants,
      migratedInviteTokens,
      migratedGuestTokens,
    };
  };

  return client ? run(client) : db.transaction(run);
}

/**
 * Verifies `peer_auth_tokens` has ENABLE + FORCE ROW LEVEL SECURITY + restrictive policies
 * AND that native Foundry PSP is installed for `CoordinationParticipant`.
 */
export async function assertPeerA2AIsolation(db: Database): Promise<void> {
  if (!db.ownerIsolation) return;
  const schemaName = db.schema.replace(/^"|"$/g, '').replaceAll('""', '"');
  for (const pool of [db.pool, db.queryPool]) {
    if (!pool) continue;
    const result = await pool.query<{ safe: boolean }>(
      `
      SELECT (
        SELECT count(*)
        FROM pg_class rel
        JOIN pg_namespace ns ON ns.oid = rel.relnamespace
        WHERE ns.nspname = $1
          AND rel.relname = ANY($2::text[])
          AND rel.relrowsecurity
          AND rel.relforcerowsecurity
          AND EXISTS (
            SELECT 1 FROM pg_policy p
            WHERE p.polrelid = rel.oid AND NOT p.polpermissive
          )
      ) = $3::int AS safe
      `,
      [schemaName, [...PEER_A2A_TABLES], PEER_A2A_TABLES.length],
    );
    if (!result.rows[0]?.safe) {
      throw new Error('Peer A2A coordination tables require ENABLE + FORCE ROW LEVEL SECURITY and restrictive policies');
    }

    const pspResult = await pool.query<{ policy: { properties?: Record<string, unknown> } }>(
      `
      SELECT policy
      FROM ${db.schema}.object_policies
      WHERE ontology = 'Eigos' AND type = $1
      `,
      [coordinationParticipantType],
    );
    const props = pspResult.rows[0]?.policy?.properties ?? {};
    if (!props.freeWindows || !props.dietaryPrefs || !props.approxArea) {
      throw new Error('Peer A2A CoordinationParticipant native Foundry PSP policy is missing');
    }
  }
}
