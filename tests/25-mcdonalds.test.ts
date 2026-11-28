import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture, principal } from './fixture.js';
import { createApp } from '../apps/gateway/app.js';
import type { Config } from '../packages/core/config.js';
import { digest } from '../packages/core/identity.js';
import type { AgentDriver, AgentTool } from '../packages/runtime/agent.js';
import { Objects } from '../packages/runtime/objects.js';
import { OntologyClient } from '../packages/sdk/client.js';
import { McDonaldsMcp, mcdonaldsMcpEndpoint } from '../packages/sdk/mcdonalds-mcp.js';
import { McDonaldsPA } from '../packages/sdk/mcdonalds-pa.js';
import {
  mcdonaldsCouponClaimType, mcdonaldsOrderType, mcdonaldsStoreType,
} from '../packages/ontology/mcdonalds.js';
import type { ObjectRef } from '../packages/ontology/schema.js';

const testToken = 'mcdonalds-test-token-without-access';
const storeCode = '1450001';
const beCode = '145000101';
const addressId = 'addr-sh-001';
const bigMacCode = 'PROD-BIGMAC-01';
const originalOrder = 'MCD202611280001';
const payUrl = 'https://pay.mcd.cn/h5/checkout?token=keep-on-pa';
const privatePhone = '13800138000';

const availableTools = {
  'campaign-calender': ['specifiedDate'],
  'available-coupons': [],
  'auto-bind-coupons': [],
  'query-my-coupons': ['page', 'pageSize'],
  'list-nutrition-foods': [],
  'delivery-query-addresses': [],
  'query-meals': ['storeCode', 'beCode'],
  'query-meal-detail': ['storeCode', 'beCode', 'productCode'],
  'calculate-price': ['storeCode', 'beCode', 'addressId', 'items', 'reservationDate'],
  'create-order': ['storeCode', 'beCode', 'addressId', 'items', 'reservationDate', 'couponCodes'],
  'query-order': ['orderId'],
} as const;

function provider() {
  let failCreate = false;
  let raisePrice = false;
  let changePreview = false;
  let echoToken = false;
  let orderStatus: string = 'WAIT_PAY';
  const calls: { name: string; input: Record<string, unknown> }[] = [];

  const transport: typeof fetch = async (input, init) => {
    assert.equal(String(input), new URL(mcdonaldsMcpEndpoint).href);
    assert.equal(new Headers(init?.headers).get('Authorization'), `Bearer ${testToken}`);
    if (init?.method === 'GET') return new Response(null, { status: 405 });
    if (init?.method === 'DELETE') return new Response(null, { status: 200 });
    const envelope = JSON.parse(String(init?.body));
    if (envelope.method.startsWith('notifications/')) return new Response(null, { status: 202 });
    let result;
    if (envelope.method === 'initialize') {
      result = {
        protocolVersion: envelope.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'mcd-fixture', version: '1' },
      };
    } else if (envelope.method === 'tools/list') {
      result = {
        tools: Object.entries(availableTools).map(([name, keys]) => ({
          name,
          inputSchema: { type: 'object', properties: Object.fromEntries(keys.map(key => [key, {}])) },
        })),
      };
    } else if (envelope.method === 'tools/call') {
      const { name, arguments: args } = envelope.params;
      calls.push({ name, input: args });
      if (echoToken) {
        return Response.json({
          jsonrpc: '2.0',
          id: envelope.id,
          result: { content: [{ type: 'text', text: `leaked ${testToken}` }] },
        });
      }
      if (name === 'campaign-calender') {
        result = {
          content: [{ type: 'text', text: '## 麦当劳活动日历\n- 麦麦省周五免费薯条\n- 1+1随心配 13.9元起' }],
        };
      } else if (name === 'available-coupons') {
        result = {
          content: [{ type: 'text', text: '- 巨无霸单品买一送一券\n- 麦辣鸡翅满减券' }],
        };
      } else if (name === 'auto-bind-coupons') {
        result = {
          content: [{
            type: 'text',
            text: JSON.stringify({
              code: 0,
              success: true,
              data: {
                claimedCount: 2,
                summary: '成功领取 2 张优惠券',
                coupons: [
                  { couponId: 'CPN-1', title: '巨无霸单品买一送一券', status: 'claimed' },
                  { couponId: 'CPN-2', title: '麦辣鸡翅满减券', status: 'claimed' },
                ],
              },
            }),
          }],
        };
      } else if (name === 'query-my-coupons') {
        result = {
          content: [{
            type: 'text',
            text: JSON.stringify({
              code: 0,
              success: true,
              data: {
                coupons: [{ couponId: 'CPN-1', title: '巨无霸单品买一送一券', validUntil: '2026-12-31' }],
              },
            }),
          }],
        };
      } else if (name === 'list-nutrition-foods') {
        result = {
          content: [{
            type: 'text',
            text: JSON.stringify({
              code: 0,
              success: true,
              data: {
                foods: [
                  { name: '巨无霸', energyKcal: 530, proteinGrams: 27, fatGrams: 28, carbohydrateGrams: 42, sodiumMg: 980 },
                  { name: '麦辣鸡腿汉堡', energyKcal: 570, proteinGrams: 25, fatGrams: 30, carbohydrateGrams: 50, sodiumMg: 1120 },
                ],
              },
            }),
          }],
        };
      } else if (name === 'delivery-query-addresses') {
        result = {
          content: [{
            type: 'text',
            text: JSON.stringify({
              code: 0,
              success: true,
              data: [{
                addressId,
                fullAddress: '上海市静安区南京西路测试大厦 10 楼',
                storeCode,
                beCode,
                storeName: '麦当劳静安测试餐厅',
                contactName: '测试用户',
                phone: privatePhone,
                city: '上海市',
                isDefault: true,
              }],
            }),
          }],
        };
      } else if (name === 'query-meals') {
        result = {
          content: [{
            type: 'text',
            text: JSON.stringify({
              code: 0,
              success: true,
              data: {
                categories: [{
                  name: '经典汉堡',
                  meals: [
                    { productCode: bigMacCode, name: '巨无霸', price: '26.50', originalPrice: '28.50', available: true },
                    { productCode: 'PROD-FRIES-M', name: '中薯条', price: '13.50', available: true },
                  ],
                }],
              },
            }),
          }],
        };
      } else if (name === 'query-meal-detail') {
        result = {
          content: [{
            type: 'text',
            text: JSON.stringify({
              code: 0,
              success: true,
              data: {
                productCode: bigMacCode,
                name: '巨无霸',
                description: '双层百分百纯牛肉饼配经典巨无霸酱',
                price: '26.50',
                components: [{
                  groupName: '配料调整',
                  options: [{ productCode: 'OPT-NO-PICKLE', name: '去酸黄瓜', surcharge: '0', selected: false }],
                }],
              },
            }),
          }],
        };
      } else if (name === 'calculate-price') {
        const payable = changePreview ? 3650 : 3450;
        result = {
          content: [{
            type: 'text',
            text: JSON.stringify({
              code: 0,
              success: true,
              data: {
                storeCode,
                beCode,
                storeName: '麦当劳静安测试餐厅',
                storeAddress: '上海市静安区测试路 88 号',
                addressId,
                deliveryAddress: '上海市静安区南京西路测试大厦 10 楼',
                items: [{ productCode: bigMacCode, name: '巨无霸', quantity: 1, price: 2650 }],
                productPrice: 2650,
                deliveryPrice: 900,
                originalPrice: 3550,
                discountPrice: changePreview ? 0 : 100,
                price: payable,
                couponCodes: ['CPN-KEEP-ON-PA'],
              },
            }),
          }],
        };
      } else if (name === 'create-order') {
        if (failCreate) throw new Error('Fixture lost reply after dispatch');
        result = {
          content: [{
            type: 'text',
            text: JSON.stringify({
              code: 0,
              success: true,
              data: {
                orderId: originalOrder,
                needPay: true,
                price: raisePrice ? 3650 : 3450,
                h5PayUrl: payUrl,
              },
            }),
          }],
        };
      } else if (name === 'query-order') {
        result = {
          content: [{
            type: 'text',
            text: JSON.stringify({
              code: 0,
              success: true,
              data: {
                orderId: originalOrder,
                orderStatus,
                statusDesc: orderStatus,
                pickupCode: 'M208',
              },
            }),
          }],
        };
      } else {
        assert.fail('Unexpected tool ' + name);
      }
    }
    return Response.json({ jsonrpc: '2.0', id: envelope.id, result });
  };

  const client = new McDonaldsMcp(testToken, transport);
  return {
    client,
    calls,
    loseCreate: () => { failCreate = true; },
    raisePrice: () => { raisePrice = true; },
    changePreview: () => { changePreview = true; },
    echoToken: () => { echoToken = true; },
    setStatus: (status: string) => { orderStatus = status; },
  };
}

class McDonaldsAgent implements AgentDriver {
  readonly model = 'synthetic';
  mode: 'delivery' | 'refresh' | 'claim' | 'reads' = 'delivery';
  followUp?: ObjectRef;

  async run(_prompt: string, tools: ReadonlyMap<string, AgentTool>) {
    const call = (name: string, input: Record<string, unknown>) => tools.get(name)!.invoke(input);
    if (this.mode === 'reads') {
      const addresses = await call('evaluate_function', { function: 'listMcDonaldsDeliveryAddresses', input: {} });
      if ('waitingForPA' in (addresses as object)) return;
      const campaigns = await call('evaluate_function', { function: 'readMcDonaldsCampaigns', input: { specifiedDate: '2026-11-28' } });
      if ('waitingForPA' in (campaigns as object)) return;
      await call('complete_with_function', { function: 'listMcDonaldsMeals', input: { storeCode, beCode, query: '巨无霸' } });
      return;
    }
    if (this.mode === 'claim') {
      const claim = await call('apply_action', { action: 'ClaimMcDonaldsCoupons', input: { reason: '领取麦麦省周五券' } });
      if ('waitingForPA' in (claim as object)) return;
      await call('complete_with_function', { function: 'readMcDonaldsCouponClaim', input: { claim } });
      return;
    }
    if (this.mode === 'refresh' && this.followUp) {
      const input = { order: this.followUp };
      const refreshed = await call('apply_action', { action: 'RefreshMcDonaldsDeliveryStatus', input });
      if ('waitingForPA' in (refreshed as object)) return;
      await call('complete_with_function', { function: 'readMcDonaldsDelivery', input });
      return;
    }
    const preview = await call('apply_action', {
      action: 'PreviewMcDonaldsDelivery',
      input: { storeCode, beCode, addressId, items: [{ productCode: bigMacCode, quantity: 1 }], currency: 'CNY' },
    });
    if ('waitingForPA' in (preview as object)) return;
    await call('apply_action', { action: 'SubmitMcDonaldsDelivery', input: { order: preview } });
    await call('complete_with_function', { function: 'readMcDonaldsDelivery', input: { order: preview } });
  }
}

test('McDonald’s McDelivery confirms on PA, pins merchant receipt, keeps payment/phone on PA and logs Machinery state transitions', async () => {
  const driver = new McDonaldsAgent(), f = await fixture(driver);
  const local = await mkdtemp(join(tmpdir(), 'eigos-test-mcd-'));
  const supply = provider();
  const token = 'fixture-mcdonalds-eigos-token-'.repeat(3);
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
    server.once('listening', () => resolve(server.address() as { port: number })));
  const client = new OntologyClient({ baseUrl: 'http://127.0.0.1:' + listening.port, token });

  try {
    // Direct Action outside authenticated PA task is rejected.
    await assert.rejects(
      client.apply({
        action: 'PreviewMcDonaldsDelivery',
        requestId: 'direct',
        input: { storeCode, beCode, addressId, items: [{ productCode: bigMacCode, quantity: 1 }], currency: 'CNY' },
      }),
      /original authenticated PA task/,
    );

    let approvals = 0;
    let couponApprovals = 0;
    const pa = new McDonaldsPA({
      ontology: client,
      provider: supply.client,
      localConnectionId: digest('fixture-mcd-pa'),
      privateDirectory: local,
      confirm: async ({ quote }) => {
        approvals++;
        assert.equal(quote.store.storeCode, storeCode);
        assert.equal(quote.items[0]?.name, '巨无霸');
        assert.equal(quote.deliveryFeeMinor, 900);
        assert.equal(quote.totalMinor, 3450);
        return true;
      },
      confirmClaim: async ({ reason }) => {
        couponApprovals++;
        assert.equal(reason, '领取麦麦省周五券');
        return true;
      },
    });

    // 1. Read-only flow: addresses (phone stripped), Markdown campaign calendar, filtered menu.
    driver.mode = 'reads';
    const readTask = await f.tasks.submit(principal, { requestId: 'mcd-reads', message: '查麦当劳配送地址、活动日历和巨无霸菜单' });
    for (let step = 0; step < 3; step++) {
      assert(await f.worker.runOne());
      await pa.answer(readTask.id);
    }
    assert(await f.worker.runOne());
    const readDone = await f.tasks.get(principal, readTask.id);
    assert.equal(readDone.state, 'completed');
    assert.doesNotMatch(JSON.stringify(readDone), new RegExp(privatePhone));
    const mealsResult = readDone.result as { data: { productCode: string; priceMinor: number }[] };
    assert.equal(mealsResult.data.length, 1);
    assert.equal(mealsResult.data[0]?.productCode, bigMacCode);
    assert.equal(mealsResult.data[0]?.priceMinor, 2650);

    // 2. Direct SDK read checks for nutrition, coupons and meal detail.
    const nutrition = await supply.client.nutritionFoods({ query: '巨无霸' }, AbortSignal.timeout(5000));
    assert.equal(nutrition.items.length, 1);
    assert.equal(nutrition.items[0]?.energyKcal, 530);
    const available = await supply.client.availableCoupons(AbortSignal.timeout(5000));
    assert.equal(available.coupons.length, 2);
    const mine = await supply.client.myCoupons({ page: 1, pageSize: 10 }, AbortSignal.timeout(5000));
    assert.equal(mine.coupons[0]?.couponId, 'CPN-1');
    const detail = await supply.client.mealDetail({ storeCode, beCode, productCode: bigMacCode }, AbortSignal.timeout(5000));
    assert.equal(detail.components[0]?.options[0]?.productCode, 'OPT-NO-PICKLE');

    // 3. Coupon claim requires explicit claim mode + confirmation.
    driver.mode = 'claim';
    const claimTask = await f.tasks.submit(principal, { requestId: 'mcd-claim', message: '帮我领取麦当劳优惠券' });
    assert(await f.worker.runOne());
    await assert.rejects(pa.answer(claimTask.id), /confirm coupon binding/);
    await pa.answer(claimTask.id, AbortSignal.timeout(5000), 'claim');
    assert(await f.worker.runOne());
    const claimDone = await f.tasks.get(principal, claimTask.id);
    assert.equal(claimDone.state, 'completed');
    assert.equal(couponApprovals, 1);
    const graph = new Objects(f.db, f.model, f.access);
    const claims = (await graph.query({ type: mcdonaldsCouponClaimType })).items;
    assert.equal(claims.length, 1);
    assert.equal(claims[0]?.properties.claimedCount, 2);

    // 4. Full McDelivery preview -> PA confirmation -> create-order -> readback.
    driver.mode = 'delivery';
    supply.calls.length = 0;
    const orderTask = await f.tasks.submit(principal, { requestId: 'mcd-order', message: '麦乐送点一份巨无霸' });
    assert(await f.worker.runOne());
    const first = await f.tasks.get(principal, orderTask.id);
    assert.equal((first.result as { capability: string }).capability, 'mcdonalds.delivery.preview');
    await pa.answer(orderTask.id);
    assert(await f.worker.runOne());
    const waiting = await f.tasks.get(principal, orderTask.id);
    assert.equal((waiting.result as { capability: string }).capability, 'mcdonalds.delivery.create');
    await assert.rejects(pa.answer(orderTask.id), /present this exact McDonald’s preview/);
    assert.deepEqual(supply.calls.map(c => c.name), ['calculate-price']);

    const placement = await pa.answer(orderTask.id, AbortSignal.timeout(5000), 'submit');
    assert.equal(placement.paymentLink, payUrl);
    assert.equal(placement.priceChanged, false);
    assert.equal(approvals, 1);
    assert.deepEqual(supply.calls.map(c => c.name), ['calculate-price', 'calculate-price', 'create-order']);
    assert.deepEqual(supply.calls[2]!.input, {
      storeCode,
      beCode,
      addressId,
      items: [{ productCode: bigMacCode, quantity: 1 }],
      couponCodes: ['CPN-KEEP-ON-PA'],
    });
    assert(await f.worker.runOne());
    const terminal = await f.tasks.get(principal, orderTask.id);
    assert.equal(terminal.state, 'completed');

    const rows = (await graph.query({ type: mcdonaldsOrderType })).items;
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.properties.merchantOrderId, originalOrder);
    assert.equal(rows[0]?.properties.state, 'awaiting_payment');
    assert.equal(rows[0]?.properties.merchantAmountMinor, 3450);
    assert.doesNotMatch(JSON.stringify([terminal.result, rows, placement.continuation]), /keep-on-pa|h5PayUrl|CPN-KEEP-ON-PA/);
    assert.deepEqual((await f.db.query(`SELECT (SELECT count(*)::int FROM ${f.db.schema}.scenarios) scenarios,
      (SELECT count(*)::int FROM ${f.db.schema}.scheduled_actions) scheduled`)).rows[0], { scenarios: 0, scheduled: 0 });
    assert.equal((await supply.client.status(originalOrder, AbortSignal.timeout(5000))).pickupCode, null);

    const order = rows[0]!.ref;
    const [store] = await graph.follow(order, 'store');
    assert.equal(store?.ref.type, mcdonaldsStoreType);
    assert.equal(store?.properties.storeCode, storeCode);
    assert.deepEqual((await graph.follow(store!.ref, 'deliveryOrders')).map(row => row.ref), [order]);

    // 5. Status refresh advances forward only and records Machinery state logs.
    driver.mode = 'refresh';
    driver.followUp = order;
    const refresh = async (status: string) => {
      supply.setStatus(status);
      const followUp = await f.tasks.submit(principal, { requestId: `mcd-status-${status}`, message: '查询原麦乐送订单状态' });
      assert(await f.worker.runOne());
      const pending = (await f.tasks.get(principal, followUp.id)).result as { capability: string; input: unknown };
      assert.equal(pending.capability, 'mcdonalds.delivery.status');
      assert.deepEqual(pending.input, { orderId: originalOrder });
      await pa.answer(followUp.id);
      assert(await f.worker.runOne());
      assert.equal((await f.tasks.get(principal, followUp.id)).state, 'completed');
      return followUp.id;
    };
    const preparing = await refresh('PREPARING');
    const delivering = await refresh('DELIVERING');
    assert.equal((await supply.client.status(originalOrder, AbortSignal.timeout(5000))).pickupCode, 'M208');
    await refresh('PLACED'); // Stale backwards provider status must be ignored.
    assert.equal((await graph.read(order)).properties.state, 'delivering');
    const completed = await refresh('COMPLETED');
    assert.equal((await graph.read(order)).properties.state, 'completed');

    const logs = await graph.follow(order, 'stateLogs');
    assert.deepEqual(logs.map(({ properties: { newState, action, taskId } }) => [newState, action, taskId]), [
      ['previewed', 'PreviewMcDonaldsDelivery', orderTask.id],
      ['awaiting_payment', 'SubmitMcDonaldsDelivery', orderTask.id],
      ['preparing', 'RefreshMcDonaldsDeliveryStatus', preparing],
      ['delivering', 'RefreshMcDonaldsDeliveryStatus', delivering],
      ['completed', 'RefreshMcDonaldsDeliveryStatus', completed],
    ]);
    assert.equal(supply.calls.filter(call => call.name === 'create-order').length, 1);
    assert.doesNotMatch(JSON.stringify([logs, await graph.read(order)]), /M208|keep-on-pa|h5PayUrl/);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(local, { recursive: true, force: true });
    await f.close();
  }
});

async function localApproval(supply: ReturnType<typeof provider>, directory: string) {
  const taskId = '42879d60-7b55-4dba-b580-acf5df53185f';
  const requestId = 'ae3cb555-0206-46e3-b79f-9bc990ef56d8';
  const localConnectionId = digest('second-mcd-fixture');
  const { quote } = await supply.client.preview(
    { storeCode, beCode, addressId, items: [{ productCode: bigMacCode, quantity: 1 }], currency: 'CNY' },
    AbortSignal.timeout(5000),
  );
  const result = {
    kind: 'pa-request',
    taskId,
    requestId,
    capability: 'mcdonalds.delivery.create',
    input: {
      order: { type: mcdonaldsOrderType, id: 'original' },
      quote,
      quoteDigest: digest(quote),
      connectionRef: supply.client.connectionRef(localConnectionId),
      expiresAt: new Date(Date.now() + 240000).toISOString(),
    },
  };
  const responses: unknown[] = [];
  const ontology = {
    async request<T>(_path: string, body?: unknown) {
      if (body) responses.push(body);
      return { id: taskId, state: 'input-required', result } as T;
    },
  };
  const pa = new McDonaldsPA({
    ontology,
    provider: supply.client,
    privateDirectory: directory,
    localConnectionId,
    confirm: () => true,
  });
  return { call: () => pa.answer(taskId, AbortSignal.timeout(5000), 'submit'), responses };
}

test('PA never retries a lost McDonald’s create-order response, replays saved receipt, and blocks token echo or price drift', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'eigos-test-mcd-loss-'));
  const healthy = await mkdtemp(join(tmpdir(), 'eigos-test-mcd-replay-'));
  const distinct = await mkdtemp(join(tmpdir(), 'eigos-test-mcd-drift-'));
  try {
    // Lost create-order reply locks the local journal and never retries.
    const lost = provider(), waiting = await localApproval(lost, directory);
    lost.loseCreate();
    await assert.rejects(waiting.call(), /could not be verified/);
    await assert.rejects(waiting.call(), /original McDonald’s submission is unresolved/);
    assert.equal(lost.calls.filter(c => c.name === 'create-order').length, 1);
    assert.equal(waiting.responses.length, 0);

    // Lost EIGOS reply replays the exact saved receipt with a single create-order dispatch.
    const ok = provider(), saved = await localApproval(ok, healthy);
    const first = await saved.call(), second = await saved.call();
    assert.equal(first.paymentLink, second.paymentLink);
    assert.deepEqual(saved.responses[0], saved.responses[1]);
    assert.equal(ok.calls.filter(c => c.name === 'create-order').length, 1);

    // Pre-dispatch price drift aborts without calling create-order.
    const willChange = provider(), review = await localApproval(willChange, distinct);
    willChange.changePreview();
    await review.call();
    assert.equal(willChange.calls.filter(c => c.name === 'create-order').length, 0);
    assert.deepEqual((review.responses[0] as { response: unknown }).response, { status: 'changed' });

    // Token echo from upstream is rejected.
    const leaky = provider();
    leaky.echoToken();
    await assert.rejects(leaky.client.availableCoupons(AbortSignal.timeout(5000)), /could not be verified/);
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(healthy, { recursive: true, force: true });
    await rm(distinct, { recursive: true, force: true });
  }
});

test('a McDonald’s price change reported after creation preserves the original order ID and withholds its payment link', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'eigos-test-mcd-price-'));
  try {
    const supply = provider(), waiting = await localApproval(supply, directory);
    supply.raisePrice();
    const result = await waiting.call();
    assert.equal(result.priceChanged, true);
    assert.equal(result.paymentLink, undefined);
    const sent = (waiting.responses[0] as { response: { data: { orderId: string; totalMinor: number } } }).response.data;
    assert.equal(sent.orderId, originalOrder);
    assert.equal(sent.totalMinor, 3650);
    assert.equal(supply.calls.filter(c => c.name === 'create-order').length, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
