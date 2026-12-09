import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../apps/gateway/app.js';
import { Worker } from '../apps/worker/worker.js';
import { createCapabilities } from '../packages/capabilities/index.js';
import { readConfig } from '../packages/core/config.js';
import { digest } from '../packages/core/identity.js';
import { amapObservationResult } from '../packages/ontology/amap-observations.js';
import { decisionRecordInterfaceName } from '../packages/ontology/decision-definition.js';
import {
  eventTripDecisionObservationSource,
  eventTripDecisionObservationType,
  eventTripDecisionPolicyName,
  eventTripDecisionType,
} from '../packages/ontology/event-trip-decisions.js';
import {
  flightWebhookEventType,
  flightWebhookSource,
  hotelWebhookEventType,
  hotelWebhookSource,
  merchantCallbackEventType,
  merchantCallbackSource,
} from '../packages/ontology/listeners.js';
import { personalPlaceVersionType } from '../packages/ontology/personal-places.js';
import { rideWatchRead } from '../packages/ontology/ride-watch.js';
import { Access, businessGrants, setGrants } from '../packages/runtime/access.js';
import { ChangeSubscriptions, type ChangeWake } from '../packages/runtime/change-subscriptions.js';
import type { GenericDecisionMemory } from '../packages/runtime/decision-loop.js';
import { Indexing } from '../packages/runtime/indexing.js';
import { KernelClient } from '../packages/runtime/kernel/client.js';
import { Objects } from '../packages/runtime/objects.js';
import { ObservationInterests } from '../packages/runtime/observation-interests.js';
import { Scenarios } from '../packages/runtime/scenarios.js';
import { ScheduledActionRunner, ScheduledActions } from '../packages/runtime/scheduled-actions.js';
import { SemanticIndexer } from '../packages/runtime/semantic-indexer.js';
import { ontologyServices } from '../packages/runtime/services.js';
import { OntologyClient } from '../packages/sdk/client.js';
import { testConnection as amapTestConnection } from './amap-fixture.js';
import { fixture, principal } from './fixture.js';

const binary = process.env.EIGOS_KERNEL_BIN;
const at = (minutes = 0) => new Date(Date.now() + minutes * 60_000).toISOString();

function signHmac(secret: string, ts: string, rawBody: string) {
  return 'sha256=' + createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex');
}

async function withQueryKernels<T>(use: ReturnType<typeof Objects.kernels>, operation: () => Promise<T>) {
  const previous = Objects.kernels;
  Objects.kernels = () => use;
  try {
    return await operation();
  } finally {
    Objects.kernels = previous;
  }
}

async function wakes(f: Awaited<ReturnType<typeof fixture>>, subscription: string) {
  const { rows } = await f.db.query<{ message: string }>(
    `SELECT message FROM ${f.db.schema}.task_inbox_events WHERE owner=$1 AND request_id LIKE $2 ORDER BY received_at, position`,
    [principal.owner, `subscription:${subscription}:%`],
  );
  return rows.map(row => JSON.parse(row.message) as ChangeWake);
}

async function drainSubscriptions(subscriptions: ChangeSubscriptions, f: Awaited<ReturnType<typeof fixture>>) {
  await f.db.query(`UPDATE ${f.db.schema}.change_subscriptions SET last_scan=NULL`);
  while (await subscriptions.scanOne()) {
    await f.db.query(
      `UPDATE ${f.db.schema}.change_subscriptions SET last_scan=NULL WHERE position<(SELECT coalesce(max(commit_seq),0) FROM ${f.db.schema}.change_commits)`,
    );
  }
}

function synthEmbed(text: string): number[] {
  const lower = text.toLowerCase();
  const vec = [
    lower.includes('pudong') ? 1 : 0.05,
    lower.includes('bund') ? 1 : 0.05,
    lower.includes('hongqiao') ? 1 : 0.05,
    (text.length % 11) * 0.02 + 0.05,
  ];
  const norm = Math.hypot(...vec);
  return vec.map(v => v / norm);
}

test('EIGOS v56 Phase 2 (P4A): RefreshFlightWatch and CheckDidiRideWatch atomically persist live telemetry to time_series_points', async () => {
  const f = await fixture();
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'eigos-phase2-telemetry-')));
  try {
    assert(Number(f.model.document.version) >= 56);
    const keyFile = join(dir, 'fr24-key');
    const connection = join(dir, 'fr24-connection.json');
    const packageDir = join(dir, 'node_modules', '@flightradar24', 'fr24api-mcp');
    const entrypoint = join(packageDir, 'build', 'index.js');
    await mkdir(dirname(entrypoint), { recursive: true });
    await writeFile(join(packageDir, 'package.json'), JSON.stringify({
      name: '@flightradar24/fr24api-mcp', version: '1.0.2', type: 'module',
    }));
    const key = 'synthetic-phase2-fr24-key';
    await writeFile(keyFile, key, { mode: 0o600 });
    await writeFile(connection, JSON.stringify({
      owner: principal.owner,
      active: true,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      keyFile,
      keySha256: createHash('sha256').update(key).digest('hex'),
    }), { mode: 0o600 });
    await writeFile(entrypoint, String.raw`
      import { createInterface } from 'node:readline';
      for await (const line of createInterface({ input: process.stdin })) {
        const req = JSON.parse(line);
        if (req.id === undefined) continue;
        if (req.method === 'initialize') {
          console.log(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: {
            protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'FR24 Synthetic', version: '1.0.2' },
          }}));
          continue;
        }
        const match = {
          fr24_id: 'f002a002', flight: 'MU5102', orig_iata: 'PEK', dest_iata: 'SHA',
          callsign: 'CES5102', lat: 34.2, lon: 120.2, alt: 31200, gspeed: 445, eta: null,
          timestamp: new Date().toISOString(), source: 'ADSB',
        };
        console.log(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: {
          isError: false,
          content: [{ type: 'text', text: 'Found 1 flights (full details):' + String.fromCharCode(10) + JSON.stringify([match]) }],
        }}));
      }
    `);

    const capabilities = createCapabilities(f.db, f.source, {}, undefined, undefined, {
      fr24: connection,
      fr24Entrypoint: entrypoint,
    });
    const worker = new Worker(
      f.tasks,
      f.agent,
      new ScheduledActions(f.db),
      new ScheduledActionRunner(f.db, f.metadata, f.tasks, capabilities.actions),
    );
    const services = ontologyServices(
      f.db, f.metadata, capabilities, capabilities.functions, capabilities.effects, capabilities.actions, f.model.document.id,
    );
    const graph = new Objects(f.db, f.model, f.access);

    // 1. FlightWatch telemetry sync (trackSeries WGS84 + altitudeSeries ft)
    const watchRef = await capabilities.actions.apply(f.access, f.model, 'StartFlightWatch', {
      flightNumber: 'MU5102',
      origin: 'PEK',
      destination: 'SHA',
      departureDate: new Date().toISOString().slice(0, 10),
      monitorUntil: at(60),
      maxChecks: 3,
      sources: ['Flightradar24'],
    }, 'phase2-flight-watch');
    await f.db.query(`UPDATE ${f.db.schema}.tasks SET available_at=now()-interval '1 second' WHERE state='submitted'`);
    assert.equal(await worker.runOne('scheduled'), true);

    const storedFlightWatch = await graph.read(watchRef);
    assert.deepEqual(storedFlightWatch.properties.trackSeries, {
      sync: 'flight-track', seriesId: watchRef.id, crs: 'WGS84',
    });
    assert.deepEqual(storedFlightWatch.properties.altitudeSeries, {
      sync: 'flight-altitude', seriesId: watchRef.id, valueKind: 'numeric', unit: 'ft',
    });

    const trackRead = await services.get('read_time_series')!.invoke(principal, {
      object: watchRef,
      property: 'trackSeries',
      spatialFilter: { op: 'withinDistanceMeters', crs: 'WGS84', lat: 34.2, lng: 120.2, meters: 1000 },
    }) as { points: { lat: number; lng: number; altitude: number; speed: number; crs: string }[] };
    assert.equal(trackRead.points.length, 1);
    assert.equal(trackRead.points[0]!.lat, 34.2);
    assert.equal(trackRead.points[0]!.lng, 120.2);
    assert.equal(trackRead.points[0]!.altitude, 31200);
    assert.equal(trackRead.points[0]!.speed, 445);
    assert.equal(trackRead.points[0]!.crs, 'WGS84');

    // Cross-CRS query on WGS84 FlightWatch trajectory is rejected!
    await assert.rejects(
      services.get('read_time_series')!.invoke(principal, {
        object: watchRef,
        property: 'trackSeries',
        spatialFilter: { op: 'withinDistanceMeters', crs: 'GCJ-02', lat: 34.2, lng: 120.2, meters: 1000 },
      }),
      /CRS|crs|coordinate/i,
    );

    const altRead = await services.get('read_time_series')!.invoke(principal, {
      object: watchRef,
      property: 'altitudeSeries',
      window: { kind: 'tumbling', sizeMs: 60_000, aggregate: 'max' },
    }) as { buckets: { value: number; count: number }[] };
    assert.equal(altRead.buckets.length, 1);
    assert.equal(altRead.buckets[0]!.value, 31200);

    // 2. DidiRideWatch ETA telemetry sync (didi-ride-eta)
    const trip = { type: 'EventTrip', id: 'phase2-didi-trip' };
    const order = { type: 'DidiRideOrder', id: 'phase2-didi-order' };
    await graph.create(trip, {
      id: trip.id, name: 'Phase2 DiDi Trip', eventStart: at(40), eventEnd: at(100), callAt: at(-10),
      departAt: at(-5), arriveAt: at(25), waitMinutes: 5, entryMinutes: 10,
      state: 'dispatched', permit: null, scheduleId: null, sourceTaskId: null,
      eventIdentity: 'p2-ev', eventBindingId: 'p2-bind', sourceAuthority: digest(f.provider.source.bindingId),
      venueAddress: 'Shanghai Bund', nextCheckAt: null,
    });
    await graph.create(order, {
      id: order.id, name: 'Phase2 DiDi Order', orderId: 'p2-order-001', status: 'created', state: 'created',
      independentRead: false, evidence: 'synthetic', observedAt: at(), contentDigest: 'a'.repeat(64),
      bindingId: f.provider.source.bindingId,
      commitmentState: 'confirmed', termsDigest: 'a'.repeat(64), receipts: [],
      originName: 'Shanghai Hongqiao', destinationName: 'Shanghai Bund', city: 'Shanghai',
    });
    await graph.link({ type: 'TripOrder', from: trip, to: order });

    let eta = 8;
    let tick = 0;
    f.provider.source.orders!.observe = async (orderId: string) => ({
      orderId,
      statusCode: 1,
      observedAt: new Date(Date.now() + ++tick * 5000).toISOString(),
      contentDigest: digest(['eta', tick, eta]),
      driver: { name: 'Driver', carModel: 'Sedan', carPlate: '沪A-TEST1' },
      etaMinutes: eta,
      distanceKm: eta * 0.4,
    });
    const rideWatchRef = await f.capabilities.actions.apply(f.access, f.model, 'StartDidiRideWatch', {
      order, expiresAt: at(30), notifyArrival: false,
    }, 'phase2-ride-watch');
    const runRideCheck = async () => {
      await f.db.query(
        `UPDATE ${f.db.schema}.tasks SET available_at=clock_timestamp()
          WHERE id=(SELECT task_id FROM ${f.db.schema}.scheduled_actions WHERE id=$1)`,
        [rideWatchRef.id],
      );
      assert.equal(await f.worker.runOne('scheduled'), true);
    };
    await runRideCheck();
    eta = 4;
    await runRideCheck();

    // v50 readDidiRideWatch contract remains 100% intact!
    const readRide = rideWatchRead.parse(await f.capabilities.functions.invoke(
      f.model, 'readDidiRideWatch', { watch: rideWatchRef },
      { objects: graph, principal, signal: AbortSignal.timeout(5000) },
    ));
    assert.equal(readRide.etaMinutes, 4);

    // Native etaSeries persisted and readable via read_time_series!
    const storedRideWatch = await graph.read(rideWatchRef);
    assert.deepEqual(storedRideWatch.properties.etaSeries, {
      sync: 'didi-ride-eta', seriesId: rideWatchRef.id, valueKind: 'numeric', unit: 'min',
    });
    const etaRead = await services.get('read_time_series')!.invoke(principal, {
      object: rideWatchRef,
      property: 'etaSeries',
      window: { kind: 'tumbling', sizeMs: 600_000, aggregate: 'avg' },
    }) as { buckets: { value: number; count: number }[] };
    assert.equal(etaRead.buckets.length, 1);
    assert.equal(etaRead.buckets[0]!.count, 2);
    assert.equal(etaRead.buckets[0]!.value, 6);
  } finally {
    await f.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('EIGOS v56 Phase 2 (P4B + P2): Amap native geospatial writing, R-Tree spatial search Functions, PersonalPlaceVersion.location & Geofence subscription', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eigos-phase2-geo-'));
  let f: Awaited<ReturnType<typeof fixture>> | undefined;
  let kernel: KernelClient | undefined;
  try {
    const amapConfig = await amapTestConnection(dir);
    const amapFetch: typeof fetch = async target => {
      const url = new URL(String(target));
      if (url.pathname === '/v3/geocode/geo') {
        const addr = url.searchParams.get('address') ?? '';
        const loc = addr.includes('外滩') ? '121.4900,31.2400' : '121.3200,31.1950';
        return Response.json({
          status: '1',
          geocodes: [{ location: loc, level: '兴趣点', adcode: '310101', citycode: '021', city: '上海市' }],
        });
      }
      assert.equal(url.pathname, '/v3/traffic/status/rectangle');
      return Response.json({
        status: '1',
        trafficinfo: { evaluation: { status: '2' }, description: '外滩核心区缓行', roads: [{}, {}] },
      });
    };
    f = await fixture(undefined, undefined, undefined, undefined, { amap: amapConfig, amapFetch });
    const graph = new Objects(f.db, f.model, f.access);
    const services = ontologyServices(
      f.db, f.metadata, f.capabilities, f.capabilities.functions, f.capabilities.effects, f.capabilities.actions, f.model.document.id,
    );

    // 1. Amap Actions populate native GCJ-02 location & bounds while preserving v50 readAmapObservation!
    const bundObs = await f.capabilities.actions.apply(f.access, f.model, 'ResolveAmapAddress', {
      address: '上海外滩中心', city: '上海市',
    }, 'p2-amap-bund');
    const hongqiaoObs = await f.capabilities.actions.apply(f.access, f.model, 'ResolveAmapAddress', {
      address: '上海虹桥枢纽', city: '上海市',
    }, 'p2-amap-hq');
    const trafficObs = await f.capabilities.actions.apply(f.access, f.model, 'InspectAmapTraffic', {
      southwest: { lat: 31.2300, lng: 121.4800, coordinateSystem: 'gcj02' },
      northeast: { lat: 31.2500, lng: 121.5000, coordinateSystem: 'gcj02' },
    }, 'p2-amap-traffic');

    const bundRead = amapObservationResult.parse(await f.capabilities.functions.invoke(
      f.model, 'readAmapObservation', { observation: bundObs },
      { objects: graph, principal, signal: AbortSignal.timeout(5000) },
    ));
    assert.equal(bundRead.kind, 'geocode');
    const bundPointRef = bundRead.candidates[0]!.ref;
    const bundPoint = await graph.read(bundPointRef);
    assert.deepEqual(bundPoint.properties.location, { lat: 31.24, lng: 121.49, crs: 'GCJ-02' });

    const trafficRead = amapObservationResult.parse(await f.capabilities.functions.invoke(
      f.model, 'readAmapObservation', { observation: trafficObs },
      { objects: graph, principal, signal: AbortSignal.timeout(5000) },
    ));
    assert.equal(trafficRead.kind, 'traffic');
    const [areaObj] = await graph.follow(trafficObs, 'area');
    assert.ok(areaObj);
    assert.equal((areaObj.properties.bounds as { type: string; crs: string }).type, 'Polygon');
    assert.equal((areaObj.properties.bounds as { type: string; crs: string }).crs, 'GCJ-02');

    // 2. Spatial Search Functions (tested on PG and, if EIGOS_KERNEL_BIN is present, on Rust DataFusion R-Tree Kernel!)
    const runSpatialChecks = async (evalGraph: Objects) => {
      const nearby = await f!.capabilities.functions.invoke(f!.model, 'findNearbyAmapPoints', {
        center: { lat: 31.2405, lng: 121.4905, crs: 'GCJ-02' },
        radiusMeters: 2000,
      }, { objects: evalGraph, principal, signal: AbortSignal.timeout(5000) }) as { items: { ref: { id: string } }[] };
      assert.deepEqual(nearby.items.map(i => i.ref.id), [bundPointRef.id]);

      const inArea = await f!.capabilities.functions.invoke(f!.model, 'findAmapPointsInTrafficArea', {
        area: areaObj.ref,
      }, { objects: evalGraph, principal, signal: AbortSignal.timeout(5000) }) as { items: { ref: { id: string } }[] };
      assert.deepEqual(inArea.items.map(i => i.ref.id), [bundPointRef.id]);

      // Cross-CRS query is rejected!
      await assert.rejects(
        f!.capabilities.functions.invoke(f!.model, 'findNearbyAmapPoints', {
          center: { lat: 31.2405, lng: 121.4905, crs: 'WGS84' },
          radiusMeters: 2000,
        }, { objects: evalGraph, principal, signal: AbortSignal.timeout(5000) }),
        /CRS|crs|coordinate/i,
      );
    };

    await runSpatialChecks(graph);
    if (binary) {
      kernel = await KernelClient.start(binary);
      await kernel.load(f.db, f.model, process.env.EIGOS_TEST_DATABASE_URL!);
      await withQueryKernels({ mode: 'route', registry: { kernelFor: async () => kernel } }, async () => {
        await runSpatialChecks(new Objects(f!.db, f!.model, f!.access));
      });
    }

    // 3. PersonalPlaceVersion.location (CONFIDENTIAL) + backward-compatible SavePersonalPlace update
    const placeRef = await f.capabilities.actions.apply(f.access, f.model, 'SavePersonalPlace', {
      role: 'home', address: '中山东一路 18 号', city: '上海市', confirmed: true, expectedRevision: 0,
    }, 'p2-personal-save-1');
    const [v1] = await graph.follow(placeRef, 'currentVersion');
    assert.ok(v1);
    assert.equal(v1.ref.type, personalPlaceVersionType);
    await f.capabilities.actions.apply(f.access, f.model, 'AttachPersonalPlaceLocation', {
      version: v1.ref, expectedRevision: v1.revision, location: { lat: 31.238, lng: 121.49, crs: 'GCJ-02' },
    }, 'p2-personal-loc-1');
    const v1After = await graph.read(v1.ref);
    assert.deepEqual(v1After.properties.location, { lat: 31.238, lng: 121.49, crs: 'GCJ-02' });

    // Subsequent SavePersonalPlace succeeds cleanly even though current version carries native `location`!
    const currentPlace = await graph.read(placeRef);
    await f.capabilities.actions.apply(f.access, f.model, 'SavePersonalPlace', {
      role: 'home', address: '陆家嘴环路 1000 号', city: '上海市', confirmed: true, expectedRevision: currentPlace.revision,
    }, 'p2-personal-save-2');
    const [v2] = await graph.follow(placeRef, 'currentVersion');
    assert.equal(v2?.properties.address, '陆家嘴环路 1000 号');

    // 4. subscribe_changes / list_change_subscriptions / cancel_change_subscription with Geofence trigger
    const sub = await services.get('subscribe_changes')!.invoke(principal, {
      requestId: 'p2-geofence-bund',
      conversationId: 'p2-geo-conv',
      geofence: {
        type: 'Place',
        property: 'location',
        trigger: 'enter',
        region: {
          op: 'withinPolygon',
          crs: 'GCJ-02',
          polygon: {
            type: 'Polygon',
            coordinates: [[
              [121.48, 31.23],
              [121.50, 31.23],
              [121.50, 31.25],
              [121.48, 31.25],
              [121.48, 31.23],
            ]],
          },
        },
      },
    }) as { id: string };
    const listed = await services.get('list_change_subscriptions')!.invoke(principal, {}) as { id: string }[];
    assert(listed.some(item => item.id === sub.id));

    const subscriptions = new ChangeSubscriptions(f.db, f.tasks);
    const vehiclePlace = { type: 'Place', id: 'p2-geofence-car' };
    await graph.create(vehiclePlace, {
      id: vehiclePlace.id, name: 'Moving Car', city: 'Shanghai', address: 'Hongqiao',
      coordinates: { lat: 31.195, lng: 121.32 }, coordinateSystem: 'GCJ02',
      sourceBinding: 'synthetic', observedAt: at(), location: { lat: 31.195, lng: 121.32, crs: 'GCJ-02' },
    });
    await drainSubscriptions(subscriptions, f);
    assert.equal((await wakes(f, sub.id)).length, 0, 'outside creation does not fire enter geofence');

    // Move inside Bund polygon -> triggers 1 enter wake with zero coordinate leakage!
    const rev1 = (await graph.read(vehiclePlace)).revision;
    await graph.edit(vehiclePlace, rev1, { location: { lat: 31.24, lng: 121.49, crs: 'GCJ-02' } });
    await drainSubscriptions(subscriptions, f);
    const firstWakes = await wakes(f, sub.id);
    assert.equal(firstWakes.length, 1);
    assert(!JSON.stringify(firstWakes[0]).includes('31.24'), 'geofence wake never leaks raw coordinates');

    // Inside -> inside edit is suppressed!
    const rev2 = (await graph.read(vehiclePlace)).revision;
    await graph.edit(vehiclePlace, rev2, { location: { lat: 31.241, lng: 121.491, crs: 'GCJ-02' } });
    await drainSubscriptions(subscriptions, f);
    assert.equal((await wakes(f, sub.id)).length, 1);

    await services.get('cancel_change_subscription')!.invoke(principal, { id: sub.id });
    assert.equal(hongqiaoObs.type, 'AmapGeocodeObservation');
  } finally {
    await kernel?.stop();
    await f?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('EIGOS v56 Phase 2 (P3): EventTripDepartureDecisionPolicy captures, observes, verifies, and recalls departure lessons without colliding with ItineraryContinuityDecisionPolicy', async () => {
  const f = await fixture();
  const reviewer = { ...principal, owner: 'event-trip-decision-reviewer' };
  const config = readConfig({
    DATABASE_URL: process.env.EIGOS_TEST_DATABASE_URL,
    EIGOS_AUTH_MODE: 'development',
    EIGOS_DEV_TOKEN: 'eigos-phase2-p3-token-'.repeat(3),
  });
  const { app } = createApp(config, f.db, f.source, async token => {
    if (token === 'owner-tok') return principal;
    if (token === 'reviewer-tok') return reviewer;
    throw new Error('Unknown identity');
  });
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const ownerClient = new OntologyClient({ baseUrl, token: 'owner-tok' });
    const reviewerClient = new OntologyClient({ baseUrl, token: 'reviewer-tok' });

    assert.ok(f.model.decisionPolicies.has(eventTripDecisionPolicyName));
    assert.ok(f.model.implements(eventTripDecisionType, decisionRecordInterfaceName));

    const readGrants = businessGrants(f.model, true);
    await setGrants(f.db, principal.owner, [
      ...readGrants,
      { resource: 'Eigos/datasource/' + eventTripDecisionObservationSource, permission: 'ingest_source' },
    ]);
    await setGrants(f.db, reviewer.owner, readGrants);

    const graph = new Objects(f.db, f.model, f.access);
    const scenarios = new Scenarios(f.db);
    const venueAddress = 'Shanghai Pudong Convention Center Hall B';

    async function proposeTripDeparture(tripId: string, dayOffset: number, leadMinutes: number) {
      const eventStart = new Date(Date.UTC(2026, 11, 10 + dayOffset, 10, 0, 0)).toISOString();
      const eventEnd = new Date(Date.UTC(2026, 11, 10 + dayOffset, 12, 0, 0)).toISOString();
      const initialDepart = new Date(Date.parse(eventStart) - 30 * 60_000).toISOString();
      const proposedDepart = new Date(Date.parse(eventStart) - leadMinutes * 60_000).toISOString();
      const tripRef = { type: 'EventTrip', id: tripId };
      await graph.create(tripRef, {
        id: tripId, name: `Summit Trip ${tripId}`, eventStart, eventEnd,
        callAt: new Date(Date.parse(initialDepart) - 10 * 60_000).toISOString(),
        departAt: initialDepart, arriveAt: new Date(Date.parse(eventStart) - 5 * 60_000).toISOString(),
        waitMinutes: 5, entryMinutes: 5, state: 'proposed', permit: null, scheduleId: null,
        sourceTaskId: null, eventIdentity: `ev-${tripId}`, eventBindingId: 'bind-1',
        sourceAuthority: digest('auth-1'), venueAddress, nextCheckAt: null,
      });

      const draft = await scenarios.create(f.access, f.model, {
        requestId: `p2-trip-scen-${tripId}`,
        name: `Adjust departure for ${tripId}`,
      });
      const scenModel = await scenarios.view(f.access, f.model, draft.id);
      const scenGraph = new Objects(f.db, scenModel, f.access);
      const current = await scenGraph.read(tripRef);
      await scenGraph.edit(tripRef, current.revision, { departAt: proposedDepart });
      const prop = ownerClient.scenario(draft.id);
      await prop.inviteReviewers((await prop.inspect()).revision, [reviewer.owner]);
      return { tripRef, revClient: reviewerClient.scenario(draft.id) };
    }

    // Day 1: Reviewer inspects -> matches EventTripDepartureDecisionPolicy (0 prior lessons)
    const day1 = await proposeTripDeparture('p2-trip-day1', 0, 45);
    const review1 = await day1.revClient.inspectReview<GenericDecisionMemory>();
    assert.ok(review1.decisionMemory);
    assert.equal(review1.decisionMemory.policy, eventTripDecisionPolicyName);
    assert.deepEqual(review1.decisionMemory.prior, []);

    await day1.revClient.approveReview(review1.revision, review1.snapshot, {
      decision: {
        reason: 'Leave 45 minutes early for Pudong hall security check.',
        alternative: 'Leave 30 minutes early',
        rejectedBecause: 'Morning tunnel congestion risk',
        expectedMetrics: { expectedLeadMinutes: 45, expectedArrivalBufferMinutes: 15 },
      },
    });

    const [decision1] = (await ownerClient.query({
      type: eventTripDecisionType,
      from: { object: day1.tripRef, link: 'departureDecisions' },
    })).items;
    assert.ok(decision1);
    assert.equal(decision1.properties.state, 'pending_observation');

    // Auto-mounted ObservationInterest watches EventTripDecisionStateLog
    const ownerAccess = await Access.load(f.db, principal);
    const interests = await new ObservationInterests(f.db, f.metadata).list(
      ownerAccess,
      f.model,
      { object: decision1.ref },
    );
    assert.equal(interests.items.length, 1);

    // Submit independent arrival outcome observation via Indexing
    const obsId = 'obs-event-trip-day1';
    const indexing = new Indexing(f.db, f.metadata);
    const observedAt = new Date().toISOString();
    await indexing.submit(ownerAccess, f.model, {
      source: eventTripDecisionObservationSource,
      stream: 'event-trip-arrival',
      offset: 1,
      mode: 'stream',
      observedAt,
      rows: [{
        id: obsId,
        decisionId: decision1.ref.id,
        observedAt,
        evidence: 'provider_webhook',
        actualLeadMinutes: 45,
        actualArrivalBufferMinutes: 3,
        arrivedOnTime: true,
      }],
    });
    assert.equal(await indexing.runOne(), true);

    await ownerClient.service('confirm_decision_outcome', {
      decision: decision1.ref,
      revision: decision1.revision,
      observation: { type: eventTripDecisionObservationType, id: obsId },
      assessment: 'refuted',
      lesson: 'Leave at least 60 minutes before Hall B events during peak hours.',
      appliesWhen: 'Weekday morning departures to Pudong Convention Center Hall B',
    });

    // Day 2: Next EventTrip review at same venue recalls the verified prior lesson automatically!
    const day2 = await proposeTripDeparture('p2-trip-day2', 1, 60);
    const review2 = await day2.revClient.inspectReview<GenericDecisionMemory>();
    assert.ok(review2.decisionMemory);
    assert.equal(review2.decisionMemory.policy, eventTripDecisionPolicyName);
    assert.equal(review2.decisionMemory.prior.length, 1);
    assert.equal(review2.decisionMemory.prior[0]!.decision.id, decision1.ref.id);
    assert.match(review2.decisionMemory.prior[0]!.lesson, /60 minutes/);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await f.close();
  }
});

test('EIGOS v56 Phase 2 (P1 + P4C + P2): Standard business Inbound Listeners (including bi-temporal HotelWebhookFeed) and Auto-Incremental SemanticIndexer on PersonalPlaceVersion', async () => {
  const embedDef = {
    apiName: 'embedPersonalPlaceP2',
    description: 'Synthetic personal place embedder for Phase 2 test',
    version: '1',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
    returns: { type: 'array', items: { type: 'number' } },
  };
  const customDoc = structuredClone((await import('../packages/ontology/definition.js')).businessDefinition);
  customDoc.functionTypes.push(embedDef);
  const f = await fixture(undefined, undefined, undefined, customDoc, undefined, {
    functions: [{
      definition: embedDef,
      implementationId: 'eigos-phase2-embed-v1',
      handler: async (input: unknown) => synthEmbed((input as { text: string }).text),
    }],
  });
  const config = readConfig({
    DATABASE_URL: process.env.EIGOS_TEST_DATABASE_URL,
    EIGOS_AUTH_MODE: 'development',
    EIGOS_DEV_TOKEN: 'eigos-phase2-p1-token-'.repeat(3),
  });
  const { app } = createApp(config, f.db, f.source, async token => {
    if (token === 'owner-tok') return principal;
    throw new Error('Unknown identity');
  });
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const ownerClient = new OntologyClient({ baseUrl, token: 'owner-tok' });

    await setGrants(f.db, principal.owner, [
      ...businessGrants(f.model, true),
      { resource: 'Eigos', permission: 'manage_definition' },
      { resource: 'Eigos/function/embedPersonalPlaceP2', permission: 'execute_function' },
      { resource: 'Eigos/datasource/' + flightWebhookSource, permission: 'ingest_source' },
      { resource: 'Eigos/listener/' + flightWebhookSource, permission: 'ingest_listener' },
      { resource: 'Eigos/datasource/' + hotelWebhookSource, permission: 'ingest_source' },
      { resource: 'Eigos/listener/' + hotelWebhookSource, permission: 'ingest_listener' },
      { resource: 'Eigos/datasource/' + merchantCallbackSource, permission: 'ingest_source' },
      { resource: 'Eigos/listener/' + merchantCallbackSource, permission: 'ingest_listener' },
    ]);

    const indexing = new Indexing(f.db, f.metadata);
    const expiresAt = new Date(Date.now() + 86_400_000).toISOString();

    const createAndDeliver = async (
      datasource: string,
      stream: string,
      normalizerFunction: string,
      deliveries: { deliveryId: string; body: Record<string, unknown> }[],
    ) => {
      const listener = await ownerClient.service<{ id: string; secret: string; endpoint: string }>('create_inbound_listener', {
        datasource,
        stream,
        authKind: 'hmac_sha256',
        normalizerFunction,
        rateLimit: { perMinute: 60, burst: 20 },
        expiresAt,
      });
      for (const item of deliveries) {
        const rawBody = JSON.stringify(item.body);
        const ts = String(Math.floor(Date.now() / 1000));
        const res = await fetch(`${baseUrl}${listener.endpoint}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-eigos-timestamp': ts,
            'x-eigos-signature': signHmac(listener.secret, ts, rawBody),
            'x-eigos-delivery-id': item.deliveryId,
          },
          body: rawBody,
        });
        assert.equal(res.status, 202, await res.text());
        assert.equal(await indexing.runOne(), true);
      }
    };

    // 1. HotelWebhookFeed (bitemporal: true): T1 confirmed -> T2 canceled -> late T1 confirmed (backfill, does NOT overwrite cancel!)
    const t1 = '2026-12-01T10:00:00.000Z';
    const t2 = '2026-12-01T11:00:00.000Z';
    await createAndDeliver(hotelWebhookSource, 'hotel-status', 'normalizeHotelWebhook', [
      { deliveryId: 'hotel-d1', body: { bookingId: 'hb-p2-1', outOrderId: 'OUT-99', status: 'confirmed', observedAt: t1 } },
      { deliveryId: 'hotel-d2', body: { bookingId: 'hb-p2-1', outOrderId: 'OUT-99', status: 'canceled', observedAt: t2 } },
      { deliveryId: 'hotel-d3-late', body: { bookingId: 'hb-p2-1', outOrderId: 'OUT-99', status: 'confirmed', observedAt: t1 } },
    ]);

    const [liveHotel] = (await ownerClient.query({
      type: hotelWebhookEventType,
      where: { id: 'hb-p2-1' },
    })).items;
    assert.ok(liveHotel);
    assert.equal(liveHotel.properties.status, 'canceled', 'late-arriving confirmation must never overwrite newer cancellation');

    const asOfT1 = await ownerClient.service<{ properties: { status: string } }>('read_as_of', {
      object: { type: hotelWebhookEventType, id: 'hb-p2-1' },
      asOf: { validAt: '2026-12-01T10:30:00.000Z' },
    });
    assert.equal(asOfT1.properties.status, 'confirmed', 'bi-temporal read_as_of(validAt=T1) reconstructs prior confirmation');

    const { rows: historyOps } = await f.db.query<{ operation: string }>(
      `SELECT operation FROM ${f.db.schema}.edit_history WHERE owner=$1 AND type=$2 AND id=$3 ORDER BY sequence`,
      [principal.owner, hotelWebhookEventType, 'hb-p2-1'],
    );
    assert(historyOps.some(r => r.operation === 'bitemporal_backfill'), 'late-arriving webhook recorded as bitemporal_backfill');

    // 2. FlightWebhookFeed & MerchantCallbackFeed normalized ingestion
    await createAndDeliver(flightWebhookSource, 'flight-status', 'normalizeFlightWebhook', [
      {
        deliveryId: 'flight-d1',
        body: {
          externalEventId: 'fw-ev-1',
          flightNumber: 'mu5102',
          departureDate: '2026-12-01',
          origin: 'pek',
          destination: 'sha',
          status: 'delayed',
          gate: 'C18',
          terminal: 'T2',
          observedAt: t1,
        },
      },
    ]);
    const flightEv = await ownerClient.evaluate<{ flightNumber: string; status: string; gate: string }>('readFlightWebhookEvent', {
      event: { type: flightWebhookEventType, id: 'fw-ev-1' },
    });
    assert.equal(flightEv.flightNumber, 'MU5102');
    assert.equal(flightEv.status, 'delayed');
    assert.equal(flightEv.gate, 'C18');

    const termsDigest = 'e'.repeat(64);
    await createAndDeliver(merchantCallbackSource, 'merchant-cb', 'normalizeMerchantCallback', [
      {
        deliveryId: 'mc-d1',
        body: {
          bookingId: 'mb-p2-1',
          merchantId: 'merchant-bund-1',
          commitmentState: 'confirmed',
          merchantRef: 'MREF-8899',
          termsDigest,
          observedAt: t2,
        },
      },
    ]);
    const merchantEv = await ownerClient.evaluate<{ commitmentState: string; merchantRef: string }>('readMerchantCallbackEvent', {
      event: { type: merchantCallbackEventType, id: 'mb-p2-1' },
    });
    assert.equal(merchantEv.commitmentState, 'confirmed');
    assert.equal(merchantEv.merchantRef, 'MREF-8899');

    // 3. Auto-incremental SemanticIndexer on FlightWebhookEvent.name (webhook-driven create + update)
    //    AND verify CONFIDENTIAL PersonalPlaceVersion.address protected-egress guard prevents non-local embedding leakage!
    const services = ontologyServices(
      f.db, f.metadata, f.capabilities, f.capabilities.functions, f.capabilities.effects, f.capabilities.actions, f.model.document.id,
    );
    await services.get('semantic_configure')!.invoke(principal, {
      name: 'PersonalPlaceAddresses',
      type: personalPlaceVersionType,
      property: 'address',
      embeddingFunction: 'embedPersonalPlaceP2',
      dimensions: 4,
    });
    await services.get('semantic_enable_auto_index')!.invoke(principal, {
      name: 'PersonalPlaceAddresses',
      backfill: true,
    });
    const access = await Access.load(f.db, principal);
    await f.capabilities.actions.apply(access, f.model, 'SavePersonalPlace', {
      role: 'home', address: 'Pudong Lujiazui Tower 1', city: 'Shanghai', confirmed: true, expectedRevision: 0,
    }, 'p2-sem-home-1');
    const indexer = new SemanticIndexer(f.db, f.metadata, f.capabilities.functions);
    await indexer.scanOne(true);
    await indexer.scanOne(true);
    const leaked = await services.get('semantic_search')!.invoke(principal, {
      name: 'PersonalPlaceAddresses', text: 'pudong', limit: 2,
    }) as { items: unknown[] };
    assert.equal(leaked.items.length, 0, 'CONFIDENTIAL PersonalPlaceVersion.address must never egress to a non-local embedder');

    // Operational non-CONFIDENTIAL type (AmapQueryPoint / Place) auto-indexes & updates incrementally on commit!
    await services.get('semantic_configure')!.invoke(principal, {
      name: 'PlaceAddressAuto',
      type: 'Place',
      property: 'address',
      embeddingFunction: 'embedPersonalPlaceP2',
      dimensions: 4,
    });
    await services.get('semantic_enable_auto_index')!.invoke(principal, {
      name: 'PlaceAddressAuto',
      backfill: true,
    });
    const graph = new Objects(f.db, f.model, access);
    const p1 = { type: 'Place', id: 'p2-sem-p1' };
    const p2 = { type: 'Place', id: 'p2-sem-p2' };
    await graph.create(p1, {
      id: p1.id, name: 'Venue 1', city: 'Shanghai', address: 'Pudong Lujiazui Tower 1',
      coordinates: { lat: 31.24, lng: 121.5 }, coordinateSystem: 'GCJ02', sourceBinding: 'synthetic', observedAt: t1,
    });
    await graph.create(p2, {
      id: p2.id, name: 'Venue 2', city: 'Shanghai', address: 'Bund Finance Center',
      coordinates: { lat: 31.23, lng: 121.49 }, coordinateSystem: 'GCJ02', sourceBinding: 'synthetic', observedAt: t1,
    });
    // Drain backfill + incremental cursors (two active cursors exist, so scan 4 ticks)
    for (let i = 0; i < 4; i++) await indexer.scanOne(true);

    const searchBund = await services.get('semantic_search')!.invoke(principal, {
      name: 'PlaceAddressAuto', text: 'bund', limit: 2,
    }) as { items: { object: { ref: { id: string }; properties: { address: string } } }[] };
    assert.equal(searchBund.items[0]?.object.ref.id, p2.id);

    // Edit Place address -> auto-incremental SemanticIndexer refreshes its vector without manual semantic_index!
    const p1Rev = (await graph.read(p1)).revision;
    await graph.edit(p1, p1Rev, { address: 'Hongqiao Hub Plaza' });
    for (let i = 0; i < 3; i++) await indexer.scanOne(true);

    const searchHq = await services.get('semantic_search')!.invoke(principal, {
      name: 'PlaceAddressAuto', text: 'hongqiao', limit: 2,
    }) as { items: { object: { ref: { id: string }; properties: { address: string } } }[] };
    assert.equal(searchHq.items[0]?.object.ref.id, p1.id);
    assert.equal(searchHq.items[0]?.object.properties.address, 'Hongqiao Hub Plaza');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await f.close();
  }
});
