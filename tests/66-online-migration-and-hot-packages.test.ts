import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Conflict } from '../packages/core/identity.js';
import { classifyPublicationStorageUpgrade, upgradePublicationStorage } from '../packages/runtime/upgrade.js';
import { fixture } from './fixture.js';

test('EIGOS zero-downtime online storage upgrade (Foundry 0.12.3) + Overlay & WASM Function small-package builders', async t => {
  const f = await fixture();
  t.after(f.close);

  // 1. Live EIGOS database classifies as 'online' and upgrades cleanly in online mode.
  const classification = await classifyPublicationStorageUpgrade(f.db);
  assert.equal(classification.mode, 'online');
  assert.equal(classification.freshDatabase, false);
  assert.deepEqual(classification.reasons, []);
  const onlineResult = await upgradePublicationStorage(f.db, { mode: 'online' });
  assert.equal(onlineResult.mode, 'online');

  // 2. Legacy unbackfilled release fails closed in online mode without mutating state.
  await f.db.query(
    `INSERT INTO ${f.db.schema}.releases (digest, body, projection) VALUES ($1, $2::jsonb, NULL)`,
    ['eigos-legacy-backfill-check', JSON.stringify({ id: 'Legacy', version: '0.1.0', objectTypes: [], linkTypes: [], actionTypes: [], functionTypes: [] })],
  );
  const legacyClass = await classifyPublicationStorageUpgrade(f.db);
  assert.equal(legacyClass.mode, 'maintenance');
  assert.equal(legacyClass.legacyReleaseBackfill, true);
  await assert.rejects(
    upgradePublicationStorage(f.db, { mode: 'online' }),
    (err: unknown) => err instanceof Conflict && /legacy_release_projection_backfill/.test(err.message),
  );
  await f.db.query(`DELETE FROM ${f.db.schema}.releases WHERE digest=$1`, ['eigos-legacy-backfill-check']);

  // 3. Overlay small-package builder (scripts/package-overlay.mjs)
  const dir = mkdtempSync(join(tmpdir(), 'eigos-hot-pkg-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const overlayInput = join(dir, 'acme-overlay.json');
  const overlayTar = join(dir, 'acme-overlay.tar.gz');
  writeFileSync(
    overlayInput,
    JSON.stringify({
      format: 'mdn-solution-overlay-v1',
      customerId: 'acme',
      parameters: { region: 'cn-shanghai', maxSeats: 500 },
      dataConnections: [],
      datasourcePropertyOverrides: {},
      pipelineInputOverrides: {},
      extraRequiredPolicies: [],
    }),
  );

  const ovOut = JSON.parse(
    execFileSync(process.execPath, ['scripts/package-overlay.mjs', overlayInput, overlayTar, '--version=1.2.0'], {
      encoding: 'utf8',
    }),
  );
  assert.match(ovOut.archiveDigest, /^[a-f0-9]{64}$/);
  assert.equal(ovOut.manifest.format, 'eigos-overlay-v1');
  assert.equal(ovOut.manifest.kind, 'overlay');
  assert.equal(ovOut.manifest.product, 'overlay-acme');
  assert.equal(ovOut.manifest.version, '1.2.0');
  assert.equal(ovOut.manifest.migration.mode, 'online');
  assert.match(ovOut.manifest.overlayConfigDigest, /^[a-f0-9]{64}$/);

  // 4. WASM Function small-package builder (scripts/package-function.mjs)
  const wasmInput = join(dir, 'pricing.wasm');
  const wasmTar = join(dir, 'pricing.tar.gz');
  writeFileSync(wasmInput, Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
  const fnOut = JSON.parse(
    execFileSync(
      process.execPath,
      ['scripts/package-function.mjs', wasmInput, wasmTar, '--name=pricing', '--version=1.0.1'],
      { encoding: 'utf8' },
    ),
  );
  assert.match(fnOut.archiveDigest, /^[a-f0-9]{64}$/);
  assert.equal(fnOut.manifest.format, 'eigos-function-v1');
  assert.equal(fnOut.manifest.kind, 'function');
  assert.equal(fnOut.manifest.product, 'fn-pricing');
  assert.equal(fnOut.manifest.version, '1.0.1');
  assert.equal(fnOut.manifest.world, 'eigos:function/handler@0.2.0');
  assert.equal(fnOut.manifest.migration.mode, 'online');
  assert.equal(fnOut.manifest.size, 8);
  assert.ok(readFileSync(wasmTar).length > 0);

  // Rejects non-WASM payloads fail-closed.
  const badWasm = join(dir, 'bad.wasm');
  writeFileSync(badWasm, 'not-a-wasm-binary');
  assert.throws(() =>
    execFileSync(
      process.execPath,
      ['scripts/package-function.mjs', badWasm, join(dir, 'bad.tar.gz'), '--name=bad'],
      { stdio: 'pipe' },
    ),
  );
});
