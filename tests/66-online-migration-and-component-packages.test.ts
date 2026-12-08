import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Ontology } from '../packages/ontology/model.js';
import { Access, setGrants } from '../packages/runtime/access.js';
import {
  ComponentPackageApplier,
  createOverlayPackageManifest,
  listAppliedComponentPackages,
} from '../packages/runtime/component-packages.js';
import { Database } from '../packages/runtime/database.js';
import { Metadata } from '../packages/runtime/metadata.js';
import {
  assessReleaseMigrationMode,
  listAppliedSchemaMigrations,
} from '../packages/runtime/online-migration.js';
import { installOwnerIsolation } from '../packages/runtime/owner-isolation.js';
import { upgradePublicationStorage } from '../packages/runtime/upgrade.js';
import { ensureAccountProviderCredentialsTable } from '../packages/capabilities/didi/account-credentials.js';
import { businessDefinition } from '../packages/solutions/eigos/definition.js';
import { eigosInstallation } from '../packages/solutions/eigos/installation.js';
import { grantVmRuntime } from '../packages/solutions/eigos/vm-role.js';

const baseDbUrl = process.env.EIGOS_TEST_DATABASE_URL!;

test('EIGOS online zero-downtime migration: live Eigos Ontology concurrent lock safety, release mode auto-assessment, and runtime least-privilege read access to migration/component ledgers', async t => {
  const schema = 'eigos_online_' + randomUUID().replaceAll('-', '').slice(0, 14);
  const role = 'eigos_rt_' + randomUUID().replaceAll('-', '').slice(0, 12);
  const db = new Database(baseDbUrl, schema);
  t.after(async () => {
    await db.query(`REVOKE ALL ON ALL TABLES IN SCHEMA "${schema}" FROM "${role}"`).catch(() => {});
    await db.query(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA "${schema}" FROM "${role}"`).catch(() => {});
    await db.query(`REVOKE ALL ON SCHEMA "${schema}" FROM "${role}"`).catch(() => {});
    await db.query(`DROP ROLE IF EXISTS "${role}"`).catch(() => {});
    await db.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
    await db.close();
  });

  await db.query(`CREATE SCHEMA "${schema}"`);
  await db.initialize();
  await ensureAccountProviderCredentialsTable(db);

  const installation = await eigosInstallation();
  const metadata = new Metadata(db, installation.model.document.id);
  const bindings = installation.assemble(db);
  await setGrants(db, 'deployment', [{ resource: 'Eigos', permission: 'manage_definition' }]);
  const access = await Access.load(db, { owner: 'deployment', scopes: [] });
  const v1 = await metadata.publish(businessDefinition, bindings, access);
  const initialRls = await installOwnerIsolation(db);
  assert.ok(initialRls.tables.includes('account_provider_credentials'));

  // Verify release mode auto-assessment on live Eigos businessDefinition
  const additiveDoc = structuredClone(businessDefinition);
  additiveDoc.version = `${businessDefinition.version}-online-test`;
  additiveDoc.objectTypes[0]!.properties.optionalOnlineProbe = {
    description: 'Additive optional field for online migration verification',
    schema: { type: 'string' },
    required: false,
  };
  const onlineAssessment = assessReleaseMigrationMode({
    baseline: new Ontology(businessDefinition),
    candidate: new Ontology(additiveDoc),
  });
  assert.equal(onlineAssessment.mode, 'online');
  assert.equal(onlineAssessment.reversible, true);

  const breakingDoc = structuredClone(businessDefinition);
  breakingDoc.version = `${businessDefinition.version}-breaking-test`;
  const targetObj = breakingDoc.objectTypes[0]!;
  targetObj.properties.requiredBreakingField = {
    description: 'New required property forces maintenance migration',
    schema: { type: 'string' },
    required: true,
  };
  for (const ds of breakingDoc.dataSources) {
    if (ds.objectType === targetObj.apiName) {
      ds.properties.requiredBreakingField = 'required_breaking_field';
    }
  }
  const breakingAssessment = assessReleaseMigrationMode({
    baseline: new Ontology(businessDefinition),
    candidate: new Ontology(breakingDoc),
  });
  assert.equal(breakingAssessment.mode, 'maintenance');
  assert.equal(breakingAssessment.reversible, false);

  // Open concurrent ROW EXCLUSIVE transaction on objects while online storage upgrade + online RLS + online publish run!
  const writer = await db.pool.connect();
  try {
    await writer.query('BEGIN');
    await writer.query(
      `INSERT INTO "${schema}".objects (projection, owner, type, id, revision, properties)
       VALUES ($1, 'user:live-writer', 'Traveler', 'trav-online-1', 1, '{"id":"trav-online-1","name":"Live"}'::jsonb)`,
      [v1.projection],
    );

    const upgradeRes = await upgradePublicationStorage(db, { mode: 'online', lockTimeoutMs: 500, maxLockAttempts: 2 });
    assert.equal(upgradeRes.mode, 'online');

    const rlsRes = await installOwnerIsolation(db, { mode: 'online', lockTimeoutMs: 500, maxLockAttempts: 2 });
    assert.deepEqual(rlsRes.updatedTables, [], 'Unchanged EIGOS RLS tables must take zero locks in online mode');

    const v2 = await metadata.publish(additiveDoc, bindings, access, undefined, { online: true });
    assert.equal(v2.projection, v1.projection, 'Online EIGOS publish must reuse active projection in place');

    await writer.query('COMMIT');
  } finally {
    writer.release();
  }

  const migrations = await listAppliedSchemaMigrations(db);
  assert.ok(migrations.some(m => m.id === '0.13.0-applied-component-packages'));

  // Verify live Eigos Overlay hot-apply and rollback via ComponentPackageApplier
  const applier = new ComponentPackageApplier(db);
  const firstDatasource = businessDefinition.dataSources[0]!;
  const firstProp = Object.keys(firstDatasource.properties)[0]!;
  const overlayManifest = createOverlayPackageManifest({
    product: 'eigos-overlay-acme',
    version: '1.0.0',
    solutionId: 'eigos',
    ontology: 'Eigos',
    overlay: {
      format: 'mdn-solution-overlay-v1',
      customerId: 'acme',
      parameters: { tier: 'enterprise' },
      dataConnections: [],
      datasourcePropertyOverrides: { [firstDatasource.apiName]: { [firstProp]: `acme_${firstProp}` } },
      pipelineInputOverrides: {},
      extraRequiredPolicies: [],
    },
    compatibility: { foundry: '>=0.13.0 <1.0.0', apollo: '>=0.6.2 <1.0.0' },
  });
  const applied = await applier.applyOverlayPackage(metadata, bindings, access, { manifest: overlayManifest });
  assert.equal(applied.projection, v1.projection, 'Overlay hot-apply must reuse projection in place');
  const activeComponents = await listAppliedComponentPackages(db, 'Eigos');
  assert.equal(activeComponents.length, 1);
  assert.equal(activeComponents[0]!.product, 'eigos-overlay-acme');

  const rolledBack = await applier.rollbackComponentPackage(metadata, bindings, access, {
    ontology: 'Eigos',
    kind: 'overlay',
    product: 'eigos-overlay-acme',
  });
  assert.equal(rolledBack.projection, v1.projection);
  assert.equal((await listAppliedComponentPackages(db, 'Eigos')).length, 0);

  // Verify grantVmRuntime keeps schema_migrations and applied_component_* strictly SELECT-only for runtime role
  await db.query(`CREATE ROLE "${role}" LOGIN PASSWORD 'test-pw' NOSUPERUSER NOBYPASSRLS`);
  await db.transaction(client => grantVmRuntime(db, role, client));
  for (const tbl of ['schema_migrations', 'applied_component_packages', 'applied_component_history']) {
    const { rows: [p] } = await db.query<{ sel: boolean; ins: boolean; upd: boolean; del: boolean }>(
      `SELECT has_table_privilege($1,$2,'SELECT') AS sel,
              has_table_privilege($1,$2,'INSERT') AS ins,
              has_table_privilege($1,$2,'UPDATE') AS upd,
              has_table_privilege($1,$2,'DELETE') AS del`,
      [role, `"${schema}".${tbl}`],
    );
    assert.equal(p?.sel, true, `runtime role must read ${tbl}`);
    assert.equal(p?.ins, false, `runtime role must not INSERT into ${tbl}`);
    assert.equal(p?.upd, false, `runtime role must not UPDATE ${tbl}`);
    assert.equal(p?.del, false, `runtime role must not DELETE from ${tbl}`);
  }

  // Verify operational capability readiness catalog (Section V): evidence tiers, bindingVersion, and post-rebind verification invalidation
  const { listOperationalCapabilities } = await import('../packages/capabilities/readiness.js');
  const { DidiAccountCredentials } = await import('../packages/capabilities/didi/account-credentials.js');
  const { digest } = await import('../packages/core/identity.js');
  const { createHash } = await import('node:crypto');
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');

  const tmpPartnerDir = mkdtempSync(join(tmpdir(), 'eigos-cap-readiness-'));
  try {
    const partnerRideFile = join(tmpPartnerDir, 'partner-rides.json');
    const uberBindingUuid = randomUUID();
    const grabBindingUuid = randomUUID();
    writeFileSync(
      partnerRideFile,
      JSON.stringify([
        {
          owner: 'user:cap-owner',
          provider: 'Uber',
          environment: 'production',
          bindingId: uberBindingUuid,
          active: true,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
        {
          owner: 'user:cap-owner',
          provider: 'Grab',
          environment: 'sandbox',
          bindingId: grabBindingUuid,
          active: true,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
      ]),
      { mode: 0o600 },
    );

    const stripeKeyFile = join(tmpPartnerDir, 'stripe-test.key');
    const stripeKeyRaw = 'sk_test_51MockReadinessKey9876543210';
    writeFileSync(stripeKeyFile, stripeKeyRaw + '\n', { mode: 0o600 });
    const stripeKeySha256 = createHash('sha256').update(stripeKeyRaw, 'utf8').digest('hex');

    const stripeForeignOwnerFile = join(tmpPartnerDir, 'stripe-foreign.json');
    writeFileSync(
      stripeForeignOwnerFile,
      JSON.stringify({
        owner: 'user:someone-else',
        accountId: 'acct_1MockOtherOwner',
        merchant: 'Foreign Test Merchant',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        credentialFile: stripeKeyFile,
        credentialSha256: stripeKeySha256,
      }),
      { mode: 0o600 },
    );

    const stripeExpiredFile = join(tmpPartnerDir, 'stripe-expired.json');
    writeFileSync(
      stripeExpiredFile,
      JSON.stringify({
        owner: 'user:cap-owner',
        accountId: 'acct_1MockCapOwner',
        merchant: 'Expired Test Merchant',
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
        credentialFile: stripeKeyFile,
        credentialSha256: stripeKeySha256,
      }),
      { mode: 0o600 },
    );

    const stripeValidFile = join(tmpPartnerDir, 'stripe-valid.json');
    writeFileSync(
      stripeValidFile,
      JSON.stringify({
        owner: 'user:cap-owner',
        accountId: 'acct_1MockCapOwner',
        merchant: 'Valid Test Merchant',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        credentialFile: stripeKeyFile,
        credentialSha256: stripeKeySha256,
      }),
      { mode: 0o600 },
    );

    await db.query(
      `INSERT INTO "${schema}".accounts (owner, email_hash, approved_at)
       VALUES ('user:cap-owner', 'cap-owner-hash', now())
       ON CONFLICT DO NOTHING`,
    );
    await setGrants(db, 'user:cap-owner', [{ resource: 'Eigos', permission: 'view_definition' }]);
    const ownerAccess = await Access.load(db, {
      owner: 'user:cap-owner',
      scopes: ['ontology:read', 'data:read'],
    });

    const creds = new DidiAccountCredentials(db, '0123456789abcdef0123456789abcdef0123456789abcdef');
    const firstBind = await creds.save('user:cap-owner', 'didi_mcp_valid_token_alpha_1234567890');

    // Record a confirmed external operation using a hashed operation_key (as ExternalOperations.run produces)
    // and real requirements JSONB referencing DidiRideOrder, verifying readiness matches requirements accurately!
    const hashedOpKey = digest(['didi', 'createOrder', 'order-1']);
    const realRequirements = [
      {
        ontology: 'Eigos',
        permission: 'view_objects',
        resource: 'Eigos/object/DidiRideOrder',
        row: { type: 'DidiRideOrder', id: 'didi-order-1' },
      },
    ];
    await db.query(
      `INSERT INTO "${schema}".external_operations
         (owner, operation_key, scope_digest, state, requirements, result, created_at, updated_at)
       VALUES ($1, $2, 'abc123', 'confirmed', $3::jsonb, '{"ok":true}'::jsonb, now(), now() + interval '1 second')`,
      ['user:cap-owner', hashedOpKey, JSON.stringify(realRequirements)],
    );

    const matrix1 = await listOperationalCapabilities(
      db,
      metadata,
      { partnerRides: partnerRideFile, stripeSandbox: stripeForeignOwnerFile, didiPaReadsEnabled: false },
      ownerAccess,
      {},
    );
    const uberRow = matrix1.capabilities.find(c => c.capability === 'ride.uber.estimate')!;
    assert.equal(uberRow.evidenceTier, 'pa_reported');
    assert.equal(uberRow.authorizedScopes.query, 'authorized');
    assert.equal(uberRow.authorizedScopes.book, 'pa_handoff_only');
    assert.equal(uberRow.bindingVersion, `binding:${uberBindingUuid}`);

    const grabRow = matrix1.capabilities.find(c => c.capability === 'ride.grab.estimate')!;
    assert.equal(grabRow.provider, 'Grab');
    assert.equal(grabRow.environment, 'sandbox');
    assert.equal(grabRow.authorizedScopes.query, 'authorized');
    assert.equal(grabRow.bindingVersion, `binding:${grabBindingUuid}`);

    // Foreign-owner Stripe sandbox config must NOT leak or report authorized for user:cap-owner
    const stripeForeignRow = matrix1.capabilities.find(c => c.capability === 'payment.stripe_sandbox')!;
    assert.equal(stripeForeignRow.environment, 'unconfigured');
    assert.equal(stripeForeignRow.authorizedScopes.pay, 'unconfigured');
    assert.equal(stripeForeignRow.bindingVersion, null);

    // Expired Stripe sandbox config for user:cap-owner must report expired
    const matrixExpiredStripe = await listOperationalCapabilities(
      db,
      metadata,
      { stripeSandbox: stripeExpiredFile },
      ownerAccess,
      { provider: 'Stripe' },
    );
    assert.equal(matrixExpiredStripe.capabilities[0]!.authorizedScopes.pay, 'expired');

    // Valid owner + valid test key hash reports sandbox + requires_task_approval
    const matrixValidStripe = await listOperationalCapabilities(
      db,
      metadata,
      { stripeSandbox: stripeValidFile },
      ownerAccess,
      { provider: 'Stripe' },
    );
    assert.equal(matrixValidStripe.capabilities[0]!.environment, 'sandbox');
    assert.equal(matrixValidStripe.capabilities[0]!.authorizedScopes.query, 'authorized');
    assert.equal(matrixValidStripe.capabilities[0]!.authorizedScopes.pay, 'requires_task_approval');
    assert.ok(matrixValidStripe.capabilities[0]!.bindingVersion?.startsWith('stripe:'));

    const alipayRow = matrix1.capabilities.find(c => c.capability === 'payment.alipay_agent_pay')!;
    assert.equal(alipayRow.evidenceTier, 'synthetic');
    assert.equal(alipayRow.authorizedScopes.pay, 'synthetic_rehearsal_only');

    const didiRow1 = matrix1.capabilities.find(c => c.capability === 'ride.didi')!;
    assert.equal(didiRow1.evidenceTier, 'provider_receipt');
    assert.equal(didiRow1.bindingVersion, `account-key:${firstBind.keySha256.slice(0, 16)}`);
    assert.ok(didiRow1.lastVerifiedAt, 'Confirmed operation with hashed key + requirements must populate lastVerifiedAt');
    assert.equal(didiRow1.verificationInvalidatedByRebind, false);

    // Rotate Didi credential at a timestamp strictly after the old confirmed operation -> invalidates old verification!
    await new Promise(resolve => setTimeout(resolve, 1100));
    const secondBind = await creds.save('user:cap-owner', 'didi_mcp_valid_token_bravo_9876543210');
    assert.notEqual(secondBind.keySha256, firstBind.keySha256);

    const matrix2 = await listOperationalCapabilities(
      db,
      metadata,
      { partnerRides: partnerRideFile, didiPaReadsEnabled: false },
      ownerAccess,
      { provider: 'DiDi' },
    );
    assert.equal(matrix2.capabilities.length, 1);
    assert.equal(matrix2.capabilities[0]!.bindingVersion, `account-key:${secondBind.keySha256.slice(0, 16)}`);
    assert.equal(matrix2.capabilities[0]!.lastVerifiedAt, null, 'Rotating account binding must invalidate prior verification');
    assert.equal(matrix2.capabilities[0]!.verificationInvalidatedByRebind, true);
  } finally {
    rmSync(tmpPartnerDir, { recursive: true, force: true });
  }
});
