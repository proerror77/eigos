import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Access, businessGrants, setGrants, syncAccountGrants } from '../packages/runtime/access.js';
import { defaultKernels } from '../packages/runtime/kernel/registry.js';
import { Objects } from '../packages/runtime/objects.js';
import { accountGateway } from './account-harness.js';
import { fixture } from './fixture.js';

test('member MCP SQL reads the account’s own restaurant searches through the native kernel', {
  skip: !process.env.EIGOS_KERNEL_BIN,
}, async t => {
  const f = await fixture();
  t.after(f.close);
  const gateway = await accountGateway(f, { signup: 'open' });
  t.after(gateway.close);
  t.after(() => defaultKernels().stop());
  await syncAccountGrants(f.db, f.model);

  const clients = new Map<string, Client>();
  for (const sub of ['alice', 'bob']) {
    const owner = gateway.owner(sub);
    const id = sub + '-search';
    // Seed both owners, then drop setup grants so the reads below use only the member policy.
    await setGrants(f.db, owner, businessGrants(f.model));
    const writer = await Access.load(f.db, { owner, scopes: ['ontology:write', 'ontology:read'] });
    await new Objects(f.db, f.model, writer).create({ type: 'RestaurantSearchResult', id }, {
      id, name: sub, city: 'Shanghai', observedAt: new Date().toISOString(), outcomes: [{ provider: 'Amap', status: 'observed', count: 0 }],
    });
    await setGrants(f.db, owner, []);

    const { cookie } = await gateway.login(sub, sub + '@example.test');
    assert.equal((await gateway.form('approve', cookie)).status, 303);
    const token = await gateway.token(sub, { issuedAt: Math.ceil(Date.now() / 1000) });
    const identity = await gateway.call('/identity', token);
    assert.deepEqual((await identity.json()).scopes, ['tasks:read', 'tasks:write']);
    const client = new Client({ name: 'member-sql-test', version: '1' });
    t.after(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(gateway.url + '/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer ' + token } },
    }));
    clients.set(sub, client);
  }

  for (const [sub, client] of clients) {
    const run = (query: string) => client.callTool({ name: 'query_ontology_sql', arguments: { query } });
    const allowed = await run('SELECT "id" FROM "RestaurantSearchResult" ORDER BY "id"');
    assert.ok(!allowed.isError, JSON.stringify(allowed.content));
    const payload = (allowed.content as { text: string }[])[0];
    assert.ok(payload);
    assert.deepEqual(JSON.parse(payload.text).rows, [{ id: sub + '-search' }]);

    const denied = await run('SELECT "id" FROM "Route"');
    assert.equal(denied.isError, true);
    assert.partialDeepStrictEqual(denied.structuredContent, { status: 403 });
  }
});
