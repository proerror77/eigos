import { NotFound, PermissionDenied } from '../../core/identity.js';
import {
  PEER_SOLVER_ACTOR,
  coordinationSessionStateLogType,
  coordinationSessionType,
  peerCoordinationActions,
} from '../../ontology/peer-a2a.js';
import { Access } from '../../runtime/access.js';
import type { Actions } from '../../runtime/actions.js';
import { Automation, initializeAutomation } from '../../runtime/automation.js';
import type { Database, Sql } from '../../runtime/database.js';
import { Metadata } from '../../runtime/metadata.js';
import { Objects } from '../../runtime/objects.js';
import { lockEdits } from '../../runtime/scenario-store.js';

export const COORDINATION_SESSION_EXPIRY_RULE_NAMES = {
  collecting: 'Peer A2A 聚餐协调收集阶段超时自动过期',
  proposed: 'Peer A2A 聚餐协调提案确认超时自动过期',
} as const;

export interface CoordinationSessionExpiryRuleSpec {
  name: string;
  process: {
    type: typeof coordinationSessionStateLogType;
    to: 'collecting' | 'proposed';
    dwellSeconds: number;
  };
  effect: {
    action: typeof peerCoordinationActions.expireSession;
    input: {
      session: { object: true };
    };
  };
}

/**
 * Computes remaining Automate process dwell seconds strictly anchored to `expiresAt`,
 * adding a +1s cushion so Automate triggers never fail with sub-second clock-skew Conflicts
 * against `ExpireCoordinationSession`'s `now >= expiresAt` guard.
 */
export function computeRemainingExpiryDwellSeconds(
  expiresAt: string | Date,
  now: Date = new Date(),
): number {
  const targetMs = typeof expiresAt === 'string' ? Date.parse(expiresAt) : expiresAt.getTime();
  if (!Number.isFinite(targetMs)) return 1;
  const remainingSeconds = Math.max(1, Math.ceil((targetMs - now.getTime()) / 1000));
  return Math.max(1, Math.min(31 * 86400, remainingSeconds + 1));
}

/**
 * Builds deterministic Palantir Automate process dwell rule specs for
 * `CoordinationSessionStateLog` -> `ExpireCoordinationSession`.
 *
 * Clamped to Foundry's `processRuleSchema` dwell range (`1..2678400` seconds).
 */
export function buildCoordinationSessionExpiryRuleSpecs(
  dwellSeconds: number,
  options?: { collectingDwellSeconds?: number; proposedDwellSeconds?: number },
): readonly CoordinationSessionExpiryRuleSpec[] {
  const clamp = (seconds: number) => Math.max(1, Math.min(31 * 86400, Math.ceil(seconds)));
  const collectingDwell = clamp(options?.collectingDwellSeconds ?? dwellSeconds);
  const proposedDwell = clamp(options?.proposedDwellSeconds ?? dwellSeconds);
  return [
    {
      name: COORDINATION_SESSION_EXPIRY_RULE_NAMES.collecting,
      process: {
        type: coordinationSessionStateLogType,
        to: 'collecting',
        dwellSeconds: collectingDwell,
      },
      effect: {
        action: peerCoordinationActions.expireSession,
        input: { session: { object: true } },
      },
    },
    {
      name: COORDINATION_SESSION_EXPIRY_RULE_NAMES.proposed,
      process: {
        type: coordinationSessionStateLogType,
        to: 'proposed',
        dwellSeconds: proposedDwell,
      },
      effect: {
        action: peerCoordinationActions.expireSession,
        input: { session: { object: true } },
      },
    },
  ];
}

export interface EnsureCoordinationExpiryResult {
  owner: string;
  release: string;
  dwellSeconds: number;
  rules: Array<{ id: string; name: string; revision: number }>;
}

/**
 * Idempotently ensures the Palantir Automate expiry SLA rules exist for a
 * `CoordinationSession` collaboration Organization (`org:coord_<sessionId>`).
 *
 * Call this right AFTER `Organizations.create` and BEFORE applying
 * `ProposeDinnerCoordination` so the rule's process cursor begins before the
 * initial `null -> collecting` transition.
 */
export async function ensureCoordinationSessionExpiryRules(
  db: Database,
  metadata: Metadata,
  actions: Actions,
  access: Access,
  organizationId: string,
  options?: {
    dwellSeconds?: number;
    expiresAt?: string | Date;
    now?: Date;
    ensureSchema?: boolean;
  },
): Promise<EnsureCoordinationExpiryResult> {
  if (options?.ensureSchema) {
    await initializeAutomation(db);
  }
  const model = await metadata.active('Eigos');
  const orgAccess = access.forOrganization(organizationId);
  await orgAccess.refresh();
  const owner = orgAccess.principal.owner;
  const dwellSeconds =
    options?.expiresAt !== undefined
      ? computeRemainingExpiryDwellSeconds(options.expiresAt, options.now)
      : Math.max(1, Math.min(31 * 86400, Math.ceil(options?.dwellSeconds ?? 72 * 3600 + 1)));
  const automation = new Automation(db, metadata, actions);

  const existingRows = await db.query<{
    id: string;
    name: string;
    revision: number;
    enabled: boolean;
    body: { process?: { dwellSeconds?: number } };
  }>(
    `SELECT id, name, revision, enabled, body
     FROM ${db.schema}.object_rules
     WHERE owner = $1 AND ontology = $2 AND NOT (body ? 'machineryReview')`,
    [owner, model.document.id],
  );
  const existingByName = new Map(existingRows.rows.map(row => [row.name, row]));

  const specs = buildCoordinationSessionExpiryRuleSpecs(dwellSeconds);
  const rules: Array<{ id: string; name: string; revision: number }> = [];

  for (const spec of specs) {
    const prev = existingByName.get(spec.name);
    if (
      prev &&
      prev.enabled &&
      Number(prev.body?.process?.dwellSeconds ?? 0) === spec.process.dwellSeconds
    ) {
      rules.push({ id: prev.id, name: prev.name, revision: Number(prev.revision) });
      continue;
    }
    const saved = await automation.rule(orgAccess, model, {
      ...(prev ? { id: prev.id, revision: Number(prev.revision) } : {}),
      enabled: true,
      name: spec.name,
      process: spec.process,
      effect: spec.effect,
    });
    rules.push({ id: saved.id, name: saved.name, revision: saved.revision });
  }

  return {
    owner,
    release: model.release,
    dwellSeconds,
    rules,
  };
}

/**
 * Re-anchors ONLY the target state's Automate expiry rule (`collecting` or `proposed`) to
 * the remaining seconds before `session.expiresAt` right BEFORE a real state transition
 * (`collecting -> proposed` or `proposed -> collecting`), preventing full-dwell drift or
 * infinite expiry extension while leaving unaffected pending runs untouched.
 *
 * Concurrency safety (`New P2-1`): executes inside a single transaction taking
 * `object_rules FOR UPDATE` -> `lockEdits(orgOwner)` (matching `Automation.verifyProcessTrigger`'s
 * exact Rule-then-Owner lock order for zero deadlock risk) and re-verifies the live
 * `CoordinationSession` status/revision before mutating `object_rules`. If a concurrent writer
 * already transitioned the session into `targetState` (or terminated it), this returns `false`
 * without bumping rule `revision` or advancing `process_commit` past the winning transition.
 */
export async function syncCoordinationSessionExpiryRuleForTransition(
  db: Database,
  organizationId: string,
  targetState: 'collecting' | 'proposed',
  expiresAt: string | Date,
  options?: {
    metadata?: Metadata;
    actions?: Actions;
    now?: Date;
    fallbackAccess?: Access;
    sessionId?: string;
    expectedFromState?: 'collecting' | 'proposed';
    expectedSessionRevision?: number;
  },
): Promise<boolean> {
  const owner = `org:${organizationId}`;
  const ruleName = COORDINATION_SESSION_EXPIRY_RULE_NAMES[targetState];
  const metadata = options?.metadata ?? new Metadata(db);
  const automation = new Automation(db, metadata, options?.actions as Actions);
  const effectiveSessionId =
    options?.sessionId ??
    (organizationId.startsWith('coord_') ? organizationId.slice('coord_'.length) : undefined);

  const applyWithAccess = async (
    actorOwner: string,
    loadOrgAccess: (client: Sql) => Promise<Access>,
  ): Promise<boolean> =>
    db.withOwner(actorOwner, () =>
      db.transaction(async (client) => {
        // Acquire Rule Row Lock BEFORE Owner Edit Lock (same order as Automation.verifyProcessTrigger).
        const existingRes = await db.query<{
          id: string;
          revision: number;
          enabled: boolean;
          body: { process?: { dwellSeconds?: number } };
        }>(
          `SELECT id, revision, enabled, body
           FROM ${db.schema}.object_rules
           WHERE owner = $1 AND ontology = 'Eigos' AND name = $2 AND enabled AND NOT (body ? 'machineryReview')
           LIMIT 1
           FOR UPDATE`,
          [owner, ruleName],
          client,
        );
        const prev = existingRes.rows[0];
        if (!prev) return false;

        const model = await metadata.active('Eigos', client);
        const orgAccess = await loadOrgAccess(client);
        await orgAccess.refresh(client);

        // Serialize against concurrent CoordinationSession commits so processStart() cannot jump
        // over a transition that already committed into targetState.
        await lockEdits(db, model, owner, client);

        let liveExpiresAt: string | Date = expiresAt;
        if (effectiveSessionId) {
          const graph = new Objects(db, model, orgAccess, client);
          const liveSessionObj = await graph
            .read({ type: coordinationSessionType, id: effectiveSessionId })
            .catch((error) => {
              if (error instanceof NotFound) return undefined;
              throw error;
            });
          if (!liveSessionObj) return false;
          const liveStatus = String(liveSessionObj.properties.status ?? '');
          if (
            liveStatus === targetState ||
            liveStatus === 'confirmed' ||
            liveStatus === 'canceled' ||
            liveStatus === 'expired'
          ) {
            return false;
          }
          if (options?.expectedFromState && liveStatus !== options.expectedFromState) {
            return false;
          }
          if (
            options?.expectedSessionRevision !== undefined &&
            liveSessionObj.revision !== options.expectedSessionRevision
          ) {
            return false;
          }
          if (typeof liveSessionObj.properties.expiresAt === 'string') {
            liveExpiresAt = liveSessionObj.properties.expiresAt;
          }
        }

        const effectiveNow = options?.now ?? new Date();
        const liveExpiresMs = typeof liveExpiresAt === 'string' ? Date.parse(liveExpiresAt) : liveExpiresAt.getTime();
        if (Number.isFinite(liveExpiresMs) && liveExpiresMs <= effectiveNow.getTime()) {
          return false;
        }
        const desiredDwell = computeRemainingExpiryDwellSeconds(liveExpiresAt, effectiveNow);
        if (Number(prev.body?.process?.dwellSeconds ?? 0) === desiredDwell) {
          return false;
        }

        const spec = buildCoordinationSessionExpiryRuleSpecs(desiredDwell).find(
          (s) => s.process.to === targetState,
        )!;

        await automation.rule(
          orgAccess,
          model,
          {
            id: prev.id,
            revision: Number(prev.revision),
            enabled: true,
            name: spec.name,
            process: spec.process,
            effect: spec.effect,
          },
          client,
        );
        return true;
      }),
    );

  // Prefer the dedicated least-privilege solver actor (member of every coord_<sessionId> org
  // with ExpireCoordinationSession + CoordinationSessionStateLog grants) so guest-triggered
  // transitions can re-anchor Automate expiry without granting guests ExpireCoordinationSession.
  try {
    return await applyWithAccess(PEER_SOLVER_ACTOR, async (client) => {
      const solverAccess = await Access.load(
        db,
        {
          owner: PEER_SOLVER_ACTOR,
          scopes: ['ontology:read', 'ontology:write'],
        },
        client,
      );
      return solverAccess.forOrganization(organizationId);
    });
  } catch (solverErr) {
    if (!options?.fallbackAccess || !(solverErr instanceof PermissionDenied)) {
      console.warn(
        JSON.stringify({
          event: 'peer_expiry_rule_sync_failed',
          organizationId,
          targetState,
          actor: 'solver',
          errorName: solverErr instanceof Error ? solverErr.name : 'UnknownError',
          message: solverErr instanceof Error ? solverErr.message : String(solverErr),
        }),
      );
      return false;
    }
    try {
      return await applyWithAccess(options.fallbackAccess.actorOwner, async () =>
        options.fallbackAccess!.forOrganization(organizationId),
      );
    } catch (fallbackErr) {
      console.warn(
        JSON.stringify({
          event: 'peer_expiry_rule_sync_failed',
          organizationId,
          targetState,
          actor: 'fallback',
          errorName: fallbackErr instanceof Error ? fallbackErr.name : 'UnknownError',
          message: fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr),
        }),
      );
      return false;
    }
  }
}
