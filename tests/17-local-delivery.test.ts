import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../apps/gateway/app.js';
import { readConfig } from '../packages/core/config.js';
import { deliveryAddressNames, personalDeliveryAddressesRole } from '../packages/ontology/delivery-addresses.js';
import {
  localDeliveryAddressedSearchRead, localDeliveryInquiryInterface, localDeliverySearchRead,
  localDeliverySearchType, localDeliveryServices, type LocalDeliveryProvider,
} from '../packages/ontology/local-delivery.js';
import type { ObjectRef } from '../packages/ontology/schema.js';
import { Access, setGrants } from '../packages/runtime/access.js';
import { Objects } from '../packages/runtime/objects.js';
import { objectPolicySchema } from '../packages/runtime/security.js';
import { fixture, principal } from './fixture.js';

test('local delivery Actions retain only owner-bound search results and report listing and inventory evidence separately', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'eigos-local-delivery-'));
  const bearer = 'delivery-local-fixture-token-at-least-32', addressRef = 'f'.repeat(64);
  const accounts = { taobao: '4ee50433-6d87-4adb-9775-9cda669c00d1', hema: 'e4da3d57-9284-4737-99e5-92299854ab37' };
  const productRef = '56f48383-6a87-4adb-9775-9cda669c00d1';
  const paths = { TaobaoInstantDelivery: join(directory, 'taobao.json'), Hema: join(directory, 'hema.json') };
  const tokens = { TaobaoInstantDelivery: randomBytes(32).toString('base64url'), Hema: randomBytes(32).toString('base64url') };
  const [, hemaBinding] = await Promise.all((['TaobaoInstantDelivery', 'Hema'] as const).map(async provider => {
    const tokenFile = join(directory, provider + '.token'), token = tokens[provider], port = provider === 'Hema' ? 43816 : 43815;
    await writeFile(tokenFile, token, { mode: 0o600 });
    const binding = { owner: principal.owner, provider, active: true, accountRef: accounts[localDeliveryServices[provider].platformId],
      port, tokenFile, tokenSha256: createHash('sha256').update(token).digest('hex'), expiresAt: new Date(Date.now() + 3600000).toISOString() };
    await writeFile(paths[provider], JSON.stringify([binding]), { mode: 0o600 });
    return binding;
  }));

  const otherAddressRef = 'e'.repeat(64), homeAddress = '上海市虚构区青禾示例路8号', otherAddress = '上海市虚构区云端示例路4号';
  let hemaBlocked = false, taobaoSelection = addressRef, changeSelectionOnCatalog = false;
  const calls: string[] = [];
  const listed = { id: 'sku1', name: '鲜牛奶 950ml', price: '7.90', availability: 'unknown' };
  const provider = async (url: URL | RequestInfo, init?: RequestInit) => {
    assert.match(String(url), /^http:\/\/127\.0\.0\.1:4381[56]\/host$/);
    const source = String(url).includes(':43816/') ? 'Hema' : 'TaobaoInstantDelivery';
    assert.equal(init?.redirect, 'error');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer ' + tokens[source]);
    const request = JSON.parse(String(init?.body));
    if (request.method === 'notifications/initialized') return new Response(null, { status: 202 });
    const reply = (result: unknown) => Response.json({ jsonrpc: '2.0', id: request.id, result });
    if (request.method === 'initialize') return reply({
      protocolVersion: request.params.protocolVersion, serverInfo: { name: 'waimai-test', version: '1' }, capabilities: { tools: {} },
    });
    assert.equal(request.method, 'tools/call');
    const { name, arguments: args } = request.params;
    calls.push(name);
    const platformId = name === 'account_cross_search' ? args.accounts[0].platformId : args.platformId;
    assert.equal(platformId, localDeliveryServices[source].platformId);
    const data = (value: unknown) => reply({ content: [{ type: 'text', text: JSON.stringify({ success: true, data: value }) }] });
    if (name === 'account_addresses') return data({ platformId,
      selectedRef: platformId === 'taobao' ? taobaoSelection : addressRef,
      addresses: [
        { ref: addressRef, label: '家', address: homeAddress, usable: true, contact: 'PRIVATE_TEST_NAME', maskedPhone: 'PRIVATE_TEST_PHONE' },
        { ref: otherAddressRef, label: '其他', address: otherAddress, usable: true },
        { ref: 'd'.repeat(64), label: '', address: '', usable: false },
      ],
    });
    if (name === 'account_cross_search') {
      const { keyword, accounts: [owner] } = args;
      const hema = owner.platformId === 'hema', searchedAddress = hema ? addressRef : taobaoSelection;
      if (changeSelectionOnCatalog && !hema) taobaoSelection = otherAddressRef;
      assert.deepEqual(args.accounts, [{ platformId: hema ? 'hema' : 'taobao', accountRef: accounts[hema ? 'hema' : 'taobao'] }]);
      if (hema && hemaBlocked) return data({ keyword, platforms: [{ ...owner, scope: 'unavailable', state: 'error', groups: [],
        error: { code: 'login-failed', message: '盒马要求人工验证，请在官方客户端完成后重试' } }] });
      return data({ keyword, platforms: [{ ...owner, scope: hema ? 'delivery-stores' : 'platform', state: hema ? 'ready' : 'partial', groups: [
        { shopId: hema ? 'store1' : 'platform', shopName: hema ? '盒马测试店' : '', addressRef: searchedAddress, state: 'ready', hasMore: !hema,
          items: [hema ? { ...listed, priceUnit: '瓶', productRef, availability: 'available' }
            : { ...listed, shopId: 'store1', shopName: '盒马鲜生（闪购店铺）', shopIsRetail: true }],
        },
      ] }] });
    }
    if (name === 'account_retail_resolve_search') {
      assert.deepEqual(args, { platformId: 'taobao', accountRef: accounts.taobao, addressRef, shopId: 'store1', itemId: 'sku1', keyword: '牛奶' });
      return reply({ isError: true, content: [{ type: 'text', text: '{"success":false,"code":"verification-required"}' }] });
    }
    if (name === 'account_product_detail') {
      assert.deepEqual(args, { platformId: 'hema', accountRef: accounts.hema, addressRef, productRef });
      return data({ platformId: 'hema', shopId: 'store1', addressRef, productRef, product: {
        id: 'sku1', available: true, variants: [{ name: '950ml', stockQuantity: 4, saleUnit: '瓶' }],
      } });
    }
    if (name === 'account_nearby_shops') {
      assert.deepEqual(args, { platformId: 'taobao', accountRef: accounts.taobao });
      return data({ platformId: 'taobao', scope: 'nearby-recommendations', nextCursor: null, shops: [{ id: 'store1', name: '闪购测试店' }] });
    }
    assert.equal(name, 'account_probe_menu');
    assert.deepEqual(args, { platformId: 'taobao', accountRef: accounts.taobao, shopId: 'store1' });
    return data({ platformId: 'taobao', shopId: 'store1', categories: [{ items: [listed] }] });
  };

  const f = await fixture({
    model: 'addressed-search-fixture',
    async run(prompt, tools) {
      assert.doesNotMatch(prompt, /青禾示例路|云端示例路/);
      assert.match(prompt, /searchAt/);
      const [places] = await tools.get('query_ontology')!.invoke({
        queries: [{ type: 'PersonalPlace', where: { role: 'home' }, select: ['id', 'name', 'role'] }],
      }) as [{ items: { ref: ObjectRef; properties: Record<string, unknown> }[] }];
      const [home] = places.items;
      assert(home);
      assert.deepEqual(Object.keys(home.properties).sort(), ['id', 'name', 'role']);
      await tools.get('complete_with_action')!.invoke({
        action: {
          interface: { type: localDeliveryInquiryInterface, implementation: localDeliverySearchType, action: 'searchAt' },
          input: { provider: 'TaobaoInstantDelivery', query: '牛奶', destination: { source: 'personal', place: home.ref } },
        },
        read: { function: localDeliveryAddressedSearchRead, resultParameter: 'search' },
      });
    },
  }, undefined, undefined, undefined, { localDelivery: paths, localDeliveryFetch: provider });
  const config = readConfig({
    DATABASE_URL: process.env.EIGOS_TEST_DATABASE_URL, EIGOS_AUTH_MODE: 'development',
    EIGOS_DEV_TOKEN: bearer, EIGOS_TAOBAO_INSTANT_DELIVERY_CONNECTION_FILE: paths.TaobaoInstantDelivery,
    EIGOS_HEMA_CONNECTION_FILE: paths.Hema,
  });
  const gateway = createApp(config, f.db, f.source, undefined, {}, { localDeliveryFetch: provider });
  const server = gateway.app.listen(0, '127.0.0.1');
  try {
    // Verify provider-neutral Interface & unified ObjectType without pseudo-FK properties.
    assert(f.model.interfaces.has(localDeliveryInquiryInterface));
    assert(!f.model.interfaces.has('InstantDeliveryInquiry'));
    assert(!f.model.interfaces.has('GroceryDeliveryInquiry'));
    assert(!f.model.objects.has('TaobaoInstantDeliverySearch'));
    assert(!f.model.objects.has('HemaProductSearch'));
    const searchSchema = f.model.object(localDeliverySearchType);
    assert(!('deliveryAddressKey' in searchSchema.properties));
    assert(!('personalPlaceVersionKey' in searchSchema.properties));

    await once(server, 'listening');
    const address = server.address();
    assert(address && typeof address !== 'string');
    const invoke = async (name: string, args: unknown) => {
      const response = await fetch('http://127.0.0.1:' + address.port + '/mcp', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      });
      assert.equal(response.status, 200);
      return (await response.json()).result;
    };
    const payload = (result: { structuredContent?: unknown; content: { text: string }[] }) =>
      result.structuredContent ?? JSON.parse(result.content[0]!.text);
    const complete = async (providerName: LocalDeliveryProvider, input: Record<string, unknown>, id: string, addressed = false) => {
      const result = await invoke('complete_with_action', {
        requestId: id,
        action: {
          interface: { type: localDeliveryInquiryInterface, implementation: localDeliverySearchType, action: addressed ? 'searchAt' : 'search' },
          input: { provider: providerName, ...input },
        },
        read: { function: addressed ? localDeliveryAddressedSearchRead : localDeliverySearchRead, resultParameter: 'search' },
      });
      assert.notEqual(result.isError, true, result.content?.[0]?.text);
      const value = payload(result);
      const serialized = JSON.stringify(value);
      for (const secret of [...Object.values(tokens), addressRef, productRef, accounts.hema, accounts.taobao, homeAddress, otherAddress])
        assert.equal(serialized.includes(secret), false);
      return value;
    };
    const instant = await complete('TaobaoInstantDelivery', { query: '牛奶' }, 'instant');
    assert.deepEqual(instant.items[0], {
      merchantId: 'store1', itemId: 'sku1', merchantName: '盒马鲜生（闪购店铺）', listedPriceMinor: 790, priceUnit: null, name: listed.name,
      stockQuantity: null, stockEvidence: 'verification_required', variants: [], availability: 'unknown',
    });
    assert.equal(instant.provider, 'TaobaoInstantDelivery');
    assert.equal(instant.search.type, localDeliverySearchType);
    assert.equal(instant.evidence, 'provider_mock');
    assert.equal(instant.complete, false);
    assert.deepEqual(await complete('TaobaoInstantDelivery', { query: '牛奶' }, 'instant'), instant);
    assert.deepEqual(calls, ['account_cross_search', 'account_retail_resolve_search']);

    const hema = await complete('Hema', { query: '牛奶' }, 'hema');
    assert.equal(hema.provider, 'Hema');
    assert.equal(hema.search.type, localDeliverySearchType);
    assert.equal(hema.items[0].stockQuantity, 4);
    assert.equal(hema.items[0].stockEvidence, 'verified');
    assert.deepEqual(hema.items[0].variants, [{ name: '950ml', quantity: 4, saleUnit: '瓶' }]);
    hemaBlocked = true;
    const blocked = await complete('Hema', { query: '鸡蛋' }, 'hema-blocked');
    assert.equal(blocked.status, 'verification_required');
    assert.equal(blocked.complete, false);
    assert.deepEqual(blocked.items, []);

    const stores = await complete('TaobaoInstantDelivery', { mode: 'stores' }, 'stores');
    assert.deepEqual(stores.stores, [{ merchantId: 'store1', name: '闪购测试店' }]);
    const menu = await complete('TaobaoInstantDelivery', { mode: 'menu', merchantId: 'store1' }, 'menu');
    assert.equal(menu.items[0].listedPriceMinor, 790);
    assert.equal(menu.items[0].stockQuantity, null);

    const names = deliveryAddressNames('TaobaoInstantDelivery');
    const list = await invoke('evaluate_ontology', { function: names.list, input: {} });
    assert.notEqual(list.isError, true, list.content?.[0]?.text);
    const { addresses } = payload(list);
    assert.deepEqual(addresses.map(({ address, selected }: { address: string; selected: boolean }) => [address, selected]),
      [[homeAddress, true], [otherAddress, false]]);
    assert.doesNotMatch(JSON.stringify(addresses), /PRIVATE_TEST|f{64}|e{64}/);
    const save = (address: string, expectedRevision: number, requestId: string) => invoke('apply_ontology_action', {
      action: 'SavePersonalPlace', requestId, input: { role: 'home', address, city: '上海市', confirmed: true, expectedRevision },
    });
    const saved = await save(homeAddress, 0, 'save-home');
    assert.notEqual(saved.isError, true, saved.content?.[0]?.text);
    const place: ObjectRef = payload(saved);
    const bindInput = { place, addressKey: addresses[0].addressKey, expectedRevision: 1, confirmed: true };
    const bound = await invoke('apply_ontology_action', { action: names.bind, requestId: 'bind-home', input: bindInput });
    assert.notEqual(bound.isError, true, bound.content?.[0]?.text);
    const deliveryAddress: ObjectRef = payload(bound);
    const destination = { source: 'personal', place };
    const home = await complete('TaobaoInstantDelivery', { query: '牛奶', destination }, 'home-search', true);
    assert.deepEqual(home.deliveryAddress, deliveryAddress);
    const graph = new Objects(f.db, f.model, f.access);
    const [firstVersion] = await graph.follow(place, 'currentVersion');
    assert(firstVersion);
    assert.deepEqual((await graph.follow(firstVersion.ref, personalDeliveryAddressesRole)).map(row => row.ref), [deliveryAddress]);
    assert.deepEqual((await graph.follow(home.search, 'personalPlaceVersion')).map(row => row.ref), [firstVersion.ref]);
    assert.deepEqual((await graph.follow(home.search, 'deliveryAddress', localDeliveryInquiryInterface)).map(row => row.ref), [deliveryAddress]);

    const task = await f.tasks.submit(principal, { requestId: 'deliver-home', message: '淘宝闪购送到我家，帮我查牛奶库存' });
    await f.worker.runOne();
    const taskResult = await f.tasks.get(principal, task.id);
    assert.equal(taskResult.state, 'completed', taskResult.error ?? JSON.stringify(taskResult.result));
    assert.deepEqual((taskResult.result as { deliveryAddress: ObjectRef }).deliveryAddress, deliveryAddress);

    // An unrelated supplier address cannot substitute for the address the user linked.
    taobaoSelection = otherAddressRef;
    const requireHome = (requestId: string) => invoke('complete_with_action', {
      requestId,
      action: {
        interface: { type: localDeliveryInquiryInterface, implementation: localDeliverySearchType, action: 'searchAt' },
        input: { provider: 'TaobaoInstantDelivery', query: '牛奶', destination },
      },
      read: { function: localDeliveryAddressedSearchRead, resultParameter: 'search' },
    });
    const beforeMismatch = calls.length;
    const mismatch = await requireHome('wrong-address');
    assert.equal(mismatch.isError, true);
    assert.match(mismatch.content[0].text, /not linked to this personal place/);
    assert.deepEqual(calls.slice(beforeMismatch), ['account_addresses']);

    taobaoSelection = addressRef;
    changeSelectionOnCatalog = true;
    const changed = await complete('TaobaoInstantDelivery', { query: '牛奶', destination }, 'changed-address', true);
    assert.equal(changed.status, 'address_required');
    assert.equal(changed.deliveryAddress, null);
    assert.deepEqual(changed.items, []);
    changeSelectionOnCatalog = false;
    taobaoSelection = addressRef;

    const policy = objectPolicySchema.parse({ read: { all: [{ op: 'equals', property: 'provider', value: 'Hema' }] } });
    await f.db.query(`INSERT INTO ${f.schema}.object_policies (ontology,type,policy) VALUES($1,$2,$3)`,
      ['Eigos', 'ProviderDeliveryAddress', policy]);
    const hidden = new Objects(f.db, f.model, await Access.load(f.db, principal));
    assert.deepEqual(await hidden.follow(firstVersion.ref, personalDeliveryAddressesRole), []);
    const moved = await save(otherAddress, 1, 'move-home');
    assert.notEqual(moved.isError, true, moved.content?.[0]?.text);
    await f.db.query(`DELETE FROM ${f.schema}.object_policies WHERE ontology=$1 AND type=$2`,
      ['Eigos', 'ProviderDeliveryAddress']);
    const [newVersion] = await graph.follow(place, 'currentVersion');
    assert.equal(newVersion?.properties.address, otherAddress);
    assert.deepEqual(await graph.follow(newVersion!.ref, personalDeliveryAddressesRole), []);
    assert.deepEqual((await graph.follow(firstVersion.ref, personalDeliveryAddressesRole)).map(row => row.ref), [deliveryAddress]);
    const oldAddress = await requireHome('old-address-after-policy-restored');
    assert.equal(oldAddress.isError, true);
    assert.match(oldAddress.content[0].text, /not linked to this personal place/);
    assert.deepEqual((await graph.follow(home.search, 'deliveryAddress')).map(row => row.ref), [deliveryAddress]);
    const staleBind = await invoke('apply_ontology_action', { action: names.bind, requestId: 'stale-bind', input: bindInput });
    assert.equal(staleBind.isError, true);
    assert.match(staleBind.content[0].text, /changed after review/);

    const action = instant.search as ObjectRef;
    // An inactive or misconfigured Taobao file cannot switch the request to the Hema account.
    const before = calls.length;
    await writeFile(paths.TaobaoInstantDelivery, JSON.stringify([hemaBinding]), { mode: 0o600 });
    const revoked = await invoke('evaluate_ontology', { function: localDeliverySearchRead, input: { search: action } });
    assert.equal(revoked.isError, true);
    assert.match(revoked.content[0].text, /active owner-bound.*TaobaoInstantDelivery/);
    assert.equal(calls.length, before);
    hemaBlocked = false;
    assert.equal((await complete('Hema', { query: '牛奶' }, 'hema-after-taobao-revocation')).items[0].stockQuantity, 4);

    // Revoking Taobao source permission blocks Taobao reads while leaving Hema authorized.
    await setGrants(f.db, principal.owner, [
      { resource: 'Eigos', permission: 'view_definition' },
      { resource: 'Eigos/object/LocalDeliverySearch', permission: 'view_objects' },
      { resource: 'Eigos/action/SearchLocalDelivery', permission: 'apply_action' },
      { resource: 'Eigos/function/recordLocalDeliverySearch', permission: 'execute_function' },
      { resource: 'Eigos/function/readLocalDeliverySearch', permission: 'execute_function' },
      { resource: 'Eigos/source/Hema', permission: 'read_source' },
    ]);
    const deniedTaobao = await invoke('complete_with_action', {
      requestId: 'taobao-denied-source',
      action: { interface: { type: localDeliveryInquiryInterface, implementation: localDeliverySearchType, action: 'search' },
        input: { provider: 'TaobaoInstantDelivery', query: '牛奶' } },
      read: { function: localDeliverySearchRead, resultParameter: 'search' },
    });
    assert.equal(deniedTaobao.isError, true);
    assert.match(deniedTaobao.content[0].text, /read_source/);
    assert.equal((await complete('Hema', { query: '牛奶' }, 'hema-with-hema-only-source')).items[0].stockQuantity, 4);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await f.close();
    await rm(directory, { recursive: true, force: true });
  }
});
