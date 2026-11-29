import assert from 'node:assert/strict';
import { test } from 'node:test';
import { digest } from '../packages/core/identity.js';
import { Ontology } from '../packages/ontology/model.js';
import { Access, businessGrants, setGrants } from '../packages/runtime/access.js';
import { assembleRuntime } from '../packages/runtime/assembly.js';
import { localEmbeddingVersion } from '../packages/runtime/local-embeddings.js';
import { Objects } from '../packages/runtime/objects.js';
import { project } from '../scripts/migrations/eigos-v51-to-v55.js';
import { document as v55Document, fixture, principal } from './fixture.js';
import { readV50 } from './fixtures/history/v50.js';

test('v51 -> v55 projection transform is pure, idempotent, and handles all refactored object shapes', () => {
  const amapPointV51 = {
    id: digest('amap-point-1'),
    name: '上海虹桥站',
    point: { latitude: 31.194123, longitude: 121.320456, coordinateSystem: 'gcj02' },
    cityCode: '021',
    adcode: '310112',
    evidence: 'amap_geocode',
  };
  const migratedPoint = project({ type: 'AmapQueryPoint', id: amapPointV51.id }, amapPointV51);
  assert.deepEqual(migratedPoint, {
    id: amapPointV51.id,
    name: '上海虹桥站',
    coordinates: { lat: 31.194123, lng: 121.320456 },
    coordinateSystem: 'gcj02',
    cityCode: '021',
    adcode: '310112',
    pointOrigin: 'amap_geocode',
    evidence: 'live_readonly',
  });
  assert.deepEqual(project({ type: 'AmapQueryPoint', id: amapPointV51.id }, migratedPoint), migratedPoint);

  const callerPointV51 = {
    id: digest('amap-point-2'),
    name: '用户坐标',
    point: { latitude: 31.23, longitude: 121.47, coordinateSystem: 'gcj02' },
    evidence: 'caller_provided',
  };
  const migratedCaller = project({ type: 'AmapQueryPoint', id: callerPointV51.id }, callerPointV51);
  assert.equal(migratedCaller.pointOrigin, 'caller_provided');
  assert.equal(migratedCaller.evidence, 'pa_reported');
  assert.deepEqual(project({ type: 'AmapQueryPoint', id: callerPointV51.id }, migratedCaller), migratedCaller);

  const flightWatchV51 = {
    id: digest('flight-watch-1'),
    name: 'MU5101',
    state: 'cancelled',
    reason: 'user_cancelled',
    status: { status: 'cancelled' },
    alert: {
      version: 1,
      createdAt: '2026-11-28T10:00:00.000Z',
      changes: ['status'],
      flight: { flightNumber: 'MU5101', status: 'cancelled' },
    },
  };
  const migratedWatch = project({ type: 'FlightWatch', id: flightWatchV51.id }, flightWatchV51);
  assert.equal(migratedWatch.state, 'canceled');
  assert.equal(migratedWatch.reason, 'user_canceled');
  assert.deepEqual(migratedWatch.status, { status: 'canceled' });
  assert.deepEqual(migratedWatch.alert, {
    version: 1,
    createdAt: '2026-11-28T10:00:00.000Z',
    changes: ['status'],
    flight: { flightNumber: 'MU5101', status: 'canceled' },
  });
  assert.deepEqual(project({ type: 'FlightWatch', id: flightWatchV51.id }, migratedWatch), migratedWatch);

  const areaV51 = {
    id: digest('area-1'),
    name: '陆家嘴',
    southwest: { latitude: 31.22, longitude: 121.49, coordinateSystem: 'gcj02' },
    northeast: { latitude: 31.25, longitude: 121.52, coordinateSystem: 'gcj02' },
  };
  const migratedArea = project({ type: 'AmapTrafficArea', id: areaV51.id }, areaV51);
  assert.deepEqual(migratedArea, {
    id: areaV51.id,
    name: '陆家嘴',
    southwest: { lat: 31.22, lng: 121.49 },
    northeast: { lat: 31.25, lng: 121.52 },
    coordinateSystem: 'gcj02',
  });
  assert.deepEqual(project({ type: 'AmapTrafficArea', id: areaV51.id }, migratedArea), migratedArea);

  const continuityV51 = {
    id: digest('continuity-1'),
    sources: {
      plan: { type: 'SchedulePlan', id: 'p1' },
      flightWatch: { type: 'FlightWatch', id: 'fw1' },
      originalHotelCheckIn: '2026-12-01',
    },
    flightObservation: { status: 'cancelled' },
    hotelObservation: { state: 'cancelled' },
    assessment: { kind: 'original_cancelled', detail: 'hotel_booking_cancelled' },
  };
  const migratedContinuity = project({ type: 'ItineraryContinuity', id: continuityV51.id }, continuityV51);
  assert.deepEqual(migratedContinuity.sources, { originalHotelCheckIn: '2026-12-01' });
  assert.deepEqual(migratedContinuity.flightObservation, { status: 'canceled' });
  assert.deepEqual(migratedContinuity.hotelObservation, { state: 'canceled' });
  assert.deepEqual(migratedContinuity.assessment, { kind: 'original_canceled', detail: 'hotel_booking_canceled' });
  assert.deepEqual(project({ type: 'ItineraryContinuity', id: continuityV51.id }, migratedContinuity), migratedContinuity);

  const diningV51 = {
    id: digest('dining-1'),
    name: '南巷小馆',
    terms: { restaurant: '南巷小馆', city: '上海', date: '2026-12-10', time: '19:00', partySize: 2 },
    environment: 'synthetic',
    channel: 'web',
    binding: digest('binding-1'),
    state: 'prepared',
    receipt: null,
  };
  const migratedDining = project({ type: 'DiningReservation', id: diningV51.id }, diningV51);
  assert.equal(migratedDining.state, 'offered');
  assert.equal(migratedDining.restaurant, '南巷小馆');
  assert.equal(typeof migratedDining.termsDigest, 'string');
  assert.deepEqual(migratedDining.receipts, []);
  assert.equal('terms' in migratedDining, false);
  assert.equal('receipt' in migratedDining, false);
  assert.deepEqual(project({ type: 'DiningReservation', id: diningV51.id }, migratedDining), migratedDining);
});

test('metadata.prepare and activate rehearse live v51 -> v55 projection migration with source_values and object_edits', async () => {
  const v51 = readV50();
  v51.version = '51';
  const f = await fixture();
  try {
    // Publish a standalone v51 baseline on a fresh schema via an empty runtime matching v51 function contracts.
    const stubProjection = {
      assertCurrent: async () => {},
      apply: async () => ({ receipt: { type: 'SourceReceipt', id: 'stub' }, objects: [] }),
    };
    const previousRuntime = assembleRuntime(
      f.db,
      new Ontology(v51).resolvedDocument.functionTypes,
      new Map(new Ontology(v51).resolvedDocument.functionTypes.map(fn => [fn.apiName, async () => ({})])),
      new Map(v51.dataSources.map(source => [source.apiName, stubProjection])),
      { functions: [localEmbeddingVersion] },
    );
    // Reset to a fresh v51 baseline by dropping and re-initializing schema state cleanly.
    await f.db.query(`DROP SCHEMA ${f.schema} CASCADE`);
    await f.db.initialize();
    await setGrants(f.db, 'deployment', [{ resource: 'Eigos', permission: 'manage_definition' }]);
    const publisher = await Access.load(f.db, { owner: 'deployment', scopes: [] });
    const v51Model = await f.metadata.publish(v51, previousRuntime, publisher);
    await setGrants(f.db, principal.owner, businessGrants(v51Model, f.db.sandboxEnabled));
    const v51Access = await Access.load(f.db, principal);
    const v51Objects = new Objects(f.db, v51Model, v51Access);

    // Seed exact production-shaped AmapQueryPoint (object_edits: created + subsequent edit)
    const amapRef1 = { type: 'AmapQueryPoint', id: digest('prod-amap-1') };
    const amapRef2 = { type: 'AmapQueryPoint', id: digest('prod-amap-2') };
    await v51Objects.create(amapRef1, {
      id: amapRef1.id,
      name: '虹桥机场T2',
      point: { latitude: 31.1979, longitude: 121.3363, coordinateSystem: 'gcj02' },
      cityCode: '021',
      adcode: '310112',
      evidence: 'amap_geocode',
    });
    const rev1 = (await v51Objects.read(amapRef1)).revision;
    await v51Objects.edit(amapRef1, rev1, {
      point: { latitude: 31.1981, longitude: 121.3365, coordinateSystem: 'gcj02' },
    });
    await v51Objects.create(amapRef2, {
      id: amapRef2.id,
      name: '外滩出发点',
      point: { latitude: 31.2397, longitude: 121.4908, coordinateSystem: 'gcj02' },
      evidence: 'caller_provided',
    });

    // Seed v51 AmapTrafficArea (southwest/northeast as GeoPoints without top-level coordinateSystem)
    const areaRef = { type: 'AmapTrafficArea', id: digest('prod-amap-area-1') };
    await v51Objects.create(areaRef, {
      id: areaRef.id,
      name: '陆家嘴',
      southwest: { latitude: 31.22, longitude: 121.49, coordinateSystem: 'gcj02' },
      northeast: { latitude: 31.25, longitude: 121.52, coordinateSystem: 'gcj02' },
    });

    // Seed exact production-shaped FlightWatch (BOTH source_values AND object_edits, state='cancelled', reason='user_cancelled')
    const nowIso = '2026-11-28T10:00:00.000Z';
    const watchRef = { type: 'FlightWatch', id: digest('prod-flight-watch-1') };
    const watchPropsV51 = {
      id: watchRef.id,
      name: 'MU5101 SHA-PEK',
      settings: {
        flightNumber: 'MU5101',
        departureDate: '2026-12-01',
        origin: 'SHA',
        destination: 'PEK',
        monitorUntil: '2026-12-01T12:00:00.000Z',
        maxChecks: 8,
      },
      scheduleId: 'sched-prod-1',
      sourceAuthority: digest('auth-1'),
      checks: 1,
      state: 'monitoring',
      reason: 'checked',
      checkedAt: nowIso,
      nextCheckAt: '2026-11-28T11:00:00.000Z',
      status: {
        flightNumber: 'MU5101',
        departureDate: '2026-12-01',
        origin: 'SHA',
        destination: 'PEK',
        originName: 'Shanghai Hongqiao',
        destinationName: 'Beijing Capital',
        carrier: 'MU',
        codeshareFlightNumber: null,
        status: 'scheduled',
        providerStatus: 'Plan',
        scheduledDeparture: '2026-12-01T08:00:00+08:00',
        estimatedDeparture: null,
        actualDeparture: null,
        scheduledArrival: '2026-12-01T10:15:00+08:00',
        estimatedArrival: null,
        actualArrival: null,
        departureTerminal: 'T2',
        arrivalTerminal: 'T2',
        gate: null,
      },
      observedAt: nowIso,
      knownGate: null,
      knownTerminal: 'T2',
      alert: null,
      alertVersion: 0,
    };
    await v51Objects.ingestBatch([{ ref: watchRef, properties: watchPropsV51 }], 'VariFlight', nowIso);
    const watchRev = (await v51Objects.read(watchRef)).revision;
    await v51Objects.edit(watchRef, watchRev, {
      state: 'cancelled',
      reason: 'user_cancelled',
      nextCheckAt: null,
    });

    // Without transform, preparing v55 fails on the v51 rows.
    await assert.rejects(f.metadata.prepare(v55Document, f.capabilities, publisher));

    // With scripts/migrations/eigos-v51-to-v55.ts `project`, prepare + activate succeeds cleanly!
    const prepared = await f.metadata.prepare(v55Document, f.capabilities, publisher, project);
    const activated = await f.metadata.activate(prepared.release, f.capabilities, publisher);
    assert.equal(activated.document.version, v55Document.version);

    await setGrants(f.db, principal.owner, businessGrants(activated, f.db.sandboxEnabled));
    const v55Access = await Access.load(f.db, principal);
    const v55Objects = new Objects(f.db, activated, v55Access);

    const p1 = await v55Objects.read(amapRef1);
    assert.deepEqual(p1.properties.coordinates, { lat: 31.1981, lng: 121.3365 });
    assert.equal(p1.properties.coordinateSystem, 'gcj02');
    assert.equal(p1.properties.pointOrigin, 'amap_geocode');
    assert.equal(p1.properties.evidence, 'live_readonly');

    const p2 = await v55Objects.read(amapRef2);
    assert.deepEqual(p2.properties.coordinates, { lat: 31.2397, lng: 121.4908 });
    assert.equal(p2.properties.pointOrigin, 'caller_provided');
    assert.equal(p2.properties.evidence, 'pa_reported');

    const area = await v55Objects.read(areaRef);
    assert.deepEqual(area.properties.southwest, { lat: 31.22, lng: 121.49 });
    assert.deepEqual(area.properties.northeast, { lat: 31.25, lng: 121.52 });
    assert.equal(area.properties.coordinateSystem, 'gcj02');

    const w = await v55Objects.read(watchRef);
    assert.equal(w.properties.state, 'canceled');
    assert.equal(w.properties.reason, 'user_canceled');
  } finally {
    await f.close();
  }
});
