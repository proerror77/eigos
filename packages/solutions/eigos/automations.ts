import {
  coordinationSessionStateLogType,
  peerCoordinationActions,
} from '../../ontology/peer-a2a.js';
import type { Access } from '../../runtime/access.js';
import type { Actions } from '../../runtime/actions.js';
import { Automation, initializeAutomation } from '../../runtime/automation.js';
import type { Database } from '../../runtime/database.js';
import type { Metadata } from '../../runtime/metadata.js';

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
 * Builds deterministic Palantir Automate process dwell rule specs for
 * `CoordinationSessionStateLog` -> `ExpireCoordinationSession`.
 *
 * Clamped to Foundry's `processRuleSchema` dwell range (`1..2678400` seconds).
 */
export function buildCoordinationSessionExpiryRuleSpecs(
  dwellSeconds: number,
): readonly CoordinationSessionExpiryRuleSpec[] {
  const clamped = Math.max(1, Math.min(31 * 86400, Math.ceil(dwellSeconds)));
  return [
    {
      name: COORDINATION_SESSION_EXPIRY_RULE_NAMES.collecting,
      process: {
        type: coordinationSessionStateLogType,
        to: 'collecting',
        dwellSeconds: clamped,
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
        dwellSeconds: clamped,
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
  options?: { dwellSeconds?: number; ensureSchema?: boolean },
): Promise<EnsureCoordinationExpiryResult> {
  if (options?.ensureSchema) {
    await initializeAutomation(db);
  }
  const model = await metadata.active('Eigos');
  const orgAccess = access.forOrganization(organizationId);
  await orgAccess.refresh();
  const owner = orgAccess.principal.owner;
  const dwellSeconds = Math.max(1, Math.min(31 * 86400, Math.ceil(options?.dwellSeconds ?? 72 * 3600)));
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
