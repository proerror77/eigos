import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('a verified Foundry upgrade synchronizes root runtime dependencies before materialization', t => {
  const dir = mkdtempSync(join(tmpdir(), 'eigos-dependency-upgrade-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'scripts'));
  for (const file of ['package.json', 'package-lock.json', '.npmrc', 'scripts/materialize-foundry.mjs', 'scripts/foundry-dependencies.mjs']) {
    cpSync(file, join(dir, file));
  }
  cpSync('vendor/mdn-foundry', join(dir, 'vendor/mdn-foundry'), { recursive: true });
  const read = (file: string) => JSON.parse(readFileSync(join(dir, file), 'utf8'));
  const write = (file: string, data: unknown) => writeFileSync(join(dir, file), JSON.stringify(data, null, 2) + '\n');
  const run = (script: string) => execFileSync(process.execPath, ['scripts/' + script + '.mjs'], {
    cwd: dir, env: { ...process.env, npm_config_offline: 'true' }, stdio: 'pipe',
  });

  const pkg = read('package.json');
  const lock = read('package-lock.json');
  const pgVersion = pkg.dependencies.pg;
  pkg.devDependencies.pg = pgVersion;
  delete pkg.dependencies.pg;
  delete lock.packages[''].dependencies.pg;
  lock.packages['node_modules/pg'].dev = true;
  write('package.json', pkg);
  write('package-lock.json', lock);
  assert.throws(() => run('materialize-foundry'), /production lock: pg@.*foundry:sync-dependencies/);

  run('foundry-dependencies');
  assert.equal(read('package.json').dependencies.pg, pgVersion);
  assert.equal(read('package.json').devDependencies.pg, undefined);
  assert.equal(read('package-lock.json').packages[''].dependencies.pg, pgVersion);
  assert.equal(read('package-lock.json').packages['node_modules/pg'].dev, undefined);
  const resolvedLock = readFileSync(join(dir, 'package-lock.json'), 'utf8');
  run('foundry-dependencies');
  assert.equal(readFileSync(join(dir, 'package-lock.json'), 'utf8'), resolvedLock);
  run('materialize-foundry');

  const { version } = read('vendor/mdn-foundry/manifest.json');
  appendFileSync(join(dir, 'vendor/mdn-foundry', `mdn-foundry-sdk-${version}.tgz`), 'invalid');
  assert.throws(() => run('foundry-dependencies'), /Foundry package checksum mismatch/);
  assert.equal(readFileSync(join(dir, 'package-lock.json'), 'utf8'), resolvedLock);
});
