import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { withDidiAccountQuote, withDidiPAReads } from '../packages/capabilities/didi/pa-read.js';
import { provider } from './fixture.js';

const owner = 'synthetic-operator';
const token = 'synthetic-bound-quote-token';
const saved = {
  token, keyHint: 'synthetic', updatedAt: '2026-12-16T00:00:00Z',
  keySha256: createHash('sha256').update(token).digest('hex'),
};
const lookup = (source: Awaited<ReturnType<typeof provider>>['source']) =>
  source.connector.invoke({ requestId: 'direct-quote', requestRevision: 1 }, 'maps_textsearch',
    { city: '上海市', keywords: '前滩太古里' }, AbortSignal.timeout(5000), () => source.assertCurrent());

test('a direct account quote pins one read-only source, scoped to its owner and request', async t => {
  const fixture = await provider();
  t.after(fixture.close);
  let current: typeof saved | undefined = saved;
  let active = true;
  let legacyCalls = 0;
  const authorize = async () => { if (!active) throw new Error('account revoked'); };
  const resolve = withDidiPAReads(async () => { legacyCalls++; return fixture.source; }, true, {
    fixture: true,
    accountCredentials: { async read(actor) { assert.equal(actor, owner); return current; } },
    async fetcher(url, init) {
      assert.equal(new URL(String(url)).searchParams.get('key'), token);
      return fixture.fetcher(url, init);
    },
  });
  await withDidiAccountQuote(owner, authorize, async () => {
    await assert.rejects(resolve('different-owner'), /scope mismatch/);
    await assert.rejects(resolve(owner, { bindingId: 'old', orderId: 'order', readOnly: true }), /scope mismatch/);
    const source = await resolve(owner);
    assert.equal(source.orders, undefined);
    assert.equal(source.paOrdersEnabled, undefined);
    const result = await lookup(source);
    assert(!JSON.stringify(result).includes(token));
    assert.equal(result.receipt.bindingId, source.bindingId);
    assert.equal(await resolve(owner), source);
    active = false;
    await assert.rejects(source.assertCurrent(), /account revoked/);
    active = true;
    current = { ...saved, updatedAt: '2026-12-17T00:00:00Z' };
    await assert.rejects(source.assertCurrent(), /connection changed/);
    current = undefined;
    await assert.rejects(lookup(source), /connection changed/);
  });
  assert.equal(legacyCalls, 0);
  assert.deepEqual(fixture.calls, ['maps_textsearch']);
  assert.equal(await resolve(owner), fixture.source);
  assert.equal(legacyCalls, 1);
  await withDidiAccountQuote(owner, authorize, async () => {
    const source = await resolve(owner);
    assert.equal(source.bindingId, fixture.source.bindingId);
    assert.equal(source.orders, undefined);
    await source.assertCurrent();
  });
  assert.equal(legacyCalls, 2);
  active = false;
  await assert.rejects(withDidiAccountQuote(owner, authorize, () => resolve(owner)), /account revoked/);
  assert.equal(legacyCalls, 2);
});

test('rejected or unreadable account binding never switches to a different source', async () => {
  let unreadable = false, fallback = 0;
  const resolve = withDidiPAReads(async () => { fallback++; throw new Error('unexpected fallback'); }, false, {
    fixture: true,
    accountCredentials: {
      async read() { return unreadable ? undefined : saved; },
      async status() { return { configured: true }; },
    },
    async fetcher() { return new Response(null, { status: 401 }); },
  });
  const run = () => withDidiAccountQuote(owner, async () => {}, async () => lookup(await resolve(owner)));
  await assert.rejects(run(), /AUTH_REJECTED/);
  unreadable = true;
  await assert.rejects(run(), /Restore the DiDi connection/);
  assert.equal(fallback, 0);
});
