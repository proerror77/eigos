import {
  PEER_GUEST_ACTOR,
  PEER_GUEST_GROUP,
  PEER_SOLVER_ACTOR,
  PEER_SOLVER_GROUP,
  coordinationParticipantType,
  coordinationSessionStateLogType,
  coordinationSessionType,
  peerCoordinationActions,
  peerCoordinationFunctionNames,
} from '../../ontology/peer-a2a.js';
import type { Database, Sql } from '../../runtime/database.js';
import { notifySecurityCacheInvalidated, objectPolicySchema } from '../../runtime/security.js';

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
        AND m.role IN ('editor', 'admin')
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
          OR obj.properties->>'discoverability' = 'contacts_only'
          OR EXISTS (
            SELECT 1
            FROM ${s}.organizations org
            JOIN ${s}.organization_members m1 ON m1.organization_id = org.id AND m1.member_owner = caller
            JOIN ${s}.organization_members m2 ON m2.organization_id = org.id AND m2.member_owner = obj.owner
            WHERE org.status = 'active'
              AND org.id LIKE 'pair_%'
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
            WHERE org.status = 'active'
              AND (org.id LIKE 'pair_%' OR org.id LIKE 'coord_%')
          )
        );
    END $peer_fn$;

    GRANT EXECUTE ON FUNCTION ${s}.peer_handle_taken_by_other(text) TO PUBLIC;
    GRANT EXECUTE ON FUNCTION ${s}.peer_resolve_handle(text) TO PUBLIC;
    GRANT EXECUTE ON FUNCTION ${s}.peer_read_connected_profiles(text[]) TO PUBLIC;
    `,
    [],
    client,
  );
}

export interface LegacyPeerShadowRetirementResult {
  retiredTables: string[];
  migratedInviteTokens: number;
  migratedGuestTokens: number;
}

/**
 * Idempotently migrates any active hashed invite/guest secrets out of legacy shadow-SQL
 * Peer A2A tables (if present on an upgraded database) into `peer_auth_tokens`, then drops
 * the 4 retired shadow-SQL business tables cleanly.
 */
export async function retireLegacyPeerA2AShadowTables(
  db: Database,
  client?: Sql,
): Promise<LegacyPeerShadowRetirementResult> {
  const s = db.schema;
  const schemaName = s.replace(/^"|"$/g, '').replaceAll('""', '"');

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
    client,
  );
  const present = new Set(existingRes.rows.map((row) => row.relname));
  if (present.size === 0) {
    return { retiredTables: [], migratedInviteTokens: 0, migratedGuestTokens: 0 };
  }

  const uuidRegex = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
  let migratedInviteTokens = 0;
  let migratedGuestTokens = 0;

  if (present.has('peer_connections')) {
    await db.query(`ALTER TABLE ${s}.peer_connections NO FORCE ROW LEVEL SECURITY`, [], client);
    const res = await db.query(
      `
      INSERT INTO ${s}.peer_auth_tokens (
        id, token_type, token_hash, owner_account_id, scopes, expires_at, created_at
      )
      SELECT
        CASE WHEN c.id ~ '${uuidRegex}' THEN c.id::uuid ELSE pg_catalog.gen_random_uuid() END,
        'invite',
        c.invite_code_hash,
        c.owner_a,
        COALESCE(c.scopes, '["dinner_planning","free_busy_exchange"]'::jsonb),
        COALESCE(c.invite_expires_at, now() + interval '72 hours'),
        COALESCE(c.created_at, now())
      FROM ${s}.peer_connections c
      WHERE c.status = 'invite_open'
        AND c.invite_code_hash IS NOT NULL
        AND COALESCE(c.invite_expires_at, now() + interval '1 second') > now()
      ON CONFLICT (token_hash) DO NOTHING
      `,
      [],
      client,
    );
    migratedInviteTokens = res.rowCount ?? 0;
  }

  if (present.has('coordination_participants') && present.has('coordination_sessions')) {
    await db.query(
      `
      ALTER TABLE ${s}.coordination_participants NO FORCE ROW LEVEL SECURITY;
      ALTER TABLE ${s}.coordination_sessions NO FORCE ROW LEVEL SECURITY;
      `,
      [],
      client,
    );
    const res = await db.query(
      `
      INSERT INTO ${s}.peer_auth_tokens (
        id, token_type, token_hash, session_id, org_id, participant_id, owner_account_id, expires_at, created_at
      )
      SELECT
        pg_catalog.gen_random_uuid(),
        'guest',
        p.guest_token_hash,
        CASE WHEN p.session_id ~ '${uuidRegex}' THEN p.session_id::uuid ELSE NULL END,
        'coord_' || pg_catalog.lower(p.session_id),
        CASE WHEN p.id ~ '${uuidRegex}' THEN p.id::uuid ELSE NULL END,
        cs.host_owner,
        COALESCE(p.guest_token_expires_at, cs.expires_at, now() + interval '72 hours'),
        COALESCE(p.created_at, now())
      FROM ${s}.coordination_participants p
      JOIN ${s}.coordination_sessions cs ON cs.id = p.session_id
      WHERE p.guest_token_hash IS NOT NULL
        AND cs.status IN ('collecting', 'proposed', 'confirmed')
        AND COALESCE(p.guest_token_expires_at, cs.expires_at, now() + interval '1 second') > now()
      ON CONFLICT (token_hash) DO NOTHING
      `,
      [],
      client,
    );
    migratedGuestTokens = res.rowCount ?? 0;
  }

  await db.query(
    `
    DROP TABLE IF EXISTS
      ${s}.coordination_participants,
      ${s}.coordination_sessions,
      ${s}.peer_connections,
      ${s}.peer_profiles
    `,
    [],
    client,
  );

  return {
    retiredTables: [...present].sort(),
    migratedInviteTokens,
    migratedGuestTokens,
  };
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
