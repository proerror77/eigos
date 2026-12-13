import { backfillScheduleReservations } from '../../capabilities/scheduling/reservation-upgrade.js';
import { upgradeDiningReservations } from '../../capabilities/dining/reservations.js';
import {
  ensureAccountProviderCredentialsTable,
  registerAccountCredentialsOwnerIsolation,
} from '../../capabilities/didi/account-credentials.js';
import {
  assertPeerA2AIsolation,
  ensurePeerA2ATables,
  retireLegacyPeerA2AShadowTables,
} from '../../capabilities/peer-a2a/schema.js';
import { businessDefinition } from './definition.js';
import { multiLegTripAccountResources } from '../../ontology/multi-leg-trip.js';
import {
  coordinationParticipantType,
  coordinationSessionType,
  operatorOnlyPeerCoordinationFunctions,
  peerConnectionType,
  peerCoordinationAccountResources,
  peerProfileType,
} from '../../ontology/peer-a2a.js';
import { Ontology } from '../../ontology/model.js';
import { configuredCapabilities } from '../../capabilities/index.js';
import { connectionConfigSchema } from '../../core/config.js';
import { foundryEnv } from '../../core/env-compat.js';
import { HarnessAgent } from '../../runtime/harness.js';
import { loadExtensions } from '../../runtime/extensions.js';
import { businessGrants, syncAccountGrantsAfterActivation } from '../../runtime/access.js';
import { accountActionsGroup, accountGroup } from '../../runtime/accounts.js';
import type { Database } from '../../runtime/database.js';
import type { Installation } from '../../runtime/installation.js';
import { openInstallation } from '../../runtime/open-installation.js';

registerAccountCredentialsOwnerIsolation();

/** Fail-closed startup verification for EIGOS solution tables outside Foundry's core RLS inventory. */
export async function assertEigosStartupIsolation(db: Database): Promise<void> {
  if (!db.ownerIsolation) return;
  await assertPeerA2AIsolation(db);
}

/** Verifies EIGOS-specific PostgreSQL RLS invariants before Gateway, Worker, or Indexer begins serving. */
export async function verifyEigosStartupIsolation(installation: Installation): Promise<void> {
  if (installation.model.document.id !== 'Eigos') return;
  if (foundryEnv('ENFORCE_OWNER_RLS') !== 'true') return;
  const { db } = openInstallation(installation);
  try {
    await assertEigosStartupIsolation(db);
  } finally {
    await db.close();
  }
}

export async function syncMultiLegTripAccountGrants(db: Database, activated: Ontology): Promise<void> {
  if (activated.document.id !== 'Eigos') return;
  const grants = businessGrants(activated).filter(grant => multiLegTripAccountResources.has(grant.resource));
  if (!grants.length) return;
  await db.query(
    `INSERT INTO ${db.schema}.resource_grants(subject,resource,permission)
     SELECT $1,resource,permission FROM jsonb_to_recordset($2::jsonb) AS g(resource text,permission text)
     ON CONFLICT DO NOTHING`,
    ['group:' + accountActionsGroup, JSON.stringify(grants)],
  );
  const excludedFunctionResources = [...operatorOnlyPeerCoordinationFunctions].map(
    (name) => `Eigos/function/${name}`,
  );
  if (excludedFunctionResources.length > 0) {
    await db.query(
      `DELETE FROM ${db.schema}.resource_grants
       WHERE subject = $1 AND resource = ANY($2::text[])`,
      ['group:' + accountActionsGroup, excludedFunctionResources],
    );
  }
}

export async function syncPeerCoordinationAccountGrants(db: Database, activated: Ontology): Promise<void> {
  if (activated.document.id !== 'Eigos') return;
  const grants = businessGrants(activated).filter(grant => peerCoordinationAccountResources.has(grant.resource));
  if (!grants.length) return;
  await db.query(
    `INSERT INTO ${db.schema}.resource_grants(subject,resource,permission)
     VALUES ($1, 'Eigos', 'view_definition')
     ON CONFLICT DO NOTHING`,
    ['group:' + accountGroup],
  );
  await db.query(
    `INSERT INTO ${db.schema}.resource_grants(subject,resource,permission)
     SELECT $1,resource,permission FROM jsonb_to_recordset($2::jsonb) AS g(resource text,permission text)
     ON CONFLICT DO NOTHING`,
    ['group:' + accountActionsGroup, JSON.stringify(grants)],
  );
  const excludedFunctionResources = [...operatorOnlyPeerCoordinationFunctions].map(
    (name) => `Eigos/function/${name}`,
  );
  if (excludedFunctionResources.length > 0) {
    await db.query(
      `DELETE FROM ${db.schema}.resource_grants
       WHERE subject = $1 AND resource = ANY($2::text[])`,
      ['group:' + accountActionsGroup, excludedFunctionResources],
    );
  }
}

async function syncEigosAccountGrantsAfterActivation(db: Database, activated: Ontology): Promise<void> {
  await syncAccountGrantsAfterActivation(db, activated);
  await syncMultiLegTripAccountGrants(db, activated);
  await syncPeerCoordinationAccountGrants(db, activated);
  if (
    activated.document.id === 'Eigos' &&
    activated.objects.has(peerProfileType) &&
    activated.objects.has(peerConnectionType) &&
    activated.objects.has(coordinationSessionType) &&
    activated.objects.has(coordinationParticipantType)
  ) {
    await ensurePeerA2ATables(db);
    await retireLegacyPeerA2AShadowTables(db);
  }
}

export async function eigosInstallation(): Promise<Installation> {
  registerAccountCredentialsOwnerIsolation();
  const config = connectionConfigSchema.parse(process.env);
  const extensions = await loadExtensions(process.env.EIGOS_EXTENSION_MODULE);
  return {
    model: new Ontology(businessDefinition), afterActivation: syncEigosAccountGrantsAfterActivation, runtimeId: core => core,
    async upgradeData(db,model) {
      await ensureAccountProviderCredentialsTable(db);
      await ensurePeerA2ATables(db);
      await backfillScheduleReservations(db,model.document.id);
      await upgradeDiningReservations(db,model.document.id);
    },
    assemble: db => configuredCapabilities(db, config, extensions),
    driver() {
      const binary = process.env.EIGOS_HARNESS_BIN, credentialFile = process.env.EIGOS_HARNESS_CREDENTIAL_FILE;
      if (!binary || !credentialFile) throw new Error('Worker requires its cloud model runtime and credential file');
      return new HarnessAgent({ binary, credentialFile, model: process.env.EIGOS_HARNESS_MODEL ?? 'gpt-6.1-sol',
        reasoningEffort: process.env.EIGOS_HARNESS_REASONING_EFFORT ?? 'low' });
    },
  };
}
