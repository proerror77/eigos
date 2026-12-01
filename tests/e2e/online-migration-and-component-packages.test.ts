import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { listAppliedComponentPackages } from '../../packages/runtime/component-packages.js';
import { Database } from '../../packages/runtime/database.js';
import { businessDefinition } from '../../packages/solutions/eigos/definition.js';

const execFileAsync = promisify(execFile);
async function runNode(args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await execFileAsync('node', args, {
    env: env ?? process.env,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}

const baseDbUrl = process.env.EIGOS_TEST_DATABASE_URL!;

test('EIGOS independent WASM Function & Customer Overlay small packages: package-vm/package-component + eigos-vm.js online upgrade, runtimeId gate, hot-apply, verify, rollback, and ledger reconciliation', async t => {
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

  // 1. Package base native VM release + verify --baseline auto-classification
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

  // 2. Install VM and run an online upgrade (same runtimeId)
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
  assert.equal(verifyAfterRollback.components['eigos-overlay-acme'], undefined);
  assert.equal(verifyAfterRollback.components['eigos-fn-pricing'].version, '1.0.0');

  // 6. Verify Codex Finding #1: --baseline-release detects runtime digest change AND online upgrade rejects different runtimeId fail-closed!
  const additiveDoc = structuredClone(businessDefinition);
  additiveDoc.version = `${businessDefinition.version}-v2`;
  additiveDoc.objectTypes[0]!.properties.optionalUpgradeField = {
    description: 'Additive optional field for runtimeId mismatch test',
    schema: { type: 'string' },
    required: false,
  };
  const v2OntologyPath = join(workDir, 'v2-ontology.json');
  writeFileSync(v2OntologyPath, JSON.stringify(additiveDoc) + '\n');
  const prevReleasePath = join(workDir, 'prev-release.json');
  writeFileSync(prevReleasePath, JSON.stringify(vmMeta) + '\n');
  const vmPkgV2 = join(workDir, 'vm-pkg-v2');
  const vmMetaV2 = JSON.parse(
    await runNode(
      ['scripts/package-vm.mjs', '--baseline', baselinePath, '--baseline-release', prevReleasePath, vmPkgV2, v2OntologyPath],
      {
        ...process.env,
        EIGOS_KERNEL_BIN: mockKernelBin,
        EIGOS_FUNCTION_HOST_BIN: mockFnHostBin,
      },
    ),
  );
  assert.equal(vmMetaV2.migration.mode, 'maintenance', 'Changed solution digest must auto-classify as maintenance');
  assert.equal(vmMetaV2.migration.reversible, false);
  const installDirV2 = join(workDir, 'installed-v2');
  await runNode([join(vmPkgV2, 'install.mjs'), installDirV2]);
  await execFileAsync('ln', ['-s', join(process.cwd(), 'node_modules'), join(installDirV2, 'node_modules')]);

  await assert.rejects(
    runNode([join(installDirV2, 'apps/eigos-vm.js'), 'upgrade'], { ...adminEnv, MDN_MIGRATION_MODE: 'online' }),
    /matching runtimeId/,
    'Online upgrade with a different runtimeId must fail closed to protect running services',
  );
  // Active installation must remain completely intact after rejected online upgrade
  const verifyStillIntact = JSON.parse(await runNode([join(installDir, 'apps/eigos-vm.js'), 'verify'], runtimeEnv));
  assert.equal(verifyStillIntact.components['eigos-fn-pricing'].version, '1.0.0');

  // 7. Verify Codex Finding #2: full maintenance upgrade reconciles BOTH installation.json AND DB applied_component_packages!
  const v2MaintenanceReceipt = JSON.parse(
    await runNode([join(installDirV2, 'apps/eigos-vm.js'), 'upgrade'], {
      ...adminEnv,
      MDN_MIGRATION_MODE: 'maintenance',
    }),
  );
  assert.equal(v2MaintenanceReceipt.components, undefined);
  assert.equal(v2MaintenanceReceipt.functionDigest, undefined);
  const remainingLedger = await listAppliedComponentPackages(db, 'Eigos');
  assert.equal(remainingLedger.length, 0, 'DB applied_component_packages must be reconciled when full upgrade publishes a new base');
  await assert.rejects(
    runNode([join(installDirV2, 'apps/eigos-vm.js'), 'rollback-component', 'function', 'eigos-fn-pricing'], adminEnv),
    /No applied function component "eigos-fn-pricing"/,
    'Stale pre-upgrade component must not be rollable after full base upgrade',
  );

  // 8. Verify P1-4 Crash-Window Recovery vs Out-of-Band Tamper Rejection:
  //    Simulate crash AFTER DB commits an overlay hot-apply on v2, BEFORE installation.json is updated on disk.
  const overlayV2JsonFile = join(workDir, 'acme-overlay-v2.json');
  writeFileSync(
    overlayV2JsonFile,
    JSON.stringify({
      format: 'mdn-solution-overlay-v1',
      customerId: 'acme',
      parameters: { tier: 'enterprise-v2' },
      dataConnections: [],
      datasourcePropertyOverrides: { [firstDatasource.apiName]: { [firstProp]: `acme_v2_${firstProp}` } },
      pipelineInputOverrides: {},
      extraRequiredPolicies: [],
    }),
  );
  const overlayV2Archive = join(workDir, 'eigos-overlay-acme-2.0.0.tar.gz');
  const overlayV2Pack = JSON.parse(
    await runNode([
      'scripts/package-component.mjs',
      'overlay',
      '--product',
      'eigos-overlay-acme',
      '--version',
      '2.0.0',
      '--overlay',
      overlayV2JsonFile,
      '--out',
      overlayV2Archive,
    ]),
  );
  const afterV2OverlayReceipt = JSON.parse(
    await runNode([join(installDirV2, 'apps/eigos-vm.js'), 'apply-overlay', overlayV2Archive], adminEnv),
  );
  assert.notEqual(afterV2OverlayReceipt.release, v2MaintenanceReceipt.release);

  // Overwrite on-disk installation.json back to pre-overlay `v2MaintenanceReceipt` to simulate SIGKILL before rename()
  const receiptFilePath = join(stateDir, 'installation.json');
  writeFileSync(receiptFilePath, JSON.stringify(v2MaintenanceReceipt) + '\n', { mode: 0o600 });

  // `verify` (and service startup) must recover cleanly from the attested vm_installation journal and heal installation.json!
  const autoHealedVerify = JSON.parse(await runNode([join(installDirV2, 'apps/eigos-vm.js'), 'verify'], runtimeEnv));
  assert.equal(autoHealedVerify.release, afterV2OverlayReceipt.release);
  assert.equal(autoHealedVerify.overlayDigest, overlayV2Pack.archiveDigest);
  const healedOnDisk = JSON.parse(readFileSync(receiptFilePath, 'utf8'));
  assert.equal(healedOnDisk.release, afterV2OverlayReceipt.release);

  // Also test `reconcile-receipt` when installation.json is completely missing (ENOENT after disk loss)
  rmSync(receiptFilePath, { force: true });
  const explicitReconciled = JSON.parse(
    await runNode([join(installDirV2, 'apps/eigos-vm.js'), 'reconcile-receipt'], adminEnv),
  );
  assert.equal(explicitReconciled.release, afterV2OverlayReceipt.release);
  assert.equal(explicitReconciled.components['eigos-overlay-acme'].version, '2.0.0');

  // Verify out-of-band unattested DB tampering (mutating ontology.release without an attested vm_installation journal) STILL fails closed!
  await db.query(`UPDATE "${schema}".ontology SET release = $1 WHERE id = 'Eigos'`, [v2MaintenanceReceipt.release]);
  await assert.rejects(
    runNode([join(installDirV2, 'apps/eigos-vm.js'), 'verify'], runtimeEnv),
    /Active publication differs from the installation receipt/,
    'Unattested out-of-band DB mutation must still fail closed on startup/verify',
  );
  // Restore valid release and verify clean state
  await db.query(`UPDATE "${schema}".ontology SET release = $1 WHERE id = 'Eigos'`, [afterV2OverlayReceipt.release]);
  const finalVerified = JSON.parse(await runNode([join(installDirV2, 'apps/eigos-vm.js'), 'verify'], runtimeEnv));
  assert.equal(finalVerified.release, afterV2OverlayReceipt.release);
});
