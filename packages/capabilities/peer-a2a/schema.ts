import type { Database, Sql } from '../../runtime/database.js';

export const PEER_A2A_TABLES = [
  'peer_profiles',
  'peer_connections',
  'coordination_sessions',
  'coordination_participants',
] as const;

const currentOwnerExpr = "nullif(pg_catalog.current_setting('eigos.owner', true), '')";
const inviteHashExpr = "nullif(pg_catalog.current_setting('eigos.peer_invite_hash', true), '')";
const lookupHandleExpr = "nullif(pg_catalog.current_setting('eigos.peer_lookup_handle', true), '')";
const guestHashExpr = "nullif(pg_catalog.current_setting('eigos.peer_guest_token_hash', true), '')";

/**
 * Creates the 4 Peer A2A coordination tables, indexes, and participant-scoped
 * PostgreSQL Row-Level Security policies (`ENABLE` + `FORCE ROW LEVEL SECURITY`).
 *
 * Must be invoked only from schema initialization / upgrade / VM role provisioning
 * (never lazily at request time).
 *
 * RLS policy dependency graph is strictly acyclic (depth 1):
 *   peer_connections           -> row-local only
 *   coordination_sessions      -> row-local only
 *   coordination_participants  -> coordination_sessions (1 hop)
 *   peer_profiles              -> peer_connections, coordination_sessions (1 hop)
 */
export async function ensurePeerA2ATables(db: Database, client?: Sql): Promise<void> {
  const s = db.schema;

  await db.query(
    `
    CREATE TABLE IF NOT EXISTS ${s}.peer_profiles (
      owner TEXT PRIMARY KEY,
      handle TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      discoverability TEXT NOT NULL DEFAULT 'contacts_only'
        CHECK (discoverability IN ('contacts_only', 'invite_link')),
      shared_capabilities JSONB NOT NULL DEFAULT '["dinner_planning","free_busy_exchange"]'::jsonb,
      a2a_endpoint_url TEXT,
      a2a_jwks_uri TEXT,
      default_dietary_prefs JSONB NOT NULL DEFAULT '{}'::jsonb,
      default_area JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS ${s}.peer_connections (
      id TEXT PRIMARY KEY,
      owner_a TEXT NOT NULL,
      owner_b TEXT,
      requested_by TEXT NOT NULL,
      status TEXT NOT NULL
        CHECK (status IN ('pending', 'accepted', 'declined', 'blocked', 'revoked', 'invite_open')),
      invite_code_hash TEXT UNIQUE,
      invite_expires_at TIMESTAMPTZ,
      scopes JSONB NOT NULL DEFAULT '["dinner_planning","free_busy_exchange"]'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT peer_connections_canonical_pair CHECK (owner_b IS NULL OR owner_a < owner_b),
      CONSTRAINT peer_connections_invite_b CHECK (
        (status = 'invite_open' AND owner_b IS NULL AND invite_code_hash IS NOT NULL)
        OR (status <> 'invite_open' AND owner_b IS NOT NULL)
      )
    );
    CREATE UNIQUE INDEX IF NOT EXISTS peer_connections_owner_pair_idx
      ON ${s}.peer_connections (owner_a, owner_b)
      WHERE owner_b IS NOT NULL;
    CREATE INDEX IF NOT EXISTS peer_connections_owner_a_idx
      ON ${s}.peer_connections (owner_a, status);
    CREATE INDEX IF NOT EXISTS peer_connections_owner_b_idx
      ON ${s}.peer_connections (owner_b, status)
      WHERE owner_b IS NOT NULL;

    CREATE TABLE IF NOT EXISTS ${s}.coordination_sessions (
      id TEXT PRIMARY KEY,
      host_owner TEXT NOT NULL,
      participant_owners TEXT[] NOT NULL DEFAULT '{}'::text[],
      guest_token_hashes TEXT[] NOT NULL DEFAULT '{}'::text[],
      kind TEXT NOT NULL CHECK (kind IN ('dinner')),
      title TEXT NOT NULL,
      city TEXT NOT NULL,
      duration_minutes INTEGER NOT NULL DEFAULT 120 CHECK (duration_minutes BETWEEN 30 AND 360),
      budget_minor_min INTEGER CHECK (budget_minor_min IS NULL OR budget_minor_min >= 0),
      budget_minor_max INTEGER CHECK (budget_minor_max IS NULL OR budget_minor_max >= 0),
      currency TEXT NOT NULL DEFAULT 'CNY',
      candidate_windows JSONB NOT NULL,
      venue_candidates JSONB NOT NULL DEFAULT '[]'::jsonb,
      status TEXT NOT NULL CHECK (status IN ('collecting', 'proposed', 'confirmed', 'canceled', 'expired')),
      proposals JSONB NOT NULL DEFAULT '[]'::jsonb,
      confirmed_proposal_index INTEGER,
      confirmed_terms_digest TEXT,
      ics_content TEXT,
      handoffs JSONB,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS coordination_sessions_host_idx
      ON ${s}.coordination_sessions (host_owner, status, created_at DESC);
    CREATE INDEX IF NOT EXISTS coordination_sessions_participants_gin_idx
      ON ${s}.coordination_sessions USING GIN (participant_owners);

    CREATE TABLE IF NOT EXISTS ${s}.coordination_participants (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES ${s}.coordination_sessions(id) ON DELETE CASCADE,
      participant_owner TEXT,
      guest_token_hash TEXT UNIQUE,
      guest_token_expires_at TIMESTAMPTZ,
      display_label TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('host', 'peer', 'guest')),
      delivery_mode TEXT NOT NULL CHECK (delivery_mode IN ('inbox', 'a2a_push', 'guest_link')),
      push_status TEXT CHECK (push_status IS NULL OR push_status IN ('not_applicable', 'delivered', 'fallback_inbox', 'failed')),
      status TEXT NOT NULL CHECK (status IN ('invited', 'responded', 'confirmed', 'declined')),
      free_windows JSONB,
      dietary_prefs JSONB,
      approx_area JSONB,
      approved_terms_digest TEXT,
      responded_at TIMESTAMPTZ,
      confirmed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS coordination_participants_session_owner_idx
      ON ${s}.coordination_participants (session_id, participant_owner)
      WHERE participant_owner IS NOT NULL;
    CREATE INDEX IF NOT EXISTS coordination_participants_owner_idx
      ON ${s}.coordination_participants (participant_owner, status)
      WHERE participant_owner IS NOT NULL;
    CREATE INDEX IF NOT EXISTS coordination_participants_session_idx
      ON ${s}.coordination_participants (session_id);
    `,
    [],
    client,
  );

  await installPeerA2ARlsPolicies(db, client);
}

/** Installs/refreshes participant-scoped RESTRICTIVE + PERMISSIVE RLS policies on all 4 Peer A2A tables. */
export async function installPeerA2ARlsPolicies(db: Database, client?: Sql): Promise<void> {
  const s = db.schema;

  await db.query(
    `
    -- 1. peer_profiles: own row full access; SELECT for consented peers, active co-participants, or exact handle request
    DROP POLICY IF EXISTS peer_profiles_rls_select ON ${s}.peer_profiles;
    DROP POLICY IF EXISTS peer_profiles_rls_insert ON ${s}.peer_profiles;
    DROP POLICY IF EXISTS peer_profiles_rls_update ON ${s}.peer_profiles;
    DROP POLICY IF EXISTS peer_profiles_rls_delete ON ${s}.peer_profiles;
    DROP POLICY IF EXISTS peer_profiles_rls_access ON ${s}.peer_profiles;

    CREATE POLICY peer_profiles_rls_select ON ${s}.peer_profiles AS RESTRICTIVE FOR SELECT
      USING (
        owner = ${currentOwnerExpr}
        OR (
          ${currentOwnerExpr} IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM ${s}.peer_connections c
            WHERE c.status = 'accepted'
              AND (
                (c.owner_a = ${currentOwnerExpr} AND c.owner_b = peer_profiles.owner)
                OR (c.owner_b = ${currentOwnerExpr} AND c.owner_a = peer_profiles.owner)
              )
          )
        )
        OR (
          ${currentOwnerExpr} IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM ${s}.coordination_sessions cs
            WHERE cs.status IN ('collecting', 'proposed', 'confirmed')
              AND (cs.host_owner = ${currentOwnerExpr} OR ${currentOwnerExpr} = ANY(cs.participant_owners))
              AND (cs.host_owner = peer_profiles.owner OR peer_profiles.owner = ANY(cs.participant_owners))
          )
        )
        OR (
          discoverability = 'contacts_only'
          AND ${currentOwnerExpr} IS NOT NULL
          AND handle = ${lookupHandleExpr}
        )
      );

    CREATE POLICY peer_profiles_rls_insert ON ${s}.peer_profiles AS RESTRICTIVE FOR INSERT
      WITH CHECK (owner = ${currentOwnerExpr});

    CREATE POLICY peer_profiles_rls_update ON ${s}.peer_profiles AS RESTRICTIVE FOR UPDATE
      USING (owner = ${currentOwnerExpr})
      WITH CHECK (owner = ${currentOwnerExpr});

    CREATE POLICY peer_profiles_rls_delete ON ${s}.peer_profiles AS RESTRICTIVE FOR DELETE
      USING (owner = ${currentOwnerExpr});

    CREATE POLICY peer_profiles_rls_access ON ${s}.peer_profiles
      USING (true) WITH CHECK (true);

    ALTER TABLE ${s}.peer_profiles ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ${s}.peer_profiles FORCE ROW LEVEL SECURITY;

    -- 2. peer_connections: strictly owner_a / owner_b, plus exact invite_code_hash redemption for open invites
    DROP POLICY IF EXISTS peer_connections_rls_select ON ${s}.peer_connections;
    DROP POLICY IF EXISTS peer_connections_rls_insert ON ${s}.peer_connections;
    DROP POLICY IF EXISTS peer_connections_rls_update ON ${s}.peer_connections;
    DROP POLICY IF EXISTS peer_connections_rls_delete ON ${s}.peer_connections;
    DROP POLICY IF EXISTS peer_connections_rls_access ON ${s}.peer_connections;

    CREATE POLICY peer_connections_rls_select ON ${s}.peer_connections AS RESTRICTIVE FOR SELECT
      USING (
        ${currentOwnerExpr} IS NOT NULL
        AND (
          owner_a = ${currentOwnerExpr}
          OR owner_b = ${currentOwnerExpr}
          OR (status = 'invite_open' AND invite_code_hash = ${inviteHashExpr})
        )
      );

    CREATE POLICY peer_connections_rls_insert ON ${s}.peer_connections AS RESTRICTIVE FOR INSERT
      WITH CHECK (
        ${currentOwnerExpr} IS NOT NULL
        AND requested_by = ${currentOwnerExpr}
        AND (owner_a = ${currentOwnerExpr} OR owner_b = ${currentOwnerExpr})
      );

    CREATE POLICY peer_connections_rls_update ON ${s}.peer_connections AS RESTRICTIVE FOR UPDATE
      USING (
        ${currentOwnerExpr} IS NOT NULL
        AND (
          owner_a = ${currentOwnerExpr}
          OR owner_b = ${currentOwnerExpr}
          OR (status = 'invite_open' AND invite_code_hash = ${inviteHashExpr})
        )
      )
      WITH CHECK (
        ${currentOwnerExpr} IS NOT NULL
        AND (owner_a = ${currentOwnerExpr} OR owner_b = ${currentOwnerExpr})
      );

    CREATE POLICY peer_connections_rls_delete ON ${s}.peer_connections AS RESTRICTIVE FOR DELETE
      USING (
        ${currentOwnerExpr} IS NOT NULL
        AND (
          owner_a = ${currentOwnerExpr}
          OR owner_b = ${currentOwnerExpr}
          OR (status = 'invite_open' AND invite_code_hash = ${inviteHashExpr})
        )
      );

    CREATE POLICY peer_connections_rls_access ON ${s}.peer_connections
      USING (true) WITH CHECK (true);

    ALTER TABLE ${s}.peer_connections ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ${s}.peer_connections FORCE ROW LEVEL SECURITY;

    -- 3. coordination_sessions: host, invited participants, or exact guest token hash (zero subqueries)
    DROP POLICY IF EXISTS coordination_sessions_rls_select ON ${s}.coordination_sessions;
    DROP POLICY IF EXISTS coordination_sessions_rls_insert ON ${s}.coordination_sessions;
    DROP POLICY IF EXISTS coordination_sessions_rls_update ON ${s}.coordination_sessions;
    DROP POLICY IF EXISTS coordination_sessions_rls_delete ON ${s}.coordination_sessions;
    DROP POLICY IF EXISTS coordination_sessions_rls_access ON ${s}.coordination_sessions;

    CREATE POLICY coordination_sessions_rls_select ON ${s}.coordination_sessions AS RESTRICTIVE FOR SELECT
      USING (
        (
          ${currentOwnerExpr} IS NOT NULL
          AND (host_owner = ${currentOwnerExpr} OR ${currentOwnerExpr} = ANY(participant_owners))
        )
        OR (
          ${guestHashExpr} IS NOT NULL
          AND ${guestHashExpr} = ANY(guest_token_hashes)
        )
      );

    CREATE POLICY coordination_sessions_rls_insert ON ${s}.coordination_sessions AS RESTRICTIVE FOR INSERT
      WITH CHECK (
        ${currentOwnerExpr} IS NOT NULL
        AND host_owner = ${currentOwnerExpr}
      );

    CREATE POLICY coordination_sessions_rls_update ON ${s}.coordination_sessions AS RESTRICTIVE FOR UPDATE
      USING (
        (
          ${currentOwnerExpr} IS NOT NULL
          AND (host_owner = ${currentOwnerExpr} OR ${currentOwnerExpr} = ANY(participant_owners))
        )
        OR (
          ${guestHashExpr} IS NOT NULL
          AND ${guestHashExpr} = ANY(guest_token_hashes)
        )
      )
      WITH CHECK (
        (
          ${currentOwnerExpr} IS NOT NULL
          AND (host_owner = ${currentOwnerExpr} OR ${currentOwnerExpr} = ANY(participant_owners))
        )
        OR (
          ${guestHashExpr} IS NOT NULL
          AND ${guestHashExpr} = ANY(guest_token_hashes)
        )
      );

    CREATE POLICY coordination_sessions_rls_delete ON ${s}.coordination_sessions AS RESTRICTIVE FOR DELETE
      USING (
        ${currentOwnerExpr} IS NOT NULL
        AND host_owner = ${currentOwnerExpr}
      );

    CREATE POLICY coordination_sessions_rls_access ON ${s}.coordination_sessions
      USING (true) WITH CHECK (true);

    ALTER TABLE ${s}.coordination_sessions ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ${s}.coordination_sessions FORCE ROW LEVEL SECURITY;

    -- 4. coordination_participants: scoped to visible session; INSERT host-only; UPDATE self/guest/host only
    DROP POLICY IF EXISTS coordination_participants_rls_select ON ${s}.coordination_participants;
    DROP POLICY IF EXISTS coordination_participants_rls_insert ON ${s}.coordination_participants;
    DROP POLICY IF EXISTS coordination_participants_rls_update ON ${s}.coordination_participants;
    DROP POLICY IF EXISTS coordination_participants_rls_delete ON ${s}.coordination_participants;
    DROP POLICY IF EXISTS coordination_participants_rls_access ON ${s}.coordination_participants;

    CREATE POLICY coordination_participants_rls_select ON ${s}.coordination_participants AS RESTRICTIVE FOR SELECT
      USING (
        EXISTS (
          SELECT 1 FROM ${s}.coordination_sessions cs
          WHERE cs.id = coordination_participants.session_id
        )
      );

    CREATE POLICY coordination_participants_rls_insert ON ${s}.coordination_participants AS RESTRICTIVE FOR INSERT
      WITH CHECK (
        ${currentOwnerExpr} IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM ${s}.coordination_sessions cs
          WHERE cs.id = coordination_participants.session_id
            AND cs.host_owner = ${currentOwnerExpr}
        )
      );

    CREATE POLICY coordination_participants_rls_update ON ${s}.coordination_participants AS RESTRICTIVE FOR UPDATE
      USING (
        (
          ${currentOwnerExpr} IS NOT NULL
          AND (
            participant_owner = ${currentOwnerExpr}
            OR EXISTS (
              SELECT 1 FROM ${s}.coordination_sessions cs
              WHERE cs.id = coordination_participants.session_id
                AND cs.host_owner = ${currentOwnerExpr}
            )
          )
        )
        OR (
          ${guestHashExpr} IS NOT NULL
          AND guest_token_hash = ${guestHashExpr}
        )
      )
      WITH CHECK (
        (
          ${currentOwnerExpr} IS NOT NULL
          AND (
            participant_owner = ${currentOwnerExpr}
            OR EXISTS (
              SELECT 1 FROM ${s}.coordination_sessions cs
              WHERE cs.id = coordination_participants.session_id
                AND cs.host_owner = ${currentOwnerExpr}
            )
          )
        )
        OR (
          ${guestHashExpr} IS NOT NULL
          AND guest_token_hash = ${guestHashExpr}
        )
      );

    CREATE POLICY coordination_participants_rls_delete ON ${s}.coordination_participants AS RESTRICTIVE FOR DELETE
      USING (
        ${currentOwnerExpr} IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM ${s}.coordination_sessions cs
          WHERE cs.id = coordination_participants.session_id
            AND cs.host_owner = ${currentOwnerExpr}
        )
      );

    CREATE POLICY coordination_participants_rls_access ON ${s}.coordination_participants
      USING (true) WITH CHECK (true);

    ALTER TABLE ${s}.coordination_participants ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ${s}.coordination_participants FORCE ROW LEVEL SECURITY;
    `,
    [],
    client,
  );
}

/** Verifies all 4 Peer A2A tables have ENABLE + FORCE ROW LEVEL SECURITY and restrictive policies installed. */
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
  }
}
