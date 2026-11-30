import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DidiMcpConnector, DidiReadError } from '../packages/capabilities/didi/connector.js';
import { mapDidiResult } from '../packages/capabilities/didi/mapping.js';
import { Objects } from '../packages/runtime/objects.js';
import { fixture, principal, route } from './fixture.js';

test('DiDi App handoff accepts the original quote and returns only vetted short links', async () => {
  const f = await fixture();
  try {
    const objects = new Objects(f.db, f.model, f.access);
    const context = { principal, objects, signal: AbortSignal.timeout(5000) };
    const request = await f.capabilities.actions.apply(f.access, f.model, 'EstimateRide', route, 'quote-for-app');
    const estimates = await objects.follow(request, 'estimates');
    const estimate = estimates.find(item => item.properties.productCategory === 'fast')!.ref;
    const generate = (input: Record<string, unknown>) =>
      f.capabilities.functions.invoke(f.model, 'generateDidiRideAppLink', input, context);
    await assert.rejects(generate({ request, estimate: { ...estimate, id: 'other-ride' } }), /current quote/);
    const link = await generate({ request, estimate }) as { appLink: string; miniprogramLink: string; evidence: string };
    assert.equal(link.appLink, 'https://v.didi.cn/TestABC');
    assert.equal(link.miniprogramLink, 'https://v.didi.cn/p/TestDEF');
    assert.equal(link.evidence, 'fixture');
    assert(!('deepLink' in link));
    assert.equal(f.provider.inputs.at(-1)?.product_category, 'fast');
    await generate({ request });
    assert(!Object.hasOwn(f.provider.inputs.at(-1)!, 'product_category'));
    const premium = estimates.find(item => item.properties.productCategory === 'premium')!.ref;
    await generate({ request, estimates: [estimate, premium, estimate] });
    assert.equal(f.provider.inputs.at(-1)?.product_category, 'fast,premium');
    await assert.rejects(generate({ request, estimate, estimates: [premium] }), /not both/);
    await f.capabilities.functions.invoke(f.model, 'searchDidiPlaces', {
      city: route.city, query: route.origin,
      near: { longitude: 121.5, latitude: 31.2, coordinateSystem: 'provider_unspecified' },
    }, context);
    assert.equal(f.provider.inputs.at(-1)?.location, '121.5,31.2');
    assert.equal(f.provider.flags.orderCreates, 0);
    assert.throws(() => mapDidiResult('taxi_generate_ride_app_link', {
      structuredContent: { appLink: 'https://untrusted.example/123' },
    }));
  } finally {
    await f.close();
  }
});

test('DiDi production short links preserve bounded coordinates and selected-vehicle parameters', () => {
  const vehicles = JSON.stringify([
    { product_category: '301', is_selected: 1 }, { product_category: '302', is_selected: 1 },
  ]);
  const appQuery = new URLSearchParams({
    slat: '39.8949', slng: '116.3211', dlat: '39.9109', dlng: '116.4053',
    estimate_params: JSON.stringify({ multi_require_product: vehicles }),
  });
  const miniProgramQuery = new URLSearchParams({
    fromlat: '39.8949', fromlng: '116.3211', tolat: '39.9109', tolng: '116.4053', source: 'mcp',
    extra_request_pramas: JSON.stringify({ from_type: 1, multi_require_product: vehicles }),
  });
  const links = {
    appLink: 'https://v.didi.cn/TestABC?' + appQuery,
    miniprogramLink: 'https://v.didi.cn/p/TestDEF?' + miniProgramQuery,
    browserLink: 'https://v.didi.cn/TestGHI',
  };
  assert.deepEqual(mapDidiResult('taxi_generate_ride_app_link', { structuredContent: links }), { kind: 'app_links', links });
  for (const appLink of [
    links.appLink + '&slat=39.8949',
    'https://v.didi.cn/TestABC?slat=91',
    'https://v.didi.cn/TestABC?redirect=https%3A%2F%2Fexample.com',
    'https://v.didi.cn/TestABC?estimate_params=' + encodeURIComponent(JSON.stringify({
      multi_require_product: vehicles, redirect: 'https://example.com',
    })),
    'https://v.didi.cn/TestABC?estimate_params=' + encodeURIComponent(JSON.stringify({
      multi_require_product: JSON.stringify([{ product_category: '301', is_selected: 1, redirect: 'https://example.com' }]),
    })),
  ]) assert.throws(() => mapDidiResult('taxi_generate_ride_app_link', { structuredContent: { ...links, appLink } }));
});

test('DiDi map reads keep supported modes, coordinate evidence and source receipts', async () => {
  const f = await fixture();
  try {
    const context = {
      principal, objects: new Objects(f.db, f.model, f.access), signal: AbortSignal.timeout(5000),
    };
    const call = (name: string, input: Record<string, unknown>) =>
      f.capabilities.functions.invoke(f.model, name, input, context);
    const point = { longitude: 121.5, latitude: 31.2, coordinateSystem: 'provider_unspecified' };
    const destination = { ...point, longitude: 121.51 };
    const address = await call('reverseGeocodeDidi', { point }) as { address: string; point: unknown; receiptDigest: string };
    assert.equal(address.address, '上海市浦东新区测试站');
    assert.deepEqual(address.point, point);
    assert.match(address.receiptDigest, /^[a-f0-9]{64}$/);
    const nearby = await call('searchDidiNearbyPlaces', { point, query: '咖啡', radiusMeters: 800 }) as { places: unknown[] };
    assert(nearby.places.length > 0);
    assert.equal(f.provider.inputs.at(-1)?.max_distance, '800');
    for (const mode of ['walking', 'bicycling', 'transit']) {
      const result = await call('estimateDidiMapRoute', {
        origin: point, destination, mode, ...(mode === 'transit' ? { city: '上海市' } : {}),
      }) as { mode: string; routes: { distanceMeters: number }[] };
      assert.equal(result.mode, mode);
      assert.equal(result.routes[0]?.distanceMeters, 850);
    }
    await assert.rejects(call('estimateDidiMapRoute', {
      origin: point, destination: { ...destination, coordinateSystem: 'gcj02' }, mode: 'walking',
    }), /same coordinate system/);
  } finally {
    await f.close();
  }
});

test('DiDi MCP connector accepts doc-aligned schemas without need_geo and maps official JSON-RPC error codes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eigos-didi-connector-'));
  try {
    const secret = 'synthetic-didi-connector-key', keyFile = join(dir, 'key');
    await writeFile(keyFile, secret, { mode: 0o600 });
    const sentArgs: Record<string, unknown>[] = [];
    let rpcErrorCode: number | undefined;
    const providerFetch: typeof fetch = async (_url, init) => {
      if (init?.method === 'GET') return new Response(null, { status: 405 });
      if (init?.method === 'DELETE') return new Response(null, { status: 200 });
      const rpc = JSON.parse(String(init?.body));
      if (rpc.method.startsWith('notifications/')) return new Response(null, { status: 202 });
      if (rpc.method === 'initialize') {
        return Response.json({ jsonrpc: '2.0', id: rpc.id, result: {
          protocolVersion: rpc.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'didi-doc-spec', version: '1.1.4' },
        } });
      }
      if (rpc.method === 'tools/list') {
        return Response.json({ jsonrpc: '2.0', id: rpc.id, result: {
          tools: [
            { name: 'maps_textsearch', inputSchema: {
              type: 'object',
              properties: { keywords: { type: 'string' }, city: { type: 'string' }, location: { type: 'string' } },
              required: ['keywords', 'city'],
            } },
            { name: 'taxi_estimate', inputSchema: {
              type: 'object',
              properties: {
                from_lng: { type: 'string' }, from_lat: { type: 'string' }, from_name: { type: 'string' },
                to_lng: { type: 'string' }, to_lat: { type: 'string' }, to_name: { type: 'string' },
              },
              required: ['from_lng', 'from_lat', 'from_name', 'to_lng', 'to_lat', 'to_name'],
            } },
            { name: 'maps_direction_driving', inputSchema: {
              type: 'object',
              properties: { origin: { type: 'string' }, destination: { type: 'string' } },
              required: ['origin', 'destination'],
            } },
          ],
        } });
      }
      if (rpc.method === 'tools/call') {
        sentArgs.push(rpc.params.arguments);
        if (rpcErrorCode !== undefined) {
          return Response.json({ jsonrpc: '2.0', id: rpc.id, error: { code: rpcErrorCode, message: 'provider error' } });
        }
        return Response.json({ jsonrpc: '2.0', id: rpc.id, result: {
          content: [{ type: 'text', text: JSON.stringify({ status: 'success', duration: { value: 600 }, distance: { value: 4200 } }) }],
        } });
      }
      throw new Error('Unexpected RPC method');
    };
    const connector = new DidiMcpConnector({
      bindingId: 'doc-spec', environment: 'production', keyFile,
      keySha256: createHash('sha256').update(secret).digest('hex'),
    }, providerFetch, true);
    const callCtx = { requestId: 'doc-spec-1', requestRevision: 1 };
    const driving = await connector.invoke(
      callCtx, 'maps_direction_driving',
      { origin: '121.5,31.2', destination: '121.48,31.21', need_geo: false },
      AbortSignal.timeout(5000),
    );
    assert.deepEqual(sentArgs[0], { origin: '121.5,31.2', destination: '121.48,31.21' });
    assert.equal(driving.data.kind, 'driving');
    assert.equal(driving.data.durationSeconds, 600);

    for (const [code, expectedCode] of [[-32002, 'AUTH_REJECTED'], [-32010, 'INVALID_TOOL_INPUT'], [-32050, 'SOURCE_UNAVAILABLE']] as const) {
      rpcErrorCode = code;
      await assert.rejects(
        connector.invoke(callCtx, 'maps_direction_driving', { origin: '121.5,31.2', destination: '121.48,31.21' }, AbortSignal.timeout(5000)),
        (err: unknown) => err instanceof DidiReadError && err.code === expectedCode,
      );
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
