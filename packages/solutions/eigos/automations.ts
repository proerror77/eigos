import {
  PEER_SOLVER_ACTOR,
  coordinationSessionStateLogType,
  peerCoordinationActions,
} from '../../ontology/peer-a2a.js';
import { Access } from '../../runtime/access.js';
import type { Actions } from '../../runtime/actions.js';
import { Automation, initializeAutomation } from '../../runtime/automation.js';
import type { Database } from '../../runtime/database.js';
import { Metadata } from '../../runtime/metadata.js';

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
 */
export async function syncCoordinationSessionExpiryRuleForTransition(
  db: Database,
  organizationId: string,
  targetState: 'collecting' | 'proposed',
  expiresAt: string | Date,
  options?: { metadata?: Metadata; actions?: Actions; now?: Date; fallbackAccess?: Access },
): Promise<boolean> {
  const owner = `org:${organizationId}`;
  const ruleName = COORDINATION_SESSION_EXPIRY_RULE_NAMES[targetState];
  const existingRes = await db.query<{
    id: string;
    revision: number;
    enabled: boolean;
    body: { process?: { dwellSeconds?: number } };
  }>(
    `SELECT id, revision, enabled, body
     FROM ${db.schema}.object_rules
     WHERE owner = $1 AND ontology = 'Eigos' AND name = $2 AND enabled AND NOT (body ? 'machineryReview')
     LIMIT 1`,
    [owner, ruleName],
  );
  const prev = existingRes.rows[0];
  if (!prev) return false;

  const desiredDwell = computeRemainingExpiryDwellSeconds(expiresAt, options?.now);
  if (Number(prev.body?.process?.dwellSeconds ?? 0) === desiredDwell) {
    return false;
  }

  const metadata = options?.metadata ?? new Metadata(db);
  const automation = new Automation(db, metadata, options?.actions as Actions);
  const spec = buildCoordinationSessionExpiryRuleSpecs(desiredDwell).find(
    (s) => s.process.to === targetState,
  )!;

  const applyWithAccess = async (actorOwner: string, orgAccess: Access): Promise<boolean> =>
    db.withOwner(actorOwner, async () => {
      const model = await metadata.active('Eigos');
      await orgAccess.refresh();
      await automation.rule(orgAccess, model, {
        id: prev.id,
        revision: Number(prev.revision),
        enabled: true,
        name: spec.name,
        process: spec.process,
        effect: spec.effect,
      });
      return true;
    });

  // Prefer the dedicated least-privilege solver actor (member of every coord_<sessionId> org
  // with ExpireCoordinationSession + CoordinationSessionStateLog grants) so guest-triggered
  // transitions can re-anchor Automate expiry without granting guests ExpireCoordinationSession.
  try {
    const solverAccess = await db.withOwner(PEER_SOLVER_ACTOR, () =>
      Access.load(db, {
        owner: PEER_SOLVER_ACTOR,
        scopes: ['ontology:read', 'ontology:write'],
      }),
    );
    const solverOrgAccess = solverAccess.forOrganization(organizationId);
    return await applyWithAccess(PEER_SOLVER_ACTOR, solverOrgAccess);
  } catch {
    if (!options?.fallbackAccess) return false;
    try {
      const fallbackOrg = options.fallbackAccess.forOrganization(organizationId);
      return await applyWithAccess(options.fallbackAccess.actorOwner, fallbackOrg);
    } catch {
      return false;
    }
  }
}
