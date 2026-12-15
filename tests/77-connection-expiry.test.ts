import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

const date = (days: number) => new Date(Date.now() + days * 86400000).toISOString();
const active = { active: true, expiresAt: date(14), owner: 'private-owner', keyFile: '/private-key-file' };

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'eigos-private-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function write(name: string, data: unknown) {
    const path = join(root, name);
    writeFileSync(path, JSON.stringify(data), { mode: 0o600 });
    return path;
  }
  const env: NodeJS.ProcessEnv = {
    EIGOS_SERVICE_CONNECTION_FILE: write('services', [
      { ...active, provider: 'RollingGo' }, { ...active, provider: 'Fliggy' },
    ]),
    EIGOS_DIDI_CONNECTION_FILE: write('didi', active),
    EIGOS_AMAP_CONNECTION_FILE: write('amap', active),
    EIGOS_BETA_AMAP_CONNECTION_FILE: write('beta-amap', active),
    EIGOS_BETA_FLYAI_TRIAL_UNTIL: date(14),
  };
  function check(code: number) {
    const result = spawnSync(process.execPath, ['scripts/connection-expiry.mjs'], { env, encoding: 'utf8' });
    assert.equal(result.status, code, result.stderr);
    assert.equal(result.stderr, '');
    assert.doesNotMatch(result.stdout, /private-owner|private-key-file|eigos-private-|secret|unknown-provider/);
    return result.stdout.trim().split('\n').map(line => {
      const event = JSON.parse(line.replace(/^<\d>/, ''));
      assert.equal(event.event, 'connection_expiry');
      return [event.provider, event.index, event.status, line.slice(0, 3)];
    });
  }
  return { env, write, check, root };
}

test('health does not depend on credential files and journal warnings start at seven days', t => {
  const { env, check, write } = fixture(t);
  const healthy = check(0);
  assert.equal(healthy.length, 6);
  assert.ok(healthy.every(row => row[2] === 'ok'));
  env.JOURNAL_STREAM = '1:2';
  env.EIGOS_BETA_FLYAI_TRIAL_UNTIL = date(7);
  write('didi', { active: true, expiresAt: null });
  write('amap', [active, { ...active, expiresAt: date(1) }]);
  assert.deepEqual(check(1).filter(row => row[2] !== 'ok'), [
    ['DiDi', 0, 'no_expiry', '<4>'], ['Amap', 1, 'expiring', '<4>'], ['BetaFlyAI', undefined, 'expiring', '<4>'],
  ]);
});

test('reports every expired or invalid row and does not echo untrusted metadata', t => {
  const { env, check, write } = fixture(t);
  env.JOURNAL_STREAM = '1:2';
  write('services', [
    { ...active, provider: 'Fliggy', active: false }, { provider: 'unknown-provider' },
    { ...active, provider: 'RollingGo', expiresAt: date(-2), credentialFile: '/secret' },
    { ...active, provider: 'Fliggy', expiresAt: date(1) },
  ]);
  write('didi', { ...active, expiresAt: '2028-02-30T12:00:00Z' });
  write('amap', null);
  write('beta-amap', { ...active, expiresAt: 'secret' });
  env.EIGOS_BETA_FLYAI_TRIAL_UNTIL = date(0);
  assert.deepEqual(check(2), [
    ['Fliggy', 0, 'inactive', '<3>'], ['RollingGo', 2, 'expired', '<3>'], ['Fliggy', 3, 'expiring', '<4>'],
    ['DiDi', 0, 'invalid', '<3>'], ['Amap', 0, 'invalid', '<3>'], ['BetaAmap', 0, 'invalid', '<3>'],
    ['BetaFlyAI', undefined, 'expired', '<3>'],
  ]);
});

test('reports missing provider, unset and absent files, unsafe permissions, symlinks and malformed JSON', t => {
  const { env, check, write, root } = fixture(t);
  write('services', { ...active, provider: 'Fliggy' });
  delete env.EIGOS_BETA_FLYAI_TRIAL_UNTIL;
  env.EIGOS_DIDI_CONNECTION_FILE = join(root, 'missing');
  chmodSync(env.EIGOS_AMAP_CONNECTION_FILE!, 0o644);
  env.EIGOS_BETA_AMAP_CONNECTION_FILE = join(root, 'symbolic');
  symlinkSync(join(root, 'beta-amap'), env.EIGOS_BETA_AMAP_CONNECTION_FILE);
  assert.deepEqual(check(2).map(row => row.slice(0, 3)), [
    ['Fliggy', 0, 'ok'], ['RollingGo', undefined, 'missing'], ['DiDi', undefined, 'missing'],
    ['Amap', undefined, 'invalid'], ['BetaAmap', undefined, 'invalid'], ['BetaFlyAI', undefined, 'missing'],
  ]);
  writeFileSync(env.EIGOS_SERVICE_CONNECTION_FILE!, '{"private-owner":"secret"');
  assert.deepEqual(check(2)[0]?.slice(0, 3), ['Services', undefined, 'invalid']);
});
