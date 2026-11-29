import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../apps/gateway/app.js';
import type { Config } from '../packages/core/config.js';
import { digest } from '../packages/core/identity.js';
import { luckinShopType, pickupOrderType } from '../packages/ontology/luckin.js';
import { Ontology } from '../packages/ontology/model.js';
import { compileMachineryExecution } from '../packages/ontology/process-definition.js';
import type { ObjectRef } from '../packages/ontology/schema.js';
import type { AgentDriver, AgentTool } from '../packages/runtime/agent.js';
import { Objects } from '../packages/runtime/objects.js';
import { OntologyClient } from '../packages/sdk/client.js';
import { LuckinMcp, luckinMcpEndpoint } from '../packages/sdk/luckin-mcp.js';
import { LuckinPA } from '../packages/sdk/luckin-pa.js';
import { assertOntologyGovernance, HIDDEN_PROVENANCE_PROPERTIES } from '../scripts/ontology-governance.js';
import { document, fixture, principal } from './fixture.js';

const EXPECTED_MACHINERY_BOUND_ACTIONS = [
  { action: 'SubmitLuckinPickup', subject: 'order', fromStates: ['previewed'] },
  { action: 'SubmitMcDonaldsDelivery', subject: 'order', fromStates: ['previewed'] },
  { action: 'AuthorizeEventTrip', subject: 'trip', fromStates: ['proposed'] },
  { action: 'ExecuteEventTrip', subject: 'trip', fromStates: ['authorized'] },
  { action: 'AuthorizeEventRegistration', subject: 'registration', fromStates: ['proposed'] },
  { action: 'ExecuteEventRegistration', subject: 'registration', fromStates: ['authorized'] },
] as const;

test('FoodServiceOrder and TravelBooking interfaces cover supplier orders and bookings with hidden provenance properties', () => {
  const model = new Ontology(document);
  assertOntologyGovernance(document, model);

  assert.equal(model.implements('LuckinPickupOrder', 'FoodServiceOrder'), true);
  assert.equal(model.implements('McDonaldsDeliveryOrder', 'FoodServiceOrder'), true);
  assert.deepEqual(
    new Set(model.concreteTypes('FoodServiceOrder')),
    new Set(['LuckinPickupOrder', 'McDonaldsDeliveryOrder']),
  );

  assert.equal(model.implements('FliggyHotelBooking', 'TravelBooking'), true);
  assert.equal(model.implements('FliggyFlightBooking', 'TravelBooking'), true);
  assert.deepEqual(
    new Set(model.concreteTypes('TravelBooking')),
    new Set(['FliggyHotelBooking', 'FliggyFlightBooking']),
  );

  let hiddenCount = 0;
  for (const type of [...document.objectTypes, ...document.interfaceTypes]) {
    for (const [propName, property] of Object.entries(type.properties)) {
      if (HIDDEN_PROVENANCE_PROPERTIES.has(propName)) {
        assert.equal(
          property.renderHints?.visibility,
          'hidden',
          `${type.apiName}.${propName} must have renderHints.visibility='hidden'`,
        );
        assert.ok(
          property.classification && property.classification.sensitivity !== 'PUBLIC',
          `${type.apiName}.${propName} must have non-public classification`,
        );
        hiddenCount++;
      }
    }
  }
  assert(hiddenCount > 0, 'Expected technical provenance properties to be marked hidden');

  const compiled = compileMachineryExecution(model);
  for (const expected of EXPECTED_MACHINERY_BOUND_ACTIONS) {
    const edges = compiled.byAction.get(expected.action) ?? [];
    assert(edges.length > 0, `Expected Machinery execution edges for ${expected.action}`);
    for (const edge of edges) {
      assert.equal(edge.execution.subject, expected.subject);
      assert(expected.fromStates.includes(edge.from as never), `Unexpected from state ${edge.from} on ${expected.action}`);
    }
  }
});

test('Actions.resolve maps FoodServiceOrder and TravelBooking interface actions to concrete actions', async () => {
  const f = await fixture();
  try {
    const luckinOrder: ObjectRef = { type: 'LuckinPickupOrder', id: 'luckin-1' };
    const mcdonaldsOrder: ObjectRef = { type: 'McDonaldsDeliveryOrder', id: 'mcd-1' };
    const hotelBooking: ObjectRef = { type: 'FliggyHotelBooking', id: 'hotel-1' };
    const flightBooking: ObjectRef = { type: 'FliggyFlightBooking', id: 'flight-1' };

    assert.deepEqual(
      f.capabilities.actions.resolve(f.access, f.model, {
        interface: { type: 'FoodServiceOrder', action: 'submit', object: luckinOrder },
        input: { order: luckinOrder },
      }),
      { action: 'SubmitLuckinPickup', input: { order: luckinOrder } },
    );
    assert.deepEqual(
      f.capabilities.actions.resolve(f.access, f.model, {
        interface: { type: 'FoodServiceOrder', action: 'submit', object: mcdonaldsOrder },
        input: { order: mcdonaldsOrder },
      }),
      { action: 'SubmitMcDonaldsDelivery', input: { order: mcdonaldsOrder } },
    );
    assert.deepEqual(
      f.capabilities.actions.resolve(f.access, f.model, {
        interface: { type: 'FoodServiceOrder', action: 'refresh', object: luckinOrder },
        input: { order: luckinOrder },
      }),
      { action: 'RefreshLuckinPickupStatus', input: { order: luckinOrder } },
    );
    assert.deepEqual(
      f.capabilities.actions.resolve(f.access, f.model, {
        interface: { type: 'FoodServiceOrder', action: 'refresh', object: mcdonaldsOrder },
        input: { order: mcdonaldsOrder },
      }),
      { action: 'RefreshMcDonaldsDeliveryStatus', input: { order: mcdonaldsOrder } },
    );
    assert.deepEqual(
      f.capabilities.actions.resolve(f.access, f.model, {
        interface: { type: 'TravelBooking', action: 'refresh', object: hotelBooking },
        input: { booking: hotelBooking },
      }),
      { action: 'RefreshFliggyHotelBooking', input: { booking: hotelBooking } },
    );
    assert.deepEqual(
      f.capabilities.actions.resolve(f.access, f.model, {
        interface: { type: 'TravelBooking', action: 'refresh', object: flightBooking },
        input: { booking: flightBooking },
      }),
      { action: 'RefreshFliggyFlightBooking', input: { booking: flightBooking } },
    );
  } finally {
    await f.close();
  }
});

const shopData = { deptId: 19, deptName: '瑞幸测试店', address: '测试大厦', latitude: 31.2, longitude: 121.5 };
const line = { productId: 129, sku: 'SKU-LATTE-HOT', quantity: 1 };
const originalOrder = '7639308439653908491';
const previewData = {
  shopInfo: shopData,
  discountPrice: 13.1,
  totalInitialPrice: 16,
  productInfoList: [{ productId: line.productId, skuCode: line.sku, name: '拿铁', amount: 1, additionDesc: '热' }],
  couponCodeList: ['provider-coupon-keep-on-pa'],
  aboutTime: 1794659133000,
};
const availableTools = {
  queryShopList: ['longitude', 'latitude', 'deptName'],
  searchProductForMcp: ['deptId', 'query', 'delivery'],
  previewOrder: ['deptId', 'productList'],
  createOrder: ['deptId', 'productList', 'longitude', 'latitude', 'couponCodeList', 'delivery'],
  queryOrderDetailInfo: ['orderId'],
} as const;

function luckinProvider() {
  const transport: typeof fetch = async (input, init) => {
    assert.equal(String(input), luckinMcpEndpoint);
    if (init?.method === 'GET') return new Response(null, { status: 405 });
    if (init?.method === 'DELETE') return new Response(null, { status: 200 });
    const envelope = JSON.parse(String(init?.body));
    if (envelope.method.startsWith('notifications/')) return new Response(null, { status: 202 });
    let result;
    if (envelope.method === 'initialize') {
      result = {
        protocolVersion: envelope.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'fixture', version: '1' },
      };
    } else if (envelope.method === 'tools/list') {
      result = {
        tools: Object.entries(availableTools).map(([name, keys]) => ({
          name,
          inputSchema: { type: 'object', properties: Object.fromEntries(keys.map(key => [key, {}])) },
        })),
      };
    } else if (envelope.method === 'tools/call') {
      const { name } = envelope.params;
      let data;
      if (name === 'previewOrder') data = previewData;
      if (name === 'createOrder') {
        data = {
          orderIdStr: originalOrder,
          needPay: true,
          discountPrice: 13.1,
          payOrderQrCodeUrl: 'https://m.lkcoffee.com/transfer/qrcode?token=keep-on-pa',
          payOrderUrl: 'weixin://private',
        };
      }
      assert(data, 'Unexpected tool ' + name);
      result = { content: [{ type: 'text', text: JSON.stringify({ code: 0, success: true, data }) }] };
    }
    return Response.json({ jsonrpc: '2.0', id: envelope.id, result });
  };
  return new LuckinMcp('luckin-test-token-without-access', transport);
}

class SubmitOnceAgent implements AgentDriver {
  readonly model = 'synthetic';
  async run(_prompt: string, tools: ReadonlyMap<string, AgentTool>) {
    const call = (name: string, input: Record<string, unknown>) => tools.get(name)!.invoke(input);
    const preview = await call('apply_action', { action: 'PreviewLuckinPickup', input: { shopId: 19, items: [line], currency: 'CNY' } });
    if ('waitingForPA' in (preview as object)) return;
    await call('apply_action', { action: 'SubmitLuckinPickup', input: { order: preview } });
    await call('complete_with_function', { function: 'readLuckinPickup', input: { order: preview } });
  }
}

test('Machinery execution rejects SubmitLuckinPickup on non-previewed order with a new requestId while preserving idempotent replay', async () => {
  const driver = new SubmitOnceAgent();
  const f = await fixture(driver);
  const local = await mkdtemp(join(tmpdir(), 'eigos-test-machinery-luckin-'));
  const provider = luckinProvider();
  const token = 'fixture-machinery-eigos-token-'.repeat(3);
  const config: Config = {
    DATABASE_URL: process.env.EIGOS_TEST_DATABASE_URL!,
    EIGOS_PG_SCHEMA: f.schema,
    HOST: '127.0.0.1',
    PORT: 0,
    PUBLIC_URL: 'http://127.0.0.1',
    EIGOS_AUTH_MODE: 'development',
    EIGOS_DEV_TOKEN: token,
    OAUTH_TENANT_CLAIM: 'tenant_id',
    EIGOS_SIGNUP: 'open',
    EIGOS_HARNESS_MODEL: 'synthetic',
    EIGOS_HARNESS_REASONING_EFFORT: 'low',
  };
  const server = createApp(config, f.db, f.source).app.listen(0, '127.0.0.1');
  const listening = await new Promise<{ port: number }>(resolve =>
    server.once('listening', () => resolve(server.address() as { port: number })),
  );
  const client = new OntologyClient({ baseUrl: 'http://127.0.0.1:' + listening.port, token });
  try {
    const task = await f.tasks.submit(principal, { requestId: 'luckin-machinery-check', message: '瑞幸测试店一杯热拿铁，自取' });
    assert(await f.worker.runOne());
    const pa = new LuckinPA({
      ontology: client,
      provider,
      localConnectionId: digest('fixture-machinery-pa'),
      privateDirectory: local,
      confirm: () => true,
    });
    await pa.answer(task.id);
    assert(await f.worker.runOne());
    await pa.answer(task.id, AbortSignal.timeout(5000), 'submit');
    assert(await f.worker.runOne());

    const terminal = await f.tasks.get(principal, task.id);
    assert.equal(terminal.state, 'completed');

    const graph = new Objects(f.db, f.model, f.access);
    const rows = (await graph.query({ type: pickupOrderType })).items;
    assert.equal(rows.length, 1);
    const order = rows[0]!.ref;
    assert.equal(rows[0]!.properties.state, 'awaiting_payment');
    const [shop] = await graph.follow(order, 'shop');
    assert.equal(shop?.ref.type, luckinShopType);

    // A new requestId on an already-submitted order is rejected declaratively by Machinery execution.
    await assert.rejects(
      f.capabilities.actions.apply(f.access, f.model, 'SubmitLuckinPickup', { order }, 'fresh-submit-after-awaiting-payment'),
      /The published Machinery transition is not available/,
    );

    // Replaying the original committed requestId still returns the original result without hitting Machinery rejection.
    const committed = await f.db.query<{ request_id: string }>(
      `SELECT request_id FROM ${f.db.schema}.actions WHERE owner=$1 AND action='SubmitLuckinPickup'`,
      [principal.owner],
    );
    assert.equal(committed.rowCount, 1);
    const replayed = await f.capabilities.actions.apply(
      f.access,
      f.model,
      'SubmitLuckinPickup',
      { order },
      committed.rows[0]!.request_id,
    );
    assert.deepEqual(replayed, order);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(local, { recursive: true, force: true });
    await f.close();
  }
});
