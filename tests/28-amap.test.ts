import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createApp } from '../apps/gateway/app.js';
import { readConfig } from '../packages/core/config.js';
import { Access, businessGrants, setGrants } from '../packages/runtime/access.js';
import { amapFunctions } from '../packages/capabilities/amap/functions.js';
import { configuredAmap } from '../packages/capabilities/amap/client.js';
import { Functions } from '../packages/runtime/functions.js';
import { unresolvedMapPlace } from '../packages/runtime/clarification.js';
import { amendMapPlace } from '../packages/capabilities/amap/task-correction.js';
import { ExecutionTrace } from '../packages/runtime/execution-trace.js';
import { Objects } from '../packages/runtime/objects.js';
import { setModelClearance } from '../packages/runtime/model-egress.js';
import { PARequests } from '../packages/runtime/pa.js';
import type { ObjectRef } from '../packages/ontology/schema.js';
import { internalClassification } from '../packages/ontology/classification.js';
import { mapFunctions, pickupCoordinateEvidence } from '../packages/ontology/maps.js';
import { document, fixture, principal, route } from './fixture.js';

import { fakeAmap, testConnection, type Recorded } from './amap-fixture.js';

test('only eligible member map reads can fall back from an expired personal binding to the platform connection', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'eigos-amap-expiry-'));
  const f = await fixture();
  try {
    const path = await testConnection(directory);
    const { owner, ...shared } = JSON.parse(await readFile(path, 'utf8'));
    const beta = join(directory, 'beta.json');
    const set = (file: string, config: unknown) => writeFile(file, JSON.stringify(config), { mode: 0o600 });
    await set(beta, shared);
    const expired = { ...shared, owner, expiresAt: new Date(0).toISOString() };
    await set(path, expired);
    const calls: Recorded[] = [];
    let eligible = true;
    const resolve = configuredAmap(path, fakeAmap(calls), { path: beta, eligible: async id => eligible && id === owner });
    const ctx = { principal: { ...principal, memberAccess: true as const }, objects: new Objects(f.db, f.model, f.access), signal: AbortSignal.timeout(10000) };
    const denied = /此账号尚未配置有效的高德/;
    await assert.rejects(resolve({ ...ctx, principal }), denied);
    await assert.rejects(configuredAmap(path)(ctx), denied);
    const client = await resolve(ctx);
    const lookup = () => client.web('/v3/place/text', { keywords: '餐厅' }, ctx.signal);
    await lookup();
    eligible = false;
    await assert.rejects(lookup(), denied);
    eligible = true;
    await set(beta, { ...shared, expiresAt: expired.expiresAt });
    await assert.rejects(resolve(ctx), denied);
    await set(beta, shared);
    await set(path, { ...expired, active: false });
    await assert.rejects(resolve(ctx), denied);
    await set(path, { ...expired, expiresAt: 'invalid' });
    await assert.rejects(resolve(ctx), denied);
    await set(path, { ...shared, owner });
    await assert.rejects(lookup(), /高德来源权限已变化/);
    assert.equal(calls.length, 1);
  } finally {
    await f.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('the original ride Action obtains missing endpoints and uses GCJ-02 before quoting a phone pickup', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'eigos-ride-pickup-'));
  const calls: Recorded[] = [];
  const config = await testConnection(directory);
  let input: Record<string, unknown> = {};
  let modelCalls = 0;
  const f = await fixture({
    model: 'fixture-ride-pickup',
    async run(_prompt, tools) {
      modelCalls++;
      await tools.get('complete_with_action')!.invoke({
        action: { interface: { type: 'RideInquiryWithPlaceClues', implementation: 'RideRequest', action: 'estimate' }, input },
        read: { function: 'readInteractiveRideEstimate', resultParameter: 'request' },
      });
    },
  }, undefined, undefined, undefined, { amap: config, amapFetch: fakeAmap(calls) });
  try {
    f.provider.flags.related = false;
    const pa = new PARequests(f.tasks);
    for (const system of ['wgs84', 'gcj02'] as const) {
      input = system === 'wgs84' ? {} : { destination: route.destination };
      const original = await f.tasks.submit(principal, { requestId: 'pickup-' + system, message: '帮我叫台车' });
      const initialDidi = f.provider.calls.length;
      const initialAmap = calls.length;
      await f.worker.runOne();
      let pending = await f.tasks.get(principal, original.id);
      if (system === 'wgs84') {
        assert.deepEqual(pending.result, { kind: 'destination' });
        await f.tasks.answerInput(principal, original.id, { kind: 'destination', place: route.destination });
        await f.worker.runOne();
        pending = await f.tasks.get(principal, original.id);
      }
      assert.equal(pending.state, 'input-required');
      assert.equal(pending.input.placeContinuation?.waitingFor, 'pa-request');
      const actionId = pending.input.placeContinuation.requestId;
      const request = pending.result as { requestId: string; capability: string; input: Record<string, unknown> };
      assert.equal(request.capability, 'location.resolve');
      assert.equal(request.input.use, 'ride_pickup');
      assert.equal(request.input.coordinateSystem, 'gcj02');
      const point = { source: 'device', latitude: 31.201, longitude: 121.495,
        observedAt: new Date().toISOString(), accuracyMeters: 25 };
      await assert.rejects(pa.respond(principal, original.id, { requestId: request.requestId, response: {
        status: 'available', location: point,
      } }));
      assert.equal(calls.length, initialAmap);
      assert.equal(f.provider.calls.length, initialDidi);
      await pa.respond(principal, original.id, { requestId: request.requestId, response: {
        status: 'available', location: { ...point, coordinateSystem: system },
      } });
      await f.worker.runOne();
      const finished = await f.tasks.get(principal, original.id);
      assert.equal(finished.state, 'completed', JSON.stringify(finished));
      const result = finished.result as {request: {id: string}; route: {origin: {name: string}; pickup: unknown;
        drivingEstimate: {durationSeconds: number; distanceMeters: number}}};
      const pickup = pickupCoordinateEvidence.parse(result.route.pickup);
      assert.equal(result.request.id, actionId);
      assert.equal(result.route.origin.name, '上海市浦东新区示例路1号');
      assert.equal(result.route.drivingEstimate.durationSeconds, 300);
      assert.equal(result.route.drivingEstimate.distanceMeters, 1951);
      assert.equal(pickup.inputCoordinateSystem, system);
      assert.equal(pickup.coordinateSystem, 'gcj02');
      assert.equal(pickup.conversion, system === 'wgs84' ? 'converted_by_amap' : 'already_gcj02');
      assert.deepEqual(calls.slice(initialAmap).map(call => call.name), system === 'wgs84'
        ? ['/v3/assistant/coordinate/convert', '/v3/geocode/regeo'] : ['/v3/geocode/regeo']);
      assert.equal(calls.at(-1)?.input.location, system === 'wgs84' ? '121.499,31.205' : '121.495,31.201');
      assert.deepEqual(f.provider.calls.slice(initialDidi),
        ['maps_textsearch', 'maps_textsearch', 'taxi_estimate', 'maps_direction_driving']);
    }
    const initialAmap = calls.length;
    input = route;
    const direct = await f.tasks.submit(principal, { requestId: 'named-pickup', message: '从指定上车点叫车' });
    await f.worker.runOne();
    assert.equal((await f.tasks.get(principal, direct.id)).state, 'completed');
    assert.equal(calls.length, initialAmap);
    assert.equal((await f.db.query(`SELECT count(*)::int n FROM ${f.db.schema}.pa_requests WHERE task_id=$1`, [direct.id])).rows[0]?.n, 0);
    assert.equal(modelCalls, 3);
  } finally {
    await f.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a quote from current phone pickup to a saved home links the exact provider POIs and personal endpoint', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'eigos-home-ride-'));
  const config = await testConnection(directory);
  const model = 'saved-home-ride-fixture';
  let home: ObjectRef;
  const f = await fixture({
    model, provider: 'openai-codex',
    async run(_prompt, tools) {
      await tools.get('complete_with_action')!.invoke({
        action: { interface: { type: 'RideInquiryWithPlaceClues', implementation: 'RideRequest', action: 'estimateWithEndpoints' },
          input: { destinationPersonalPlace: { place: home, revision: 1 } } },
        read: { function: 'readInteractiveRideEstimate', resultParameter: 'request' },
      });
    },
  }, undefined, undefined, undefined, { amap: config, amapFetch: fakeAmap([]) });
  try {
    await setModelClearance(f.db, { owner: principal.owner, provider: 'openai-codex', model,
      clearance: { sensitivity: 'CONFIDENTIAL', compartments: [] }, active: true });
    const address = '虚构区青禾示例路8号';
    home = await f.capabilities.actions.apply(f.access, f.model, 'SavePersonalPlace', {
      address, city: '上海市', role: 'home', expectedRevision: 0, confirmed: true,
    }, 'save-home-for-ride');
    f.provider.flags.related = false;
    f.provider.flags.placeName = name => name === address ? '青禾虚构园区北门' : name;
    const task = await f.tasks.submit(principal, { requestId: 'quote-go-home', message: '从我这里回家，查滴滴车费' });
    await f.worker.runOne();
    const waiting = await f.tasks.get(principal, task.id);
    assert.equal(waiting.state, 'input-required', waiting.error ?? JSON.stringify(waiting.result));
    const pending = waiting.result as { capability: string; requestId: string };
    assert.equal(pending.capability, 'location.resolve');
    assert.equal(f.provider.calls.length, 0);
    await new PARequests(f.tasks).respond(principal, task.id, { requestId: pending.requestId,
      response: { status: 'available', location: { source: 'device', coordinateSystem: 'wgs84',
        latitude: 31.201, longitude: 121.495, observedAt: new Date().toISOString(), accuracyMeters: 25 } },
    });
    await f.worker.runOne();
    const done = await f.tasks.get(principal, task.id);
    assert.equal(done.state, 'completed', done.error ?? JSON.stringify(done.result));
    const { request } = done.result as { request: ObjectRef };
    const graph = new Objects(f.db, f.model, f.access);
    const [linked] = await graph.follow(request, 'route');
    assert(linked);
    const pickup = pickupCoordinateEvidence.parse(linked.properties.pickup);
    assert.equal(pickup.conversion, 'converted_by_amap');
    assert.deepEqual(linked.properties.personalPlaceRevisions, { destination: 1 });
    assert.deepEqual((await graph.follow(linked.ref, 'destination')).map(row => row.properties.name), ['青禾虚构园区北门']);
    const [snapshot] = await graph.follow(linked.ref, 'destinationPersonalPlace');
    assert.equal(snapshot?.properties.version, 1);
    assert.equal(snapshot?.properties.address, address);
    await f.capabilities.actions.apply(f.access, f.model, 'SavePersonalPlace', {
      address: '虚构区云端示例路4号', city: '上海市', role: 'home', expectedRevision: 1, confirmed: true,
    }, 'move-ride-home');
    assert.deepEqual((await graph.follow(snapshot!.ref, 'place')).map(row => row.ref), [home]);
    assert.equal((await graph.follow(home, 'currentVersion'))[0]?.properties.version, 2);
    assert.equal((await graph.follow(linked.ref, 'destinationPersonalPlace'))[0]?.properties.address, address);
    const [poi] = await graph.follow(linked.ref, 'destination');
    assert(poi);
    const restricted = await Access.load(f.db, principal);
    const internal = new Objects(f.db, f.model, restricted);
    const query = (type: string, id: string) => restricted.measureEgress(() =>
      internal.query({ type, where: { id } }), internalClassification);
    assert.deepEqual((await query('Place', poi.ref.id)).result.items, []);
    const interpreted = await restricted.measureEgress(() => internal.query({
      type: 'Location', where: { name: String(poi.properties.name) },
    }), internalClassification);
    assert.deepEqual(interpreted.result.items, []);
    assert.deepEqual((await query('Route', linked.ref.id)).result.items, []);
    assert.deepEqual(await graph.follow(linked.ref, 'originPersonalPlace'), []);
    assert.equal(f.provider.flags.orderCreates, 0);
  } finally {
    await f.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('Ontology exposes read-only Amap and weather together and enforces owner and location authorization', async () => {
  const f = await fixture(), directory = await mkdtemp(join(tmpdir(), 'eigos-amap-'));
  try {
    const config = await testConnection(directory);
    const calls: Recorded[] = [];
    const functions = new Functions(amapFunctions(configuredAmap(config, fakeAmap(calls, { remoteShape: true }))), mapFunctions);
    const ctx = { principal, objects: new Objects(f.db, f.model, f.access), signal: AbortSignal.timeout(15000) };
    const invoke = (name: string, input: Record<string, unknown>) => functions.invoke(f.model, name, input, ctx);
    assert(f.model.resolvedDocument.functionTypes.some(fn => fn.apiName === 'readWeather' && fn.source === 'Amap'));
    const forecast = await invoke('readWeather', { city: '上海', mode: 'forecast' }) as { kind: string; days: unknown[]; reportedAt?: string };
    assert.equal(forecast.kind, 'forecast');
    assert.deepEqual(forecast.days, [{ date: '2026-11-15', daytime: '晴', nighttime: '多云', daytimeTemperatureC: 17, nighttimeTemperatureC: 9 }]);
    assert.equal(forecast.reportedAt, undefined);
    assert.deepEqual(calls.slice(0, 2), [
      { name: '/v3/geocode/geo', input: { address: '上海', output: 'JSON' } },
      { name: '/v3/weather/weatherInfo', input: { city: '310000', extensions: 'all', output: 'JSON' } },
    ]);
    const region = await invoke('reverseGeocode', { latitude: 31.2, longitude: 121.5, coordinateSystem: 'gcj02' }) as { province: string; city?: string; district: string };
    assert.equal(region.province, '上海市');
    assert.equal(region.city, undefined);
    assert.equal(region.district, '浦东新区');
    const results = await invoke('searchMapPlaces', { city: '上海', query: '咖啡' }) as { places: { province?: string; city?: string; district?: string; address?: string }[] };
    assert(!JSON.stringify(results).includes('private-data'));
    assert.equal(results.places[0]?.province, '上海市');
    assert.equal(results.places[0]?.city, '上海市');
    assert.equal(results.places[0]?.district, '浦东新区');
    assert.equal(results.places[0]?.address, undefined);
    const detail = await invoke('readMapPlace', { id: 'B0EXAMPLE' }) as { place: { id: string; province?: string; city?: string; district?: string } };
    assert.equal(detail.place.id, 'B0EXAMPLE');
    assert.equal(detail.place.province, '上海市');
    assert.equal(detail.place.city, '上海市');
    assert.equal(detail.place.district, '浦东新区');
    await assert.rejects(invoke('readMapPlace', { id: 'B0NOTFOUND' }), /未找到该地点/);
    const home = await f.capabilities.actions.apply(f.access, f.model, 'SavePersonalPlace', {
      role: 'home', city: '上海市', address: '虚构区青禾示例路8号', confirmed: true, expectedRevision: 0,
    }, 'save-map-home');
    const homeNearby = await invoke('searchNearbyPersonalPlace', { place: home, query: '咖啡' });
    assert.doesNotMatch(JSON.stringify(homeNearby), /青禾示例路/);
    assert.deepEqual(calls.slice(-2), [
      { name: '/v3/geocode/geo', input: { address: '虚构区青禾示例路8号', city: '上海市', output: 'JSON' } },
      { name: '/v3/place/around', input: { keywords: '咖啡', location: '121.5,31.2', radius: '1000', offset: '20', page: '1', output: 'JSON' } },
    ]);
    await assert.rejects(invoke('estimateMapRoute', {
      mode: 'walking', origin: { address: '未知地点' }, destination: { latitude: 31.2, longitude: 121.5, coordinateSystem: 'gcj02' },
    }), /唯一匹配/);
    assert(!calls.some(call => call.name === '/v5/direction/walking'));
    const route = await invoke('estimateMapRoute', {
      mode: 'walking', origin: { address: '地标' }, destination: { latitude: 31.2, longitude: 121.51, coordinateSystem: 'gcj02' },
    }) as { routes: unknown[] };
    assert.deepEqual(route.routes, [{ distanceMeters: 900, durationSeconds: 650 }]);
    const drive = await invoke('estimateMapRoute', {
      mode: 'driving', origin: { address: '地标' }, destination: { address: '上海市长宁区虹桥路2550号' },
    }) as { routes: unknown[] };
    assert.deepEqual(drive.routes, [{ distanceMeters: 3000, durationSeconds: 1500 }]);
    assert.equal(calls.at(-1)?.input.destination, '121.348165,31.193918');

    const task = await f.tasks.submit(principal, { requestId: 'nearby-weather', message: '我这里现在多少度？' });
    const first = (await f.tasks.claim())!;
    const use = (task: typeof first) => functions.invoke(f.model, 'readWeather', { mode: 'current' },
      { ...ctx, execution: { task, tasks: f.tasks } });
    const count = calls.length;
    const pending = await use(first).catch((error: unknown) => {
      assert(error && typeof error === 'object' && 'choices' in error);
      return error.choices as { requestId: string; capability: string; input: Record<string, unknown> };
    }) as { requestId: string; capability: string; input: Record<string, unknown> };
    assert.equal(calls.length, count);
    assert.equal(pending.capability, 'location.resolve');
    assert.equal(pending.input.use, 'weather');
    assert.equal(pending.input.acceptDeviceWgs84, true);
    assert.equal(pending.input.coordinateProvider, 'Amap');
    await f.tasks.finish(first, 'input-required', pending);
    await new PARequests(f.tasks).respond(principal, task.id, { requestId: pending.requestId, response: {
      status: 'available', location: { source: 'device', latitude: 31.201, longitude: 121.495,
        coordinateSystem: 'wgs84', observedAt: new Date().toISOString(), accuracyMeters: 25 },
    } });
    const current = await use((await f.tasks.claim())!) as { kind: string; adcode: string; temperatureC: number };
    assert.equal(current.kind, 'current');
    assert.equal(current.adcode, '310115');
    assert.equal(current.temperatureC, 13);
    assert.deepEqual(calls.slice(count).map(call => call.name), [
      '/v3/assistant/coordinate/convert', '/v3/geocode/regeo', '/v3/weather/weatherInfo',
    ]);
    assert.equal(calls[count + 1]?.input.location, '121.499,31.205');
    assert(!JSON.stringify(current).includes('121.495'));
    assert.equal((await f.db.query(`SELECT count(*)::int n FROM ${f.db.schema}.scenarios`)).rows[0]?.n, 0);

    const other = { ...principal, owner: 'unbound-amap-user' };
    await setGrants(f.db, other.owner, businessGrants(f.model));
    const otherAccess = await Access.load(f.db, other);
    const beforeRejected = calls.length;
    await assert.rejects(functions.invoke(f.model, 'readWeather', { city: '上海' },
      { ...ctx, principal: other, objects: new Objects(f.db, f.model, otherAccess) }), /有效的高德/);
    assert.equal(calls.length, beforeRejected);
  } finally {
    await rm(directory, { recursive: true, force: true });
    await f.close();
  }
});

test('Agent MCP discovers map and weather Functions in the same published model and requires configured access', async () => {
  const f = await fixture(), token = 'amap-eigos-test-token-'.repeat(3);
  const config = readConfig({ DATABASE_URL: process.env.EIGOS_TEST_DATABASE_URL, EIGOS_AUTH_MODE: 'development', EIGOS_DEV_TOKEN: token });
  const server = createApp(config, f.db, f.source).app.listen(0, '127.0.0.1');
  const mcp = new Client({ name: 'amap-candidate-audit', version: '1' });
  await once(server, 'listening');
  try {
    const addr = server.address();
    assert(addr && typeof addr !== 'string');
    await mcp.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${addr.port}/mcp`), {
      requestInit: { headers: { Authorization: 'Bearer ' + token } },
    }));
    const send = (name: string, args: Record<string, unknown>) => mcp.callTool({ name, arguments: args });
    const r = await send('describe_ontology', {});
    const manifest = JSON.parse((r.content[0] as {text: string}).text);
    const amapFunctions = ['geocodeAddress', 'searchNearbyPlaces', 'estimateMapRoute', 'readWeather'];
    for (const name of amapFunctions) assert(manifest.catalogue.function.includes(name));
    const contracts = JSON.parse(((await send('describe_ontology', { names: amapFunctions })).content[0] as { text: string }).text);
    assert.deepEqual(contracts.resources.map((resource: { definition: { source: string } }) => resource.definition.source), amapFunctions.map(() => 'Amap'));
    const search = await send('describe_ontology', { query: 'readWeather' });
    assert(!search.isError);
    const matches = JSON.parse((search.content[0] as { text: string }).text);
    assert.equal(matches.definition, f.model.digest);
    assert.equal(matches.version, manifest.version);
    assert.equal(matches.resources[0].apiName, 'readWeather');
    assert.equal(matches.resources[0].kind, 'function');
    assert(!('definition' in matches.resources[0]));
    assert(matches.resources.length <= 16);
    const details = await send('describe_ontology', { names: ['readWeather', 'UnknownResource'] });
    assert(!details.isError);
    assert.deepEqual(JSON.parse((details.content[0] as { text: string }).text).resources, [{
      kind: 'function', apiName: 'readWeather',
      definition: contracts.resources.find((resource: { apiName: string }) => resource.apiName === 'readWeather').definition,
    }]);
    const ambiguous = await send('describe_ontology', { query: 'readWeather', names: ['readWeather'] });
    assert.deepEqual(ambiguous.structuredContent, { status: 400, error: 'Provide either query or names' });
    const failed = await send('evaluate_ontology', { function: 'readWeather', input: { city: '上海' } });
    assert(failed.isError);
    assert.deepEqual(failed.structuredContent, { status: 503, error: 'Source temporarily unavailable' });
  } finally {
    await mcp.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await f.close();
  }
});

test('an imprecise route endpoint pauses for a scoped location response and resumes the original task', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'eigos-amap-route-recovery-'));
  const calls: Recorded[] = [];
  const config = await testConnection(directory);
  const f = await fixture({
    model: 'fixture-amap-route-recovery',
    async run(_prompt, tools) {
      await tools.get('complete_with_function')!.invoke({ function: 'estimateMapRoute', input: {
        mode: 'driving', origin: { address: '未知地点', city: '上海市' },
        destination: { latitude: 31.2, longitude: 121.51, coordinateSystem: 'gcj02' },
      } });
    },
  }, undefined, undefined, undefined, { amap: config, amapFetch: fakeAmap(calls) });
  try {
    const task = await f.tasks.submit(principal, { requestId: 'route-recovery', message: '从上述指定地标出发自驾' });
    await f.worker.runOne();
    const paused = await f.tasks.get(principal, task.id);
    assert.equal(paused.state, 'input-required');
    const request = paused.result as { kind: string; requestId: string; capability: string; input: {
      use: string; selection: { source: 'specified'; place: string }; coordinateSystem: 'gcj02';
    } };
    assert.equal(request.kind, 'pa-request');
    assert.equal(request.capability, 'location.resolve');
    assert.equal(request.input.use, 'map_route');
    assert.deepEqual(request.input.selection, { source: 'specified', place: '上海市 未知地点' });
    assert.equal(request.input.coordinateSystem, 'gcj02');
    assert.deepEqual(calls.map(call => call.name), ['/v3/geocode/geo']);

    await new PARequests(f.tasks).respond(principal, task.id, { requestId: request.requestId, response: {
      status: 'available', location: {
        ...request.input.selection, latitude: 31.205, longitude: 121.499, coordinateSystem: 'gcj02',
      },
    } });
    await f.worker.runOne();
    const done = await f.tasks.get(principal, task.id);
    assert.equal(done.state, 'completed', done.error ?? undefined);
    assert.deepEqual((done.result as { routes: unknown[] }).routes, [{ distanceMeters: 3000, durationSeconds: 1500 }]);
    assert.deepEqual(calls.map(call => call.name), ['/v3/geocode/geo', '/v3/geocode/geo', '/v5/direction/driving']);
    assert.deepEqual(calls.at(-1)?.input, { origin: '121.499,31.205', destination: '121.51,31.2', show_fields: 'cost', output: 'JSON' });
  } finally {
    await f.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a verified endpoint correction reopens the original legacy map pause across releases', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'eigos-amap-legacy-'));
  const calls: Recorded[] = [], connection = await testConnection(directory);
  const providerFetch = { amapFetch: fakeAmap(calls) };
  const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short' }).format(Date.now() - 172800000);
  const f = await fixture({
    model: 'fixture-amap-place-amendment',
    async run(prompt, tools) {
      const data = JSON.parse(prompt.split('\n').at(-1)!);
      const read = tools.get('evaluate_function')!, complete = tools.get('complete_with_function')!;
      const history = await read.invoke({ function: 'readWeatherHistory',
        input: { city: '上海', startDate: day, endDate: day } }) as { status?: string; days?: unknown[] };
      if (!history.status) return;
      assert.deepEqual(history.days, [{ date: day, minC: 8 }]);
      if (!data.confirmedMapPlaces) {
        await tools.get('request_clarification')!.invoke({ message: unresolvedMapPlace });
        return;
      }
      assert.equal(data.userRequest.message, '从旧写法对应的地标出发自驾');
      const ref = data.confirmedMapPlaces.origin;
      assert.deepEqual(ref, { placeId: 'B0EXAMPLE', name: '咖啡店', city: '上海市' });
      const found = await read.invoke({ function: 'readMapPlace', input: { id: ref.placeId } }) as { place: { point: unknown } };
      await complete.invoke({ function: 'estimateMapRoute', input: {
        mode: 'driving', origin: found.place.point, destination: { latitude: 31.2, longitude: 121.51, coordinateSystem: 'gcj02' },
      } });
    },
  }, undefined, undefined, undefined, { amap: connection, ...providerFetch });
  const config = readConfig({ DATABASE_URL: process.env.EIGOS_TEST_DATABASE_URL, EIGOS_AUTH_MODE: 'development',
    EIGOS_DEV_TOKEN: 'amap-recovery-dev-token-'.repeat(2), EIGOS_AMAP_CONNECTION_FILE: connection });
  const server = createApp(config, f.db, f.source, async token => token === 'owner' ? principal : { ...principal, owner: 'other' },
    {}, providerFetch).app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const original = { requestId: 'legacy-map-trip', message: '从旧写法对应的地标出发自驾' };
    const task = await f.tasks.submit(principal, original);
    await f.worker.runOne();
    const weather = await f.tasks.get(principal, task.id);
    const request = weather.result as { requestId: string };
    await new PARequests(f.tasks).respond(principal, task.id, { requestId: request.requestId, response: {
      status: 'available', city: '上海', observedAt: new Date().toISOString(), sourceUrl: 'https://example.org/weather',
      kind: 'station_observation', evidence: 'synthetic', complete: true, days: [{ date: day, minC: 8 }],
    } });
    await f.worker.runOne();
    const waiting = await f.tasks.get(principal, task.id);
    assert.equal(waiting.state, 'input-required');
    assert.equal(waiting.result, null);
    const canceled = await f.tasks.cancel(principal, task.id);
    const active = await f.metadata.publish(document, f.capabilities, f.publisher);
    assert.notEqual(active.release, task.release);
    const addr = server.address();
    assert(addr && typeof addr !== 'string');
    const amendment = { source: 'Amap', side: 'origin', placeId: 'B0EXAMPLE',
      requestId: '211cfc13-0d98-452e-9d4d-c453d778cf3d', expectedUpdatedAt: canceled.updated_at.toISOString(), restoreCanceled: true };
    const post = (body: unknown, token = 'owner') => fetch(`http://127.0.0.1:${addr.port}/tasks/${task.id}/place-amendment`, {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal((await post(amendment, 'other')).status, 404);
    assert.equal((await post({ ...amendment, expectedUpdatedAt: task.created_at.toISOString() })).status, 409);
    assert.equal((await post({ ...amendment, restoreCanceled: undefined })).status, 409);
    const blocked = await f.tasks.submit(principal, { requestId: 'prior-map-action', message: original.message });
    const claimed = (await f.tasks.claim())!;
    assert.equal(claimed.id, blocked.id);
    await f.tasks.finish(claimed, 'input-required', null, unresolvedMapPlace);
    const blockedCanceled = await f.tasks.cancel(principal, blocked.id);
    await f.db.query(`INSERT INTO ${f.db.schema}.actions(owner,request_id,digest,action,release,result,task_id)
      VALUES($1,'already-applied','fixture','PrepareSchedulePlan',$2,'{}',$3)`, [principal.owner, active.release, blocked.id]);
    await assert.rejects(amendMapPlace(f.tasks, f.metadata, f.capabilities.functions, principal, blocked.id, {
      ...amendment, expectedUpdatedAt: blockedCanceled.updated_at.toISOString(),
    }), /prior business Actions/);
    assert.equal(calls.length, 0);
    const response = await post(amendment);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).id, task.id);
    assert.equal((await post(amendment)).status, 200);
    assert.equal((await post({ ...amendment, placeId: 'other-place' })).status, 409);
    assert.deepEqual(calls.map(call => call.name), ['/v3/place/detail']);
    assert.equal((await f.tasks.submit(principal, original)).id, task.id);

    await f.worker.runOne();
    const done = await f.tasks.get(principal, task.id);
    assert.equal(done.state, 'completed', done.error ?? undefined);
    assert.equal(done.release, active.release);
    assert.deepEqual((done.result as { routes: unknown[] }).routes, [{ distanceMeters: 3000, durationSeconds: 1500 }]);
    const trace = await new ExecutionTrace(f.db, f.metadata).read(f.access, 'Eigos', { taskId: task.id });
    assert(trace.events.some(event => event.kind === 'model' && event.release === task.release));
    const corrections = trace.events.filter(event => event.kind === 'map-place-correction');
    assert.equal(corrections.length, 1);
    assert.equal(corrections[0]?.previousRelease, task.release);
    assert.equal(corrections[0]?.previousState, 'canceled');
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await f.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('estimateMapRoute parallelizes explicit address geocoding while preserving PA-first safety and guard rechecks', async () => {
  const f = await fixture(), directory = await mkdtemp(join(tmpdir(), 'eigos-amap-web-rest-'));
  try {
    const config = await testConnection(directory);
    const calls: Recorded[] = [];
    let inFlightGeo = 0, maxConcurrentGeo = 0;
    let mutateDuringNextFetch = false;
    let mismatchDetail = false;
    let weatherOverride: unknown;
    const base = fakeAmap(calls, { forecastReportTime: '2026-11-15 11:30:00' });
    const fetcher: typeof fetch = async (target, init) => {
      const url = new URL(String(target));
      if (url.pathname === '/v3/geocode/geo') {
        inFlightGeo++;
        maxConcurrentGeo = Math.max(maxConcurrentGeo, inFlightGeo);
        await new Promise(resolve => setTimeout(resolve, 25));
        try { return await base(target, init); }
        finally { inFlightGeo--; }
      }
      if (mismatchDetail && url.pathname === '/v3/place/detail') {
        return Response.json({ status: '1', count: '1', pois: [{ id: 'B0WRONG', name: '其他地点', location: '121.5,31.2' }] });
      }
      if (weatherOverride !== undefined && url.pathname === '/v3/weather/weatherInfo') {
        const body = weatherOverride;
        weatherOverride = undefined;
        calls.push({ name: url.pathname, input: Object.fromEntries(url.searchParams) });
        return Response.json(body);
      }
      const response = await base(target, init);
      if (mutateDuringNextFetch) {
        mutateDuringNextFetch = false;
        const current = JSON.parse(await readFile(config, 'utf8'));
        await writeFile(config, JSON.stringify({ ...current, expiresAt: new Date(Date.now() + 7200000).toISOString() }), { mode: 0o600 });
      }
      return response;
    };
    const functions = new Functions(amapFunctions(configuredAmap(config, fetcher)), mapFunctions);
    const ctx = { principal, objects: new Objects(f.db, f.model, f.access), signal: AbortSignal.timeout(15000) };
    const invoke = (name: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      functions.invoke(f.model, name, input, { ...ctx, ...extra });

    // 1. Both origin and destination are explicit addresses -> geocodes run concurrently.
    const routeRes = await invoke('estimateMapRoute', {
      mode: 'driving',
      origin: { address: '前滩太古里', city: '上海市' },
      destination: { address: '上海商城', city: '上海市' },
    }) as { routes: { distanceMeters: number; durationSeconds: number }[] };
    assert.equal(maxConcurrentGeo, 2, 'Explicit origin and destination addresses should geocode in parallel');
    assert.deepEqual(routeRes.routes, [{ distanceMeters: 3000, durationSeconds: 1500 }]);

    // 2. Omitted origin MUST ask PA first before issuing any external destination geocode.
    const task = await f.tasks.submit(principal, { requestId: 'pa-first-route', message: '从我这里去上海商城' });
    const claimed = (await f.tasks.claim())!;
    const callsBeforePa = calls.length;
    const paused = await invoke('estimateMapRoute', {
      mode: 'driving', destination: { address: '上海商城', city: '上海市' },
    }, { execution: { task: claimed, tasks: f.tasks } }).catch((error: unknown) => error);
    assert(paused && typeof paused === 'object' && 'choices' in paused);
    assert.equal(calls.length, callsBeforePa, 'Must not geocode destination before PA confirms missing origin');

    // 3. Forecast resolves city name to adcode, parses YYYY-MM-DD HH:mm:ss reporttime, and calls directly when adcode is given.
    const forecast = await invoke('readWeather', { city: '上海', mode: 'forecast' }) as { reportedAt?: string; adcode?: string };
    assert.equal(forecast.reportedAt, '2026-11-15T11:30:00+08:00');
    assert.equal(forecast.adcode, '310000');
    const beforeDirectAdcode = calls.length;
    await invoke('readWeather', { adcode: '310115', mode: 'forecast' });
    assert.deepEqual(calls.slice(beforeDirectAdcode).map(c => c.name), ['/v3/weather/weatherInfo']);

    // 4. Empty [] reporttime and empty placeholder casts: [] never throw unhandled 500s.
    weatherOverride = {
      status: '1',
      forecasts: [{
        province: '上海', city: '上海市', adcode: '310000', reporttime: [],
        casts: [{ date: '2026-11-15', dayweather: '晴', nightweather: '多云', daytemp: '17', nighttemp: '9' }],
      }],
    };
    const noReportTime = await invoke('readWeather', { adcode: '310000', mode: 'forecast' }) as { reportedAt?: string };
    assert.equal(noReportTime.reportedAt, undefined);

    weatherOverride = {
      status: '1',
      lives: [{ province: '上海市', city: '浦东新区', adcode: '310115', weather: '晴', temperature: '15', reporttime: [] }],
    };
    await assert.rejects(invoke('readWeather', { adcode: '310115', mode: 'current' }), /未提供发布时间/);

    weatherOverride = {
      status: '1',
      forecasts: [{ city: [], adcode: [], province: [], reporttime: [], casts: [] }],
    };
    await assert.rejects(invoke('readWeather', { city: '上海', mode: 'forecast' }), /未确认该城市/);

    weatherOverride = {
      status: '1',
      forecasts: [{ city: [], adcode: [], province: [], reporttime: [], casts: [] }],
    };
    await assert.rejects(invoke('readWeather', { adcode: '310115', mode: 'forecast' }), /未返回该地区的天气预报/);

    // 5. /v3/place/detail rejects mismatched POI ID.
    mismatchDetail = true;
    await assert.rejects(invoke('readMapPlace', { id: 'B0EXAMPLE' }), /不同的地点/);
    mismatchDetail = false;

    // 6. Mid-flight binding change is caught by post-fetch guard().
    mutateDuringNextFetch = true;
    await assert.rejects(invoke('searchMapPlaces', { query: '咖啡', city: '上海' }), /高德来源权限已变化/);
  } finally {
    await rm(directory, { recursive: true, force: true });
    await f.close();
  }
});
