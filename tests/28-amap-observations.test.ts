import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  amapDrivingEstimateType, amapObservationAccountResources, amapObservationResult, amapObservations, amapPointType,
} from '../packages/ontology/amap-observations.js';
import { Access, businessGrants, syncAccountGrants } from '../packages/runtime/access.js';
import { Objects } from '../packages/runtime/objects.js';
import { Accounts } from '../packages/runtime/accounts.js';
import { fixture, principal } from './fixture.js';
import { testConnection } from './amap-fixture.js';

test('Amap Actions record verifiable observations, implement Location and DrivingEstimate, and reuse geocoded points', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eigos-amap-observations-'));
  const webCalls: string[] = [];
  try {
    const config = await testConnection(dir);
    const fetcher: typeof fetch = async (target, options) => {
      const url = new URL(String(target));
      assert.equal(url.origin, 'https://restapi.amap.com');
      assert.equal(options?.method, 'GET');
      assert.equal(options?.redirect, 'error');
      webCalls.push(url.pathname);
      const answer = (value: object) => Response.json({ status: '1', ...value });
      if (url.pathname === '/v3/geocode/geo')
        return answer({ geocodes: [{ location: '121.5,31.2', level: '兴趣点', adcode: '310115', citycode: '021', city: '上海市' }] });
      if (url.pathname === '/v5/direction/bicycling')
        return answer({ route: { paths: [{ distance: '900', duration: '220' }] } });
      if (['/v5/direction/walking', '/v5/direction/driving'].includes(url.pathname))
        return answer({ route: { paths: [
          { distance: '1100', cost: { duration: '300' } },
          { distance: '1400', cost: { duration: '360' } },
        ] } });
      if (url.pathname === '/v5/direction/transit/integrated') {
        assert.equal(url.searchParams.get('city1'), '021');
        assert.equal(url.searchParams.get('city2'), '021');
        assert.equal(url.searchParams.get('ad1'), '310115');
        assert.equal(url.searchParams.get('ad2'), '310000');
        assert.equal(url.searchParams.get('show_fields'), 'cost');
        return answer({ route: { transits: [{ distance: '3900', cost: { duration: '1050' },
          segments: [{ bus: [] }, { bus: { buslines: [{ name: '地铁 8 号线' }] } }] }] } });
      }
      if (url.pathname === '/v3/distance')
        return answer({ results: [{ origin_id: '2', dest_id: '1', distance: '1200', duration: '100' },
          { origin_id: '1', dest_id: '1', distance: '900', duration: '90' }] });
      assert.equal(url.pathname, '/v3/traffic/status/rectangle');
      return answer({ trafficinfo: { evaluation: { status: '2' }, description: '合成路况', roads: [{}, {}] } });
    };
    const f = await fixture(undefined, undefined, undefined, undefined, { amap: config, amapFetch: fetcher });
    try {
      assert.equal(f.model.implements(amapPointType, 'Location'), true);
      assert.deepEqual(new Set(f.model.concreteTypes('Location')), new Set(['Place', amapPointType]));
      assert.equal(f.model.implements(amapDrivingEstimateType, 'DrivingEstimate'), true);
      assert.deepEqual(new Set(f.model.concreteTypes('DrivingEstimate')), new Set(['DidiDrivingEstimate', amapDrivingEstimateType]));
      assert(f.model.object(amapPointType).groups?.includes('Maps'));
      assert(f.model.object(amapDrivingEstimateType).groups?.includes('Maps'));

      const graph = new Objects(f.db, f.model, f.access);
      const call = async (action: string, input: Record<string, unknown>, requestId: string) => {
        const ref = await f.capabilities.actions.apply(f.access, f.model, action, input, requestId);
        return amapObservationResult.parse(await f.capabilities.functions.invoke(f.model, 'readAmapObservation',
          { observation: ref }, { objects: graph, principal, signal: AbortSignal.timeout(5000) }));
      };
      const search = await call('ResolveAmapAddress', { address: '测试地点', city: '上海市' }, 'geocode');
      assert.equal(search.kind, 'geocode');
      const candidate = search.candidates[0]!;
      const point = candidate.ref;
      assert.deepEqual(candidate.coordinates, { lat: 31.2, lng: 121.5 });
      assert.equal(candidate.coordinateSystem, 'gcj02');
      assert.equal(candidate.city, '上海市');
      assert.equal(candidate.pointOrigin, 'amap_geocode');
      assert.equal(candidate.evidence, 'provider_mock');

      const destination = {
        point: { lat: 31.211, lng: 121.51, coordinateSystem: 'gcj02' as const },
        cityCode: '021', adcode: '310000',
      };
      const origin = { place: point };
      const input = { origin, destination, mode: 'transit' };
      const transit = await call('PlanAmapRoute', input, 'bus');
      assert.equal(transit.kind, 'route');
      assert.deepEqual(transit.origin.ref, point);
      assert.equal(transit.origin.pointOrigin, 'amap_geocode');
      assert.equal(transit.destination.pointOrigin, 'caller_provided');
      assert.equal(transit.destination.evidence, 'pa_reported');
      assert.deepEqual(transit.destination.coordinates, { lat: 31.211, lng: 121.51 });
      assert.deepEqual(transit.options[0]?.lines, ['地铁 8 号线']);
      assert.equal(transit.options[0]?.durationSeconds, 1050);
      assert.deepEqual((await call('PlanAmapRoute', input, 'bus')).observation, transit.observation);
      assert.equal(webCalls.filter(path => path === '/v5/direction/transit/integrated').length, 1);
      let drivingObs: { type: string; id: string } | undefined;
      for (const mode of ['bicycling', 'walking', 'driving']) {
        const route = await call('PlanAmapRoute', { origin, destination, mode }, mode);
        assert.equal(route.kind, 'route');
        assert.equal(route.data.mode, mode);
        if (mode === 'driving') {
          assert.equal(route.options.length, 2);
          drivingObs = route.observation;
        }
      }
      // Undo a batched PlanAmapRoute: removes the observation + option children without removing the reused geocoded point.
      await f.capabilities.actions.undo(f.access, f.model, 'driving', 'undo-driving');
      assert.equal((await graph.read(point)).ref.id, point.id);
      await assert.rejects(graph.read(drivingObs!));
      assert.equal((await f.db.query(`SELECT count(*)::int n FROM ${f.db.schema}.objects WHERE type='AmapRouteObservation'`)).rows[0]?.n, 3);
      assert.equal((await f.db.query(`SELECT count(*)::int n FROM ${f.db.schema}.objects WHERE type='AmapRouteOption'`)).rows[0]?.n, 4);

      // Location polymorphism: AmapQueryPoint is queryable via Location Interface with Coordinates struct paths.
      const locations = await graph.query({
        type: 'Location',
        filter: { op: 'gt', property: 'coordinates.lat', value: 31.1 },
      });
      assert(locations.items.some(item => item.ref.id === point.id && item.ref.type === amapPointType));
      assert(locations.items.some(item => item.ref.id === transit.destination.ref.id && item.ref.type === amapPointType));

      // DrivingEstimate polymorphism: resolve DrivingEstimate.observe onto AmapDrivingEstimate.
      const observeDriving = f.capabilities.actions.resolve(f.access, f.model, {
        interface: { type: 'DrivingEstimate', action: 'observe', implementation: amapDrivingEstimateType },
        input: { origin: point, destination: transit.destination.ref },
      });
      assert.equal(observeDriving.action, 'ObserveAmapDrivingTime');
      const driving = await call(observeDriving.action, observeDriving.input, 'amap-driving');
      assert.equal(driving.kind, 'driving');
      assert.equal(driving.data.distanceMeters, 1100);
      assert.equal(driving.data.durationSeconds, 300);
      assert.equal(driving.data.evidence, 'provider_mock');
      assert.deepEqual(driving.origin.ref, point);
      assert.deepEqual(driving.destination.ref, transit.destination.ref);
      const estimates = await graph.query({ type: 'DrivingEstimate' });
      assert(estimates.items.some(item => item.ref.type === amapDrivingEstimateType && item.ref.id === driving.observation.id));
      const matrix = await call('MeasureAmapDistances', { origins: [origin, destination], destination, mode: 'driving' }, 'matrix');
      assert.equal(matrix.kind, 'distance');
      assert.deepEqual(matrix.legs.map(leg => leg.distanceMeters), [900, 1200]);
      assert.deepEqual(matrix.legs[0]?.origin.ref, point);
      const traffic = await call('InspectAmapTraffic', {
        southwest: { ...candidate.coordinates, coordinateSystem: candidate.coordinateSystem },
        northeast: destination.point,
      }, 'traffic');
      assert.equal(traffic.kind, 'traffic');
      assert.deepEqual([traffic.data.status, traffic.data.roadCount], ['slow', 2]);
      assert.deepEqual(traffic.area.southwest, { lat: 31.2, lng: 121.5 });
      assert.deepEqual(traffic.area.northeast, { lat: 31.211, lng: 121.51 });
      assert.equal((await graph.follow(traffic.observation, 'area')).length, 1);
      assert.equal(businessGrants(f.model).filter(grant => amapObservationAccountResources.has(grant.resource)).length,
        amapObservationAccountResources.size);
      const account = new Accounts(f.db, 'open'), owner = 'synthetic-amap-member';
      await account.provision(owner);
      await account.approve(owner);
      await syncAccountGrants(f.db, f.model);
      const limited = await Access.load(f.db, { owner, scopes: [], memberAccess: true });
      assert(!limited.allows({ ontology: 'Eigos', permission: 'apply_action', resource: 'Eigos/action/' + amapObservations.route.action }));
      assert.equal(webCalls[0], '/v3/geocode/geo');
    } finally { await f.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
