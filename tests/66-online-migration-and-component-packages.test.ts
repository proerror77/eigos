import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
async function runNode(args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await execFileAsync('node', args, {
    env: env ?? process.env,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}
import { Ontology } from '../packages/ontology/model.js';
import { Access, setGrants } from '../packages/runtime/access.js';
import { Database } from '../packages/runtime/database.js';
import { Metadata } from '../packages/runtime/metadata.js';
import {
  assessReleaseMigrationMode,
  listAppliedSchemaMigrations,
} from '../packages/runtime/online-migration.js';
import { installOwnerIsolation } from '../packages/runtime/owner-isolation.js';
import { upgradePublicationStorage } from '../packages/runtime/upgrade.js';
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

  const installation = await eigosInstallation();
  const metadata = new Metadata(db, installation.model.document.id);
  const bindings = installation.assemble(db);
  await setGrants(db, 'deployment', [{ resource: 'Eigos', permission: 'manage_definition' }]);
  const access = await Access.load(db, { owner: 'deployment', scopes: [] });
  const v1 = await metadata.publish(businessDefinition, bindings, access);
  await installOwnerIsolation(db);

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
});

test('EIGOS independent WASM Function & Customer Overlay small packages: package-component.mjs + eigos-vm.js online upgrade, hot-apply, verify, and rollback', async t => {
  const workDir = mkdtempSync(join(tmpdir(), 'eigos-comp-e2e-'));
  const schema = 'eigos_vmc_' + randomUUID().replaceAll('-', '').slice(0, 14);
  const runtimeRole = 'eigos_vmrt_' + randomUUID().replaceAll('-', '').slice(0, 10);
  const kernelRole = 'eigos_vmkn_' + randomUUID().replaceAll('-', '').slice(0, 10);
  const instanceId = randomUUID();
  const db = new Database(baseDbUrl, schema);
  const uploadedLogPath = join(workDir, 'uploaded-wasm.log');

  // Lightweight stub binaries for native VM profile (kernel protocol 4 + function-host protocol 5)
  const mockKernelBin = join(workDir, 'mock-kernel');
  writeFileSync(
    mockKernelBin,
    `#!${process.execPath}
import { createServer } from 'node:http';
let loadedProjection = null;
const server = createServer((req, res) => {
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, protocol: 4, projection: loadedProjection }));
      return;
    }
    if (req.url === '/load') {
      loadedProjection = body.projection ?? null;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, projection: loadedProjection, restored: false }));
      return;
    }
    if (req.url === '/checkpoint') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
});
server.listen(0, '127.0.0.1', () => {
  process.stdout.write(JSON.stringify({ port: server.address().port }) + '\\n');
});
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`,
  );
  chmodSync(mockKernelBin, 0o755);

  const mockFnHostBin = join(workDir, 'mock-function-host');
  writeFileSync(
    mockFnHostBin,
    `#!${process.execPath}
import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
const logPath = ${JSON.stringify(uploadedLogPath)};
const server = createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      protocol: 5,
      world: 'eigos:function/handler@0.2.0',
      maxima: { fuel: 500_000_000, memoryMb: 256, deadlineMs: 30_000, inputBytes: 1_048_576, outputBytes: 1_048_576 },
    }));
    return;
  }
  if (req.method === 'POST' && req.url === '/components') {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const buf = Buffer.concat(chunks);
      const sha256 = createHash('sha256').update(buf).digest('hex');
      appendFileSync(logPath, sha256 + ':' + buf.length + '\\n');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ sha256, size: buf.length, imports: [] }));
    });
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found' }));
});
server.listen(0, '127.0.0.1', () => {
  process.stdout.write(JSON.stringify({ port: server.address().port }) + '\\n');
});
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`,
  );
  chmodSync(mockFnHostBin, 0o755);

  t.after(async () => {
    rmSync(workDir, { recursive: true, force: true });
    for (const r of [runtimeRole, kernelRole]) {
      await db.query(`REVOKE ALL ON ALL TABLES IN SCHEMA "${schema}" FROM "${r}"`).catch(() => {});
      await db.query(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA "${schema}" FROM "${r}"`).catch(() => {});
      await db.query(`REVOKE ALL ON SCHEMA "${schema}" FROM "${r}"`).catch(() => {});
      await db.query(`DROP ROLE IF EXISTS "${r}"`).catch(() => {});
    }
    await db.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
    await db.close();
  });

  await db.query(`CREATE ROLE "${runtimeRole}" LOGIN PASSWORD 'vm-rt-pw' NOSUPERUSER NOBYPASSRLS`);
  await db.query(`CREATE ROLE "${kernelRole}" LOGIN PASSWORD 'vm-kn-pw' NOSUPERUSER BYPASSRLS`);
  const runtimeUrl = new URL(baseDbUrl);
  runtimeUrl.username = runtimeRole;
  runtimeUrl.password = 'vm-rt-pw';
  const kernelUrl = new URL(baseDbUrl);
  kernelUrl.username = kernelRole;
  kernelUrl.password = 'vm-kn-pw';

  // 1. Package base native VM release + baseline ontology to verify package-vm.mjs --baseline auto-assessment
  const baselinePath = join(workDir, 'baseline-ontology.json');
  writeFileSync(baselinePath, JSON.stringify(businessDefinition) + '\n');

  const vmPkgDir = join(workDir, 'vm-pkg');
  const vmMeta = JSON.parse(
    await runNode(['scripts/package-vm.mjs', '--baseline', baselinePath, vmPkgDir], {
      ...process.env,
      EIGOS_KERNEL_BIN: mockKernelBin,
      EIGOS_FUNCTION_HOST_BIN: mockFnHostBin,
    }),
  );
  assert.equal(vmMeta.format, 'eigos-vm-v1');
  assert.equal(vmMeta.migration.mode, 'online', 'Identical/additive baseline must auto-classify as online');
  assert.equal(vmMeta.migration.reversible, true);
  assert.ok(vmMeta.native?.['function-host'], 'Native VM release must bundle function-host metadata');

  const installDir = join(workDir, 'installed');
  await runNode([join(vmPkgDir, 'install.mjs'), installDir]);
  // Reuse workspace node_modules in test without network npm ci
  await execFileAsync('ln', ['-s', join(process.cwd(), 'node_modules'), join(installDir, 'node_modules')]);

  const stateDir = join(workDir, 'state');
  const adminEnv = {
    ...process.env,
    DATABASE_URL: baseDbUrl,
    EIGOS_PG_SCHEMA: schema,
    EIGOS_INSTALLATION_ID: instanceId,
    EIGOS_RUNTIME_ROLE: runtimeRole,
    EIGOS_KERNEL_ROLE: kernelRole,
    EIGOS_STATE_DIR: stateDir,
    EIGOS_MODEL_MODE: 'actions-only',
  };
  const runtimeEnv = {
    ...adminEnv,
    DATABASE_URL: runtimeUrl.href,
    EIGOS_KERNEL_DATABASE_URL: kernelUrl.href,
    EIGOS_ENFORCE_OWNER_RLS: 'true',
  };

  // 2. Install VM and run an online upgrade
  const installedReceipt = JSON.parse(await runNode([join(installDir, 'apps/eigos-vm.js'), 'install'], adminEnv));
  assert.equal(installedReceipt.instance, instanceId);

  const upgradedReceipt = JSON.parse(
    await runNode([join(installDir, 'apps/eigos-vm.js'), 'upgrade'], { ...adminEnv, MDN_MIGRATION_MODE: 'online' }),
  );
  assert.equal(upgradedReceipt.migrationMode, 'online');
  assert.equal(upgradedReceipt.projection, installedReceipt.projection);

  // 3. Package & hot-apply an independent WASM Function small archive (mdn-function-v1)
  const wasmBytes = Buffer.from('\0asm\x01\x00\x00\x00eigos-fn-v1');
  const wasmSha = createHash('sha256').update(wasmBytes).digest('hex');
  const wasmFile = join(workDir, 'pricing-score.wasm');
  writeFileSync(wasmFile, wasmBytes);
  const fnSpecFile = join(workDir, 'functions.json');
  writeFileSync(
    fnSpecFile,
    JSON.stringify([
      {
        apiName: 'CustomerScoreTrip',
        description: 'Hot-deployed customer trip scoring WASM function',
        version: '1.0.0',
        parameters: { type: 'object', properties: { minutes: { type: 'number' } }, required: ['minutes'], additionalProperties: false },
        returns: { type: 'object', properties: { score: { type: 'number' } }, required: ['score'], additionalProperties: false },
        limits: { fuel: 50_000_000, memoryMb: 32, deadlineMs: 2000 },
      },
    ]),
  );
  const fnArchive = join(workDir, 'eigos-fn-pricing-1.0.0.tar.gz');
  const fnPack = JSON.parse(
    await runNode([
      'scripts/package-component.mjs',
      'function',
      '--product',
      'eigos-fn-pricing',
      '--version',
      '1.0.0',
      '--wasm',
      wasmFile,
      '--functions',
      fnSpecFile,
      '--out',
      fnArchive,
    ]),
  );
  assert.equal(fnPack.format, 'mdn-function-v1');
  assert.equal(fnPack.migration.mode, 'online');

  const afterFnReceipt = JSON.parse(
    await runNode([join(installDir, 'apps/eigos-vm.js'), 'apply-function', fnArchive], adminEnv),
  );
  assert.equal(afterFnReceipt.functionDigest, fnPack.archiveDigest);
  assert.equal(afterFnReceipt.projection, installedReceipt.projection);
  assert.equal(afterFnReceipt.components['eigos-fn-pricing'].version, '1.0.0');
  const uploadedLines = readFileSync(uploadedLogPath, 'utf8').trim().split('\n');
  assert.ok(
    uploadedLines.includes(`${wasmSha}:${wasmBytes.length}`),
    'WASM binary must be uploaded to bin/function-host during apply-function',
  );

  // Verify runtime role passes `verify` immediately after hot-apply!
  const verifyAfterFn = JSON.parse(await runNode([join(installDir, 'apps/eigos-vm.js'), 'verify'], runtimeEnv));
  assert.equal(verifyAfterFn.functionDigest, fnPack.archiveDigest);

  // 4. Package & hot-apply an independent Customer Overlay small archive (mdn-overlay-v1)
  const firstDatasource = businessDefinition.dataSources[0]!;
  const firstProp = Object.keys(firstDatasource.properties)[0]!;
  const overlayJsonFile = join(workDir, 'acme-overlay.json');
  writeFileSync(
    overlayJsonFile,
    JSON.stringify({
      format: 'mdn-solution-overlay-v1',
      customerId: 'acme',
      parameters: { tier: 'enterprise' },
      dataConnections: [],
      datasourcePropertyOverrides: { [firstDatasource.apiName]: { [firstProp]: `acme_${firstProp}` } },
      pipelineInputOverrides: {},
      extraRequiredPolicies: [],
    }),
  );
  const overlayArchive = join(workDir, 'eigos-overlay-acme-1.0.0.tar.gz');
  const overlayPack = JSON.parse(
    await runNode([
      'scripts/package-component.mjs',
      'overlay',
      '--product',
      'eigos-overlay-acme',
      '--version',
      '1.0.0',
      '--overlay',
      overlayJsonFile,
      '--out',
      overlayArchive,
    ]),
  );
  assert.equal(overlayPack.format, 'mdn-overlay-v1');
  assert.equal(overlayPack.migration.mode, 'online');

  const afterOverlayReceipt = JSON.parse(
    await runNode([join(installDir, 'apps/eigos-vm.js'), 'apply-overlay', overlayArchive], adminEnv),
  );
  assert.equal(afterOverlayReceipt.overlayDigest, overlayPack.archiveDigest);
  assert.ok(afterOverlayReceipt.overlayConfigDigest);
  assert.equal(afterOverlayReceipt.projection, installedReceipt.projection);

  const verifyAfterOverlay = JSON.parse(await runNode([join(installDir, 'apps/eigos-vm.js'), 'verify'], runtimeEnv));
  assert.equal(verifyAfterOverlay.overlayDigest, overlayPack.archiveDigest);

  // 5. Instant online rollback of the overlay component + verify!
  const afterRollbackReceipt = JSON.parse(
    await runNode([join(installDir, 'apps/eigos-vm.js'), 'rollback-component', 'overlay', 'eigos-overlay-acme'], adminEnv),
  );
  assert.equal(afterRollbackReceipt.components['eigos-overlay-acme'], undefined);
  assert.equal(afterRollbackReceipt.overlayDigest, undefined, 'overlayDigest must be cleared when last overlay is rolled back');
  assert.equal(afterRollbackReceipt.overlayConfigDigest, undefined);
  assert.equal(afterRollbackReceipt.functionDigest, fnPack.archiveDigest, 'functionDigest must remain intact');
  assert.equal(afterRollbackReceipt.components['eigos-fn-pricing'].version, '1.0.0');
  assert.equal(afterRollbackReceipt.projection, installedReceipt.projection);

  const verifyAfterRollback = JSON.parse(await runNode([join(installDir, 'apps/eigos-vm.js'), 'verify'], runtimeEnv));
  assert.equal(verifyAfterRollback.release, afterRollbackReceipt.release);
  assert.ok(readFileSync(join(stateDir, 'installation.json'), 'utf8').includes('eigos-fn-pricing'));
});
