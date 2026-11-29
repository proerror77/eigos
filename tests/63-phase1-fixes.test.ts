import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { configuredSource } from '../packages/capabilities/didi/config.js';
import { StripeSandbox, type StripeSandboxResolver } from '../packages/capabilities/payments/stripe-sandbox.js';
import { Conflict, SourceReadFailure, digest } from '../packages/core/identity.js';
import { didiPAAccountResources } from '../packages/ontology/didi-pa-access.js';
import { Access, businessGrants, setGrants } from '../packages/runtime/access.js';
import { Accounts, emailDigest } from '../packages/runtime/accounts.js';
import { Database } from '../packages/runtime/database.js';
import { ExternalOperations } from '../packages/runtime/external-operations.js';
import { ingest } from '../packages/runtime/ingestion.js';
import { Objects } from '../packages/runtime/objects.js';
import { ProviderBudgetExceeded } from '../packages/runtime/provider-budgets.js';
import { grantVmRuntime } from '../packages/solutions/eigos/vm-role.js';
import { accountGateway } from './account-harness.js';
import { fixture, principal, route } from './fixture.js';

const run = promisify(execFile);

test('ingest rejects missing, empty, whitespace and non-scalar primary keys with Conflict', async () => {
  const f = await fixture();
  try {
    const graph = new Objects(f.db, f.model, f.access);
    for (const invalidId of [undefined, null, '', '   ', {}, [], Number.NaN, 12.5, true]) {
      await assert.rejects(
        ingest(graph, f.model, 'DidiPlaces', [
          {
            id: invalidId,
            name: '异常主键测试点',
            city: '上海市',
            address: '浦东新区',
            coordinates: { lat: 31.2, lng: 121.5 },
            coordinateSystem: 'GCJ-02',
            sourceBinding: 'synthetic',
            observedAt: new Date().toISOString(),
          },
        ]),
        (error: unknown) => error instanceof Conflict && /primary key/i.test(error.message),
      );
    }
    const leaked = await graph.query({ type: 'Place', where: { id: 'undefined' } });
    assert.equal(leaked.items.length, 0);

    const valid = await ingest(graph, f.model, 'DidiPlaces', [
      {
        id: 'valid-place-pk-1',
        name: '合法主键测试点',
        city: '上海市',
        address: '浦东新区',
        coordinates: { lat: 31.2, lng: 121.5 },
        coordinateSystem: 'GCJ-02',
        sourceBinding: 'synthetic',
        observedAt: new Date().toISOString(),
      },
    ]);
    assert.deepEqual(valid, [{ type: 'Place', id: 'valid-place-pk-1' }]);
  } finally {
    await f.close();
  }
});

test('grantVmRuntime grants required runtime DML on all 8 missing tables while keeping governance tables read-only', async () => {
  const f = await fixture();
  const role = 'vm_role_' + randomUUID().replaceAll('-', '').slice(0, 20);
  try {
    await f.db.query(`CREATE ROLE "${role}" LOGIN PASSWORD 'synthetic-role-pw'`);
    await f.db.transaction(client => grantVmRuntime(f.db, role, client));

    const hasPriv = async (table: string, privilege: 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE') => {
      const { rows } = await f.db.query<{ ok: boolean }>(
        `SELECT has_table_privilege($1, $2, $3) AS ok`,
        [role, `${f.db.schema}.${table}`, privilege],
      );
      return rows[0]!.ok;
    };

    for (const table of ['object_sets', 'organization_members']) {
      for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] as const) {
        assert.equal(await hasPriv(table, priv), true, `${table}.${priv}`);
      }
    }
    for (const table of [
      'object_views',
      'entity_bindings',
      'scenario_evaluation_suites',
      'scenario_evaluation_runs',
      'component_source_oauth_grants',
      'resource_reservations',
      'organizations',
    ]) {
      for (const priv of ['SELECT', 'INSERT', 'UPDATE'] as const) {
        assert.equal(await hasPriv(table, priv), true, `${table}.${priv}`);
      }
    }
    for (const table of ['geometry_blobs', 'entity_binding_history']) {
      assert.equal(await hasPriv(table, 'SELECT'), true, `${table}.SELECT`);
      assert.equal(await hasPriv(table, 'INSERT'), true, `${table}.INSERT`);
    }
    for (const protectedTable of ['releases', 'ontology', 'resource_grants', 'object_policies', 'property_security']) {
      assert.equal(await hasPriv(protectedTable, 'SELECT'), true, `${protectedTable}.SELECT`);
      assert.equal(await hasPriv(protectedTable, 'INSERT'), false, `${protectedTable}.INSERT`);
      assert.equal(await hasPriv(protectedTable, 'UPDATE'), false, `${protectedTable}.UPDATE`);
      assert.equal(await hasPriv(protectedTable, 'DELETE'), false, `${protectedTable}.DELETE`);
    }

    // Verify open-mode Accounts.provision succeeds (INSERT + UPDATE signup_mode) under the unprivileged VM runtime role!
    const vmUrl = new URL(process.env.EIGOS_TEST_DATABASE_URL!);
    vmUrl.username = role;
    vmUrl.password = 'synthetic-role-pw';
    const vmDb = new Database(vmUrl.href, f.schema, f.db.runtimeId);
    try {
      const vmAccounts = new Accounts(vmDb, 'open');
      const provisioned = await vmAccounts.provision(digest('open-signup-owner-1'), emailDigest('open1@example.test'));
      assert.equal(typeof provisioned, 'object');
      const updated = await vmAccounts.provision(digest('open-signup-owner-1'), emailDigest('open1-updated@example.test'));
      assert.equal(typeof updated, 'object');
    } finally {
      await vmDb.close();
    }
  } finally {
    await f.db.query(`REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA ${f.db.schema} FROM "${role}"`).catch(() => {});
    await f.db.query(`REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA ${f.db.schema} FROM "${role}"`).catch(() => {});
    await f.db.query(`REVOKE USAGE ON SCHEMA ${f.db.schema} FROM "${role}"`).catch(() => {});
    await f.db.query(`DROP ROLE IF EXISTS "${role}"`);
    await f.close();
  }
});

test('configuredSource enforces 0600 private file permissions on primary DiDi connection file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eigos-didi-primary-perm-'));
  try {
    const keyFile = join(dir, 'didi.key');
    const primaryFile = join(dir, 'primary.json');
    const key = 'synthetic-didi-primary-key';
    await writeFile(keyFile, key, { mode: 0o600 });
    const config = {
      owner: principal.owner,
      active: true,
      ordersEnabled: false,
      binding: {
        bindingId: 'primary-perm-check',
        environment: 'production',
        keyFile,
        keySha256: createHash('sha256').update(key).digest('hex'),
      },
    };
    await writeFile(primaryFile, JSON.stringify(config), { mode: 0o644 });
    const resolver = configuredSource(primaryFile);
    await assert.rejects(resolver(principal.owner), SourceReadFailure);

    await chmod(primaryFile, 0o600);
    const resolved = await resolver(principal.owner);
    assert.equal(resolved.bindingId, 'primary-perm-check');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('didiPAAccountResources grants clue-based ride estimates & ActionConfirmation, and member task input tools enforce revocation', async t => {
  for (const required of [
    'Eigos/action/EstimateRideWithPlaceClues',
    'Eigos/function/prepareRideInquiryWithPlaceClues',
    'Eigos/object/ActionConfirmation',
    'Eigos/object/ActionConfirmationStateLog',
  ]) {
    assert.equal(didiPAAccountResources.has(required), true, `Missing ${required} in didiPAAccountResources`);
  }

  const f = await fixture();
  const g = await accountGateway(f, { signup: 'open' });
  const mcp = new Client({ name: 'member-revocation-test', version: '1' });
  const mcp2 = new Client({ name: 'member-revocation-test-2', version: '1' });
  try {
    const { cookie } = await g.login('ivy', 'ivy@example.test');
    assert.equal((await g.form('approve', cookie)).status, 303);
    const active = Accounts.prototype.active;
    let checks = 0;
    // Token passes HTTP auth middleware; revocation/suspension lands right before authorize(client) checks active() inside the tool transaction.
    t.mock.method(Accounts.prototype, 'active', async function (this: Accounts, ...args: Parameters<Accounts['active']>) {
      checks++;
      await this.suspend(g.owner('ivy'), 'synthetic');
      return active.apply(this, args);
    });
    const issuedAt = Math.ceil(Date.now() / 1000);
    await mcp.connect(
      new StreamableHTTPClientTransport(new URL(g.url + '/mcp'), {
        requestInit: { headers: { Authorization: 'Bearer ' + (await g.token('ivy', { issuedAt })) } },
      }),
    );

    const placeRes = await mcp.callTool({
      name: 'select_task_places',
      arguments: {
        taskId: randomUUID(),
        places: {
          origin: { type: 'Place', id: 'p1' },
          destination: { type: 'Place', id: 'p2' },
        },
      },
    });
    assert.equal(checks, 1);
    assert.equal(placeRes.isError, true);
    assert.deepEqual(placeRes.structuredContent, {
      status: 403,
      error: 'This EIGOS account is suspended or its client authorization was revoked',
    });

    // Restore account and verify supply_task_input hits the exact same authorize(client) gate.
    assert.equal(await g.accounts.restore(g.owner('ivy')), true);
    await mcp2.connect(
      new StreamableHTTPClientTransport(new URL(g.url + '/mcp'), {
        requestInit: { headers: { Authorization: 'Bearer ' + (await g.token('ivy', { issuedAt })) } },
      }),
    );
    const inputRes = await mcp2.callTool({
      name: 'supply_task_input',
      arguments: {
        taskId: randomUUID(),
        answer: { kind: 'city', city: '上海' },
      },
    });
    assert.equal(checks, 2);
    assert.equal(inputRes.isError, true);
    assert.deepEqual(inputRes.structuredContent, {
      status: 403,
      error: 'This EIGOS account is suspended or its client authorization was revoked',
    });
  } finally {
    await mcp.close().catch(() => {});
    await mcp2.close().catch(() => {});
    await g.close();
    await f.close();
  }
});

test('recoverStripeSandboxOrder transitions external_operations to confirmed and provenance properties mask under PUBLIC clearance', async () => {
  let lostOnce = true;
  const sessionId = 'cs_test_ReconcileSession12345';
  let createdOrderId = '';
  const stripeClient = new StripeSandbox(
    'Synthetic Merchant',
    'stripe-binding-1',
    'acct_test_1',
    async () => 'sk_test_synthetic',
    async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/account') {
        return Response.json({ id: 'acct_test_1', charges_enabled: false, livemode: false });
      }
      if (url.pathname === '/v1/checkout/sessions' && init?.method === 'POST') {
        const params = new URLSearchParams(String(init.body));
        createdOrderId = params.get('client_reference_id')!;
        if (lostOnce) {
          lostOnce = false;
          throw new Error('Simulated network drop after Stripe session creation');
        }
        return Response.json({
          id: sessionId,
          livemode: false,
          mode: 'payment',
          status: 'open',
          payment_status: 'unpaid',
          amount_total: 100,
          currency: 'usd',
          client_reference_id: createdOrderId,
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          payment_method_types: ['card', 'link'],
          url: 'https://checkout.stripe.com/g/pay/' + sessionId,
          payment_intent: null,
        });
      }
      if (url.pathname === '/v1/checkout/sessions/' + sessionId) {
        return Response.json({
          id: sessionId,
          livemode: false,
          mode: 'payment',
          status: 'open',
          payment_status: 'unpaid',
          amount_total: 100,
          currency: 'usd',
          client_reference_id: createdOrderId,
          expires_at: Math.floor(Date.now() / 1000) + 3600,
          payment_method_types: ['card', 'link'],
          url: 'https://checkout.stripe.com/g/pay/' + sessionId,
          payment_intent: null,
        });
      }
      throw new Error('Unexpected Stripe URL: ' + url.pathname);
    },
  );
  const stripeResolver: StripeSandboxResolver = async () => stripeClient;
  const f = await fixture(undefined, undefined, stripeResolver, undefined, undefined, {}, { sandbox: true });
  try {
    const orderKey = randomUUID();
    await assert.rejects(
      f.capabilities.actions.apply(f.access, f.model, 'CreateStripeSandboxOrder', { orderKey }, randomUUID()),
      /unresolved result/,
    );
    const ops = new ExternalOperations(f.db);
    assert.equal((await ops.inspect(principal.owner, createdOrderId))?.state, 'unknown');

    const recovered = await f.capabilities.actions.apply(
      f.access,
      f.model,
      'RecoverStripeSandboxOrder',
      { merchantOrderId: createdOrderId, sessionId },
      randomUUID(),
    );
    assert.equal(recovered.id, createdOrderId);
    // Verify operations.reconcile transitioned external_operations from 'unknown' to 'confirmed'!
    assert.equal((await ops.inspect(principal.owner, createdOrderId))?.state, 'confirmed');

    // Verify PUBLIC model clearance masks authorityId on StripeSandboxOrder to null.
    const publicRead = await f.access.measureEgress(
      () => new Objects(f.db, f.model, f.access).read(recovered),
      { sensitivity: 'PUBLIC', compartments: [] },
    );
    assert.equal(publicRead.result.properties.authorityId, null);
    assert.equal(publicRead.result.properties.merchant, 'Synthetic Merchant');
  } finally {
    await f.close();
  }
});

test('ProviderBudgets gates TableCheck restaurant reads and DiDi maps_place_around / maps_direction_driving calls', async () => {
  const prevRates = process.env.EIGOS_PROVIDER_RATES;
  const dir = await mkdtemp(join(tmpdir(), 'eigos-budget-gates-'));
  try {
    const keyFile = join(dir, 'tc.key');
    const tcConfig = join(dir, 'tc.json');
    const key = 'fixture-tc-budget-key';
    await writeFile(keyFile, key, { mode: 0o600 });
    await writeFile(
      tcConfig,
      JSON.stringify({
        owner: principal.owner,
        active: true,
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        keyFile,
        keySha256: createHash('sha256').update(key).digest('hex'),
      }),
      { mode: 0o600 },
    );

    process.env.EIGOS_PROVIDER_RATES = JSON.stringify({
      TableCheck: { perMinute: 1, burst: 1 },
      Didi: { perMinute: 1, burst: 3 },
    });

    let tcCalls = 0;
    const f = await fixture(undefined, undefined, undefined, undefined, {
      tableCheck: tcConfig,
      tableCheckFetch: async () => {
        tcCalls++;
        return Response.json({
          shops: [
            {
              id: 'a'.repeat(24),
              name_translations: { 'zh-CN': '预算测试餐厅' },
              time_zone: 'Asia/Shanghai',
              address: { city: '上海' },
            },
          ],
        });
      },
    });
    try {
      f.provider.flags.related = false;
      // 1st TableCheck search consumes the burst=1 token; 2nd must reject with ProviderBudgetExceeded (not silently return 'unavailable').
      await f.capabilities.actions.apply(
        f.access,
        f.model,
        'FindRestaurants',
        { query: '预算测试餐厅', city: '上海', providers: ['TableCheck'] },
        randomUUID(),
      );
      assert.equal(tcCalls, 1);
      await assert.rejects(
        f.capabilities.actions.apply(
          f.access,
          f.model,
          'FindRestaurants',
          { query: '预算测试餐厅', city: '上海', providers: ['TableCheck'] },
          randomUUID(),
        ),
        ProviderBudgetExceeded,
      );
      assert.equal(tcCalls, 1);

      // DiDi burst=3: EstimateRideWithPlaceClues does 2 maps_textsearch + 1 taxi_estimate (= 3 tokens),
      // so the 4th call (readDidiDriving -> maps_direction_driving) hits ProviderBudgetExceeded!
      await assert.rejects(
        f.capabilities.actions.apply(
          f.access,
          f.model,
          'EstimateRideWithPlaceClues',
          route,
          randomUUID(),
        ),
        ProviderBudgetExceeded,
      );
      assert.deepEqual(f.provider.calls, ['maps_textsearch', 'maps_textsearch', 'taxi_estimate']);
    } finally {
      await f.close();
    }
  } finally {
    if (prevRates === undefined) delete process.env.EIGOS_PROVIDER_RATES;
    else process.env.EIGOS_PROVIDER_RATES = prevRates;
    await rm(dir, { recursive: true, force: true });
  }
});

test('@mdn-foundry/eigos SDK package compiles under tsc --strict without --skipLibCheck and resolves linkTargets in follow()', async (t) => {
  if (!existsSync('dist/packages/solutions/eigos/definition.js')) {
    await run(process.execPath, ['scripts/build.mjs']);
  }
  const consumer = await mkdtemp(join(tmpdir(), 'eigos-sdk-strict-'));
  t.after(() => rm(consumer, { recursive: true, force: true }));
  await mkdir(consumer, { recursive: true });
  await writeFile(join(consumer, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  const { stdout } = await run(process.execPath, ['scripts/package-sdk.mjs', consumer]);
  const { client: clientFile, bindings } = JSON.parse(stdout.trim());
  await run('npm', ['install', '--ignore-scripts', '--prefer-offline', '--no-audit', '--no-fund', './' + clientFile, './' + bindings], {
    cwd: consumer,
  });
  await writeFile(join(consumer, 'main.ts'), await readFile('tests/sdk-consumer/main.ts.example'));
  // Compile WITHOUT --skipLibCheck!
  await run(resolve('node_modules/.bin/tsc'), ['--ignoreConfig', '--strict', '--module', 'NodeNext', '--target', 'ES2023', 'main.ts'], {
    cwd: consumer,
  });
  const external = await import(join(consumer, 'main.js'));
  assert.equal(Object.isFrozen(external.publication), true);
  assert.equal(Object.isFrozen(external.linkTargets), true);
  assert.equal(external.linkTargets.RideRequest?.route, 'Route');
  assert.equal(Object.isFrozen(external.linkTargets.RideRequest), true);

  let postedBody: Record<string, unknown> | undefined;
  const connected = external.connect('http://127.0.0.1:9', 'test-token', async (_url: unknown, init?: RequestInit) => {
    postedBody = JSON.parse(String(init?.body));
    return Response.json({ items: [{ ref: { type: 'Route', id: 'r-1' }, revision: 1, properties: { id: 'r-1', name: 'Origin -> Dest' } }] });
  });
  const res = await external.followRequestRoute(connected.typed, 'req-42');
  assert.equal(res.items[0]?.ref.type, 'Route');
  assert.deepEqual(postedBody?.query, { type: 'Route', from: { object: { type: 'RideRequest', id: 'req-42' }, link: 'route' } });
});
