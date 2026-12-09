import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { selectedInstallation } from '../apps/installation.js';
import { ensureAccountProviderCredentialsTable } from '../packages/capabilities/didi/account-credentials.js';
import { ensurePeerA2ATables } from '../packages/capabilities/peer-a2a/schema.js';
import { Access } from '../packages/runtime/access.js';
import { Database } from '../packages/runtime/database.js';
import type { ProjectionTransform } from '../packages/runtime/metadata.js';
import { openInstallation } from '../packages/runtime/open-installation.js';
import { manageInstallation } from './manage-installation.js';
import { assertOntologyGovernance } from './ontology-governance.js';

const EIGOS_ADMIN_COMMANDS = [
  'invite',
  'account',
  'enable-pgvector',
  'provision-public-places',
  'provision-automations',
  'provision-scenario-evaluations',
  'replay-check',
  'archive-logs',
  'audit',
  'permissions',
] as const;

const args = process.argv.slice(2);
if (process.env.EIGOS_SOLUTION_MANIFEST === undefined &&
    (EIGOS_ADMIN_COMMANDS as readonly string[]).includes(args[0] ?? '')) {
  await import('./eigos-administration.js');
} else if (args[0] === 'rollback') {
  const targetRelease = args[1];
  if (!targetRelease) throw new Error('Provide the retired release digest to roll back to');
  const installation = await selectedInstallation();
  const { db, metadata } = openInstallation(installation);
  const publisher = { owner: process.env.EIGOS_PUBLISHER_SUBJECT ?? 'deployment', scopes: [] };
  try {
    const access = await Access.load(db, publisher);
    const bindings = installation.assemble(db);
    let transform: ProjectionTransform | undefined;
    if (args[2]) {
      if (!isAbsolute(args[2])) throw new Error('Use an absolute source transformation module path');
      const module = await import(pathToFileURL(args[2]).href);
      if (typeof module.project !== 'function') throw new Error('Transformation module must export project(ref, properties)');
      transform = module.project as ProjectionTransform;
    }
    if ((await metadata.get(targetRelease)).document.id !== installation.model.document.id) {
      throw new Error('Select a release from this installation');
    }
    const published = await metadata.rollback(targetRelease, bindings, access, transform ? { transform } : undefined);
    await installation.afterActivation?.(db, published);
    console.log(JSON.stringify({
      release: published.release,
      definition: published.digest,
      projection: published.projection,
      runtime: published.runtimeId,
      rolledBackTo: targetRelease,
    }));
  } finally {
    await db.close();
  }
} else {
  const installation = await selectedInstallation();
  if (args[0] === 'check' && installation.model.document.id === 'Eigos') {
    assertOntologyGovernance(installation.model.document, installation.model);
  }
  if (args[0] === 'enable-owner-isolation' && installation.model.document.id === 'Eigos') {
    const adminUrl = process.env.ADMIN_DATABASE_URL ?? process.env.EIGOS_ADMIN_DATABASE_URL ?? process.env.DATABASE_URL;
    if (adminUrl) {
      const adminDb = new Database(adminUrl, process.env.EIGOS_PG_SCHEMA, undefined, undefined, false);
      try {
        await ensureAccountProviderCredentialsTable(adminDb);
        await ensurePeerA2ATables(adminDb);
      } finally {
        await adminDb.close();
      }
    }
  }
  await manageInstallation(installation, args);
  if (args[0] === 'initialize' && installation.model.document.id === 'Eigos') {
    const adminUrl = process.env.ADMIN_DATABASE_URL ?? process.env.EIGOS_ADMIN_DATABASE_URL ?? process.env.DATABASE_URL;
    if (adminUrl) {
      const adminDb = new Database(adminUrl, process.env.EIGOS_PG_SCHEMA, undefined, undefined, false);
      try {
        await ensureAccountProviderCredentialsTable(adminDb);
        await ensurePeerA2ATables(adminDb);
      } finally {
        await adminDb.close();
      }
    }
  }
}
