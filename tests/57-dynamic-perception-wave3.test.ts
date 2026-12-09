import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Access, businessGrants, setGrants } from '../packages/runtime/access.js';
import { KernelClient, queryWithKernel } from '../packages/runtime/kernel/client.js';
import { Objects, querySchema } from '../packages/runtime/objects.js';
import { objectPolicySchema } from '../packages/runtime/security.js';
import { ontologyServices } from '../packages/runtime/services.js';
import { TimeSeriesSync } from '../packages/runtime/time-series-sync.js';
import { fixture, principal } from './fixture.js';

const binary = process.env.EIGOS_KERNEL_BIN;
const noKernel = { mode: 'off' as const, registry: { kernelFor: async () => undefined } };

async function withQueryKernels<T>(use: ReturnType<typeof Objects.kernels>, operation: () => Promise<T>) {
  const previous = Objects.kernels;
  Objects.kernels = () => use;
  try { return await operation(); } finally { Objects.kernels = previous; }
}

function makePlace(id: string, name: string, lat: number, lng: number, crs: 'WGS84' | 'GCJ-02', serviceArea?: Record<string, unknown>) {
  return {
    id,
    name,
    city: 'Shanghai',
    address: `${name} Address`,
    coordinates: { lat, lng },
    coordinateSystem: crs,
    sourceBinding: 'synthetic-binding',
    observedAt: '2026-12-01T08:00:00.000Z',
    location: { lat, lng, crs },
    ...(serviceArea ? { serviceArea } : {}),
  };
}

function makeFlightWatch(id: string) {
  return {
    id,
    name: 'MU5101 SHA-PEK Watch',
    settings: {
      flightNumber: 'MU5101',
      departureDate: '2026-12-01',
      origin: 'SHA',
      destination: 'PEK',
      monitorUntil: '2026-12-01T14:00:00.000Z',
      maxChecks: 8,
      sources: ['VariFlight', 'Flightradar24'],
    },
    scheduleId: 'sched-wave3-1',
    sourceAuthority: 'a'.repeat(64),
    checks: 1,
    state: 'monitoring',
    reason: 'checked',
    checkedAt: '2026-12-01T08:00:00.000Z',
    nextCheckAt: '2026-12-01T08:15:00.000Z',
    status: null,
    observedAt: '2026-12-01T08:00:00.000Z',
    knownGate: null,
    knownTerminal: null,
    alert: null,
    alertVersion: 0,
    trackSeries: { sync: 'fr24-live-track', seriesId: 'MU5101-20261201', crs: 'WGS84' as const },
    altitudeSeries: { sync: 'fr24-live-altitude', seriesId: 'MU5101-20261201', unit: 'feet' },
  };
}

function makeFliggyHotelBooking(
  id: string,
  state: 'pending_confirmation' | 'confirmed' | 'canceled',
  observedAt: string,
  merchantOrderId: string | null,
) {
  return {
    id,
    name: 'Shanghai Bund Synthetic Hotel',
    selection: {
      standardHotelId: '100001',
      checkIn: '2026-12-10',
      checkOut: '2026-12-12',
      itemId: '200001',
      ratePlanId: '300001',
      arrivalTime: '15:00',
      checkOutTime: '12:00',
      rooms: 1,
      adultsPerRoom: 2,
      profileId: 'guest-profile-1',
    },
    outOrderId: 'OUT-WAVE3-001',
    merchantOrderId,
    merchantHotelId: '400001',
    totalRoomPrice: 128000,
    amountMinor: 128000,
    currency: 'CNY' as const,
    cancellation: { cancel_policy_type: 1 },
    approvalDigest: 'b'.repeat(64),
    expiresAt: '2026-12-09T12:00:00.000Z',
    observedAt,
    state,
    evidence: 'synthetic' as const,
    independentRead: true,
    authority: 'c'.repeat(64),
    profileDigest: 'd'.repeat(64),
    commitmentState: state === 'canceled' ? 'canceled' as const : state === 'confirmed' ? 'confirmed' as const : 'held' as const,
    termsDigest: 'b'.repeat(64),
    receipts: [],
    hotelName: 'Shanghai Bund Synthetic Hotel',
    city: 'Shanghai',
    checkIn: '2026-12-10',
    checkOut: '2026-12-12',
    rooms: 1,
    guests: 2,
  };
}

test('EIGOS v53 Wave 3 P4A: FlightWatch TimeSeriesRef & GTSR parity across Rust DataFusion Kernel v4 and PostgreSQL', async () => {
  const f = await fixture();
  let kernel: KernelClient | undefined;
  try {
    assert(Number(f.model.document.version) >= 53);
    const graph = new Objects(f.db, f.model, f.access);
    const services = ontologyServices(
      f.db, f.metadata, f.capabilities, f.capabilities.functions, f.capabilities.effects, f.capabilities.actions, f.model.document.id,
    );

    const watchRef = { type: 'FlightWatch', id: 'fw-mu5101' };
    await graph.create(watchRef, makeFlightWatch(watchRef.id));

    await assert.rejects(
      services.get('ingest_time_series')!.invoke(principal, {
        sync: 'fr24-live-altitude',
        seriesId: 'MU5101-20261201',
        points: [{ ts: '2026-12-01T08:00:00.000Z', value: 10000 }],
      }),
      /Permission required: ingest_source/i,
    );
    await setGrants(f.db, principal.owner, [
      ...businessGrants(f.model, true),
      { resource: 'Eigos/timeseries/fr24-live-altitude', permission: 'ingest_source' },
      { resource: 'Eigos/timeseries/fr24-live-track', permission: 'ingest_source' },
    ]);

    await services.get('ingest_time_series')!.invoke(principal, {
      sync: 'fr24-live-altitude',
      seriesId: 'MU5101-20261201',
      points: [
        { ts: '2026-12-01T08:00:00.000Z', value: 10000 },
        { ts: '2026-12-01T08:01:00.000Z', value: 14000 },
        { ts: '2026-12-01T08:04:00.000Z', value: 26000 },
        { ts: '2026-12-01T08:06:00.000Z', value: 30000 },
      ],
    });
    await services.get('ingest_time_series')!.invoke(principal, {
      sync: 'fr24-live-track',
      seriesId: 'MU5101-20261201',
      points: [
        { ts: '2026-12-01T08:00:00.000Z', value: 420, lat: 31.1979, lng: 121.3363, altitude: 10000, speed: 420, crs: 'WGS84' },
        { ts: '2026-12-01T08:02:00.000Z', value: 460, lat: 31.2304, lng: 121.4737, altitude: 18000, speed: 460, crs: 'WGS84' },
        { ts: '2026-12-01T08:04:00.000Z', value: 480, lat: 31.4000, lng: 121.8000, altitude: 26000, speed: 480, crs: 'WGS84' },
      ],
    });

    const tsSync = new TimeSeriesSync(f.db);
    const windowQuery = {
      object: watchRef,
      property: 'altitudeSeries',
      from: '2026-12-01T08:00:00.000Z',
      to: '2026-12-01T08:08:00.000Z',
      window: { kind: 'tumbling' as const, sizeMs: 120_000, aggregate: 'avg' as const },
      interpolation: 'linear' as const,
    };
    const pgBuckets = await tsSync.read(f.access, f.model, windowQuery);
    assert.equal(pgBuckets.buckets?.length, 4);
    assert.equal(pgBuckets.buckets?.[0]?.value, 12000);
    assert.equal(pgBuckets.buckets?.[1]?.interpolated, true);
    assert.equal(pgBuckets.buckets?.[1]?.value, 19000);

    const gtsrQuery = {
      object: watchRef,
      property: 'trackSeries',
      spatialFilter: {
        op: 'withinDistanceMeters' as const,
        crs: 'WGS84' as const,
        lat: 31.2304,
        lng: 121.4737,
        meters: 2_000,
      },
    };
    const pgTrack = await tsSync.read(f.access, f.model, gtsrQuery);
    assert.equal(pgTrack.points?.length, 1);
    assert.equal(pgTrack.points?.[0]?.ts, '2026-12-01T08:02:00.000Z');

    // Cross-CRS query against WGS84 trackSeries MUST be rejected.
    await assert.rejects(
      tsSync.read(f.access, f.model, {
        object: watchRef,
        property: 'trackSeries',
        spatialFilter: { op: 'withinDistanceMeters', crs: 'GCJ-02', lat: 31.2304, lng: 121.4737, meters: 2_000 },
      }),
      /Cross-CRS|CROSS_CRS/i,
    );

    if (binary) {
      kernel = await KernelClient.start(binary);
      assert.equal((await kernel.health()).protocol, 4);
      await kernel.load(f.db, f.model, process.env.EIGOS_TEST_DATABASE_URL!);

      const dfBuckets = await tsSync.read(f.access, f.model, windowQuery, kernel);
      assert.equal(pgBuckets.engine, 'postgres');
      assert.equal(dfBuckets.engine, 'datafusion');
      assert.deepEqual(dfBuckets.buckets, pgBuckets.buckets, 'DataFusion Kernel v4 tumbling+linear matches PostgreSQL fallback');

      const dfTrack = await tsSync.read(f.access, f.model, gtsrQuery, kernel);
      assert.equal(pgTrack.engine, 'postgres');
      assert.equal(dfTrack.engine, 'datafusion');
      assert.deepEqual(dfTrack.points, pgTrack.points, 'DataFusion Kernel v4 GTSR spatial filter matches PostgreSQL fallback');

      await assert.rejects(
        tsSync.read(f.access, f.model, {
          object: watchRef,
          property: 'trackSeries',
          spatialFilter: { op: 'withinDistanceMeters', crs: 'GCJ-02', lat: 31.2304, lng: 121.4737, meters: 2_000 },
        }, kernel),
        /Cross-CRS|CROSS_CRS/i,
      );
    }
  } finally {
    await kernel?.stop();
    await f.close();
  }
});

test('EIGOS v53 Wave 3 P4B: Place native geopoint/geoshape queries match Rust DataFusion STR R-tree with zero shadow mismatches', { skip: !binary }, async () => {
  const f = await fixture();
  let kernel: KernelClient | undefined;
  try {
    const graph = new Objects(f.db, f.model, f.access);
    const outerWithHole = {
      type: 'Polygon' as const,
      crs: 'WGS84' as const,
      coordinates: [
        [
          [121.4600, 31.2200],
          [121.4900, 31.2200],
          [121.4900, 31.2450],
          [121.4600, 31.2450],
          [121.4600, 31.2200],
        ],
        [
          [121.4710, 31.2290],
          [121.4760, 31.2290],
          [121.4760, 31.2320],
          [121.4710, 31.2320],
          [121.4710, 31.2290],
        ],
      ],
    };

    // p1: People's Square (inside hole & inside 800m); p2: 450m east (outside hole, inside polygon & 800m);
    // p3: 4km away (outside both); p4: GCJ-02 place (must reject WGS84 spatial filter).
    await graph.create({ type: 'Place', id: 'geo-p1' }, makePlace('geo-p1', 'Peoples Square', 31.2304, 121.4737, 'WGS84', outerWithHole));
    await graph.create({ type: 'Place', id: 'geo-p2' }, makePlace('geo-p2', 'Nanjing Rd East', 31.2312, 121.4784, 'WGS84'));
    await graph.create({ type: 'Place', id: 'geo-p3' }, makePlace('geo-p3', 'Lujiazui Tower', 31.2397, 121.4998, 'WGS84'));

    kernel = await KernelClient.start(binary!);
    assert.equal((await kernel.health()).protocol, 4);
    await kernel.load(f.db, f.model, process.env.EIGOS_TEST_DATABASE_URL!);

    const queries = [
      querySchema.parse({
        type: 'Place',
        filter: { op: 'withinDistanceMeters', property: 'location', crs: 'WGS84', lat: 31.2304, lng: 121.4737, meters: 800 },
        orderBy: [{ property: 'id' }],
        limit: 20,
      }),
      querySchema.parse({
        type: 'Place',
        filter: { op: 'withinBBox', property: 'location', crs: 'WGS84', minLat: 31.2290, minLng: 121.4700, maxLat: 31.2350, maxLng: 121.4820 },
        orderBy: [{ property: 'id' }],
        limit: 20,
      }),
      querySchema.parse({
        type: 'Place',
        filter: {
          op: 'withinPolygon',
          property: 'location',
          crs: 'WGS84',
          polygon: { type: outerWithHole.type, coordinates: outerWithHole.coordinates },
        },
        orderBy: [{ property: 'id' }],
        limit: 20,
      }),
    ];

    const expectedIds = [
      ['geo-p1', 'geo-p2'],
      ['geo-p1', 'geo-p2'],
      ['geo-p2'], // geo-p1 sits inside the polygon hole!
    ];

    const strict = process.env.EIGOS_KERNEL_SHADOW_STRICT;
    process.env.EIGOS_KERNEL_SHADOW_STRICT = 'true';
    try {
      for (let i = 0; i < queries.length; i++) {
        const query = queries[i]!;
        const kAccess = await Access.load(f.db, principal);
        const kResult = await queryWithKernel(kernel, f.model, kAccess, new Objects(f.db, f.model, kAccess), { query, offset: 0 });
        assert.ok(kResult, `Spatial query #${i} runs on Rust DataFusion Kernel v4`);
        const refResult = await withQueryKernels(noKernel, async () => {
          const rAccess = await Access.load(f.db, principal);
          return new Objects(f.db, f.model, rAccess).query(query);
        });
        assert.deepEqual(kResult.items.map(item => item.ref.id), expectedIds[i]);
        assert.deepEqual(kResult.items.map(item => item.ref.id), refResult.items.map(item => item.ref.id));

        // Verify strict shadow mode produces 0 mismatches.
        const shadowResult = await withQueryKernels({ mode: 'shadow', registry: { kernelFor: async () => kernel } }, async () => {
          const sAccess = await Access.load(f.db, principal);
          return new Objects(f.db, f.model, sAccess).query(query);
        });
        assert.deepEqual(shadowResult.items.map(item => item.ref.id), expectedIds[i]);
      }
    } finally {
      if (strict === undefined) delete process.env.EIGOS_KERNEL_SHADOW_STRICT;
      else process.env.EIGOS_KERNEL_SHADOW_STRICT = strict;
    }

    // Adding a GCJ-02 Place causes a cross-CRS WGS84 query to fail explicitly on both reference and Kernel-routed execution!
    await graph.create({ type: 'Place', id: 'geo-p4-gcj' }, makePlace('geo-p4-gcj', 'GCJ Place', 31.2304, 121.4737, 'GCJ-02'));
    await assert.rejects(
      withQueryKernels(noKernel, () => new Objects(f.db, f.model, f.access).query(queries[0]!)),
      /Cross-CRS|CROSS_CRS/i,
    );
    // Kernel rejects cross-CRS with HTTP 409 so queryWithKernel declines and routed execution surfaces the explicit Cross-CRS error.
    assert.equal(
      await queryWithKernel(kernel, f.model, f.access, new Objects(f.db, f.model, f.access), { query: queries[0]!, offset: 0 }),
      undefined,
    );
    await assert.rejects(
      withQueryKernels({ mode: 'route', registry: { kernelFor: async () => kernel } }, () =>
        new Objects(f.db, f.model, f.access).query(queries[0]!)),
      /Cross-CRS|CROSS_CRS/i,
    );
  } finally {
    await kernel?.stop();
    await f.close();
  }
});

test('EIGOS v53 Wave 3 P4C: FliggyHotelBooking bitemporal: true isolates delayed old confirmation from live cancellation under current ACL', async () => {
  const f = await fixture();
  let kernel: KernelClient | undefined;
  try {
    const hotelType = f.model.document.objectTypes.find(t => t.apiName === 'FliggyHotelBooking');
    assert.equal(hotelType?.bitemporal, true, 'FliggyHotelBooking opts into bitemporal: true in Eigos v53');

    if (binary) {
      kernel = await KernelClient.start(binary);
      await kernel.load(f.db, f.model, process.env.EIGOS_TEST_DATABASE_URL!);
    }

    const graph = new Objects(f.db, f.model, f.access);
    const services = ontologyServices(
      f.db, f.metadata, f.capabilities, f.capabilities.functions, f.capabilities.effects, f.capabilities.actions, f.model.document.id,
    );

    const bookingRef = { type: 'FliggyHotelBooking', id: 'fliggy-bt-1' };
    const t1 = '2026-12-01T08:00:00.000Z';
    const t1Delayed = '2026-12-01T08:05:00.000Z';
    const t2Cancel = '2026-12-01T09:00:00.000Z';

    await graph.ingestBatch(
      [{ ref: bookingRef, properties: makeFliggyHotelBooking(bookingRef.id, 'pending_confirmation', t1, null) }],
      'FliggyHotelDistribution',
      t1,
    );
    await graph.ingestBatch(
      [{ ref: bookingRef, properties: makeFliggyHotelBooking(bookingRef.id, 'canceled', t2Cancel, null) }],
      'FliggyHotelDistribution',
      t2Cancel,
    );
    const k2 = (await f.db.query<{ at: Date }>('SELECT clock_timestamp() AS at')).rows[0]!.at.toISOString();

    // Delayed old confirmation receipt from T1+5m arrives AFTER cancellation!
    await graph.ingestBatch(
      [{ ref: bookingRef, properties: makeFliggyHotelBooking(bookingRef.id, 'confirmed', t1Delayed, '99887766') }],
      'FliggyHotelDistribution',
      t1Delayed,
    );

    // Live state remains canceled on both PostgreSQL and Rust DataFusion Kernel v4.
    const live = await graph.read(bookingRef);
    assert.equal(live.properties.state, 'canceled');
    assert.equal(live.properties.merchantOrderId, null);

    if (kernel) {
      const kAccess = await Access.load(f.db, principal);
      const kRes = await queryWithKernel(kernel, f.model, kAccess, new Objects(f.db, f.model, kAccess), {
        query: querySchema.parse({ type: 'FliggyHotelBooking', where: { id: bookingRef.id }, limit: 10 }),
        offset: 0,
      });
      assert.ok(kRes);
      assert.equal(kRes.items.length, 1);
      assert.equal(kRes.items[0]!.properties.state, 'canceled');
    }

    // What EIGOS knew at K2 about T1+5m (before delayed receipt arrived): pending_confirmation.
    const knownAtK2 = (await services.get('read_as_of')!.invoke(principal, {
      object: bookingRef,
      asOf: { knowledgeAt: k2, validAt: t1Delayed },
    })) as { properties: { state: string; merchantOrderId: string | null } };
    assert.equal(knownAtK2.properties.state, 'pending_confirmation');
    assert.equal(knownAtK2.properties.merchantOrderId, null);

    // Given all current evidence (K3), what was actually valid at T1+5m: confirmed with merchantOrderId 99887766!
    const validAtT1Delayed = (await services.get('read_as_of')!.invoke(principal, {
      object: bookingRef,
      asOf: { validAt: t1Delayed },
    })) as { properties: { state: string; merchantOrderId: string | null } };
    assert.equal(validAtT1Delayed.properties.state, 'confirmed');
    assert.equal(validAtT1Delayed.properties.merchantOrderId, '99887766');

    // Current ACL always governs historical asOf queries.
    await f.db.query(`INSERT INTO ${f.db.schema}.object_policies VALUES($1,'FliggyHotelBooking',$2)`, [
      f.model.document.id,
      objectPolicySchema.parse({ read: { all: [{ op: 'equals', property: 'outOrderId', value: 'NON-MATCHING' }] } }),
    ]);
    const deniedAccess = await Access.load(f.db, principal);
    await assert.rejects(
      new Objects(f.db, f.model, deniedAccess).read(bookingRef, { validAt: t1Delayed }),
      /denied|unavailable/i,
    );
  } finally {
    await kernel?.stop();
    await f.close();
  }
});
