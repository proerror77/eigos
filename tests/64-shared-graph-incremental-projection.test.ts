import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { Conflict, NotFound, digest } from '../packages/core/identity.js';
import { Access, businessGrants, setGrants } from '../packages/runtime/access.js';
import { readObjectAsOf } from '../packages/runtime/bitemporal.js';
import { Database } from '../packages/runtime/database.js';
import { Metadata } from '../packages/runtime/metadata.js';
import { ObjectSets } from '../packages/runtime/object-sets.js';
import { Objects } from '../packages/runtime/objects.js';
import { Organizations, orgScopeOwner } from '../packages/runtime/organizations.js';
import { assertOwnerIsolation, installOwnerIsolation } from '../packages/runtime/owner-isolation.js';
import { Scenarios } from '../packages/runtime/scenarios.js';
import { objectPolicySchema } from '../packages/runtime/security.js';
import { Tasks } from '../packages/runtime/tasks.js';
import { TimeSeriesSync } from '../packages/runtime/time-series-sync.js';
import { businessDefinition } from '../packages/solutions/eigos/definition.js';
import { grantVmRuntime } from '../packages/solutions/eigos/vm-role.js';
import { fixture, principal } from './fixture.js';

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
    scheduleId: 'sched-phase2-1',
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
    outOrderId: 'OUT-PHASE2-001',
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

test('Shared Organization Graph + Private PA Isolation + Cross-Scope Links + Collaborative Scenarios under VM Runtime RLS', async () => {
  const f = await fixture();
  const role = 'vm_shared_' + randomUUID().replaceAll('-', '').slice(0, 20);
  let rlsDb: Database | undefined;
  try {
    // Publish EIGOS with Place configured as organization-scoped ('organization') while Route/RideRequest remain private ('owner').
    const scopedDoc = structuredClone(businessDefinition);
    scopedDoc.version = '63';
    const placeDef = scopedDoc.objectTypes.find(t => t.apiName === 'Place')!;
    placeDef.scope = 'organization';
    placeDef.properties.address!.classification = { sensitivity: 'CONFIDENTIAL', compartments: ['corp-travel'] };

    const model = await f.metadata.publish(scopedDoc, f.capabilities, f.publisher);

    const alice = { ...principal, owner: digest('alice-pa-owner') };
    const bob = { ...principal, owner: digest('bob-pa-owner') };
    const dave = { ...principal, owner: digest('dave-pa-viewer') };
    const charlie = { ...principal, owner: digest('charlie-outsider') };

    for (const actor of [alice, bob, dave, charlie]) {
      await setGrants(f.db, actor.owner, businessGrants(model, true));
    }
    // Configure OSP/PSP cell security policy on Place.address: only members of group '上海' (alice) see Place.address; bob & dave see null!
    const cellPolicy = objectPolicySchema.parse({
      properties: { address: { all: [{ op: 'member', property: 'city' }] } },
    });
    await f.db.query(`INSERT INTO ${f.db.schema}.object_policies VALUES ('Eigos', 'Place', $1)`, [cellPolicy]);
    await f.db.query(`INSERT INTO ${f.db.schema}.security_memberships VALUES ($1, 'group', '上海')`, [alice.owner]);

    // Provision unprivileged VM runtime role via grantVmRuntime + enable PostgreSQL RESTRICTIVE Owner RLS.
    await f.db.query(`CREATE ROLE "${role}" LOGIN PASSWORD 'synthetic-vm-pw'`);
    await f.db.transaction(client => grantVmRuntime(f.db, role, client));
    await installOwnerIsolation(f.db);

    const url = new URL(process.env.EIGOS_TEST_DATABASE_URL!);
    url.username = role;
    url.password = 'synthetic-vm-pw';
    const db = (rlsDb = new Database(url.href, f.schema, f.db.runtimeId, url.href, true));
    await assertOwnerIsolation(db);

    const orgs = new Organizations(db);
    const orgId = 'travel-ops';
    const orgScope = orgScopeOwner(orgId);

    // 1. Create Organization via unprivileged VM runtime role under active RLS!
    await db.withOwner(alice.owner, async () => {
      const access = await Access.load(db, alice);
      const created = await orgs.create(access, {
        id: orgId,
        displayName: 'Corporate Travel Operations',
        members: [
          { memberOwner: bob.owner, role: 'editor' },
          { memberOwner: dave.owner, role: 'viewer' },
        ],
      });
      assert.equal(created.id, orgId);
    });

    // 2. Shared Organization Graph: alice creates an org-scoped Place ('org:travel-ops').
    const sharedHub = { type: 'Place', id: 'shanghai-hongqiao-hub' };
    await db.withOwner(alice.owner, async () => {
      const access = await Access.load(db, alice);
      const graph = new Objects(db, model, access);
      await graph.create(
        sharedHub,
        {
          id: sharedHub.id,
          name: '虹桥综合交通枢纽',
          city: '上海',
          address: '申虹路 1500 号 VIP 通道',
          coordinates: { lat: 31.194, lng: 121.321 },
          coordinateSystem: 'GCJ-02',
          sourceBinding: 'synthetic',
          observedAt: '2026-12-01T08:00:00.000Z',
        },
        { scope: orgScope },
      );
      const fullRead = await graph.read(sharedHub);
      assert.equal(fullRead.properties.address, '申虹路 1500 号 VIP 通道');
    });

    // Bob (editor in travel-ops, INTERNAL clearance) reads the shared Place with confidential address masked to null!
    await db.withOwner(bob.owner, async () => {
      const access = await Access.load(db, bob);
      const graph = new Objects(db, model, access);
      const maskedRead = await graph.read(sharedHub);
      assert.equal(maskedRead.properties.name, '虹桥综合交通枢纽');
      assert.equal(maskedRead.properties.address, null);
    });

    // Dave (viewer in travel-ops) can read shared Place, but cannot mutate it!
    await db.withOwner(dave.owner, async () => {
      const access = await Access.load(db, dave);
      const graph = new Objects(db, model, access);
      assert.equal((await graph.read(sharedHub)).properties.name, '虹桥综合交通枢纽');
      await assert.rejects(
        graph.edit(sharedHub, 1, { name: 'Unauthorized Viewer Edit' }),
        /Permission|editor|admin|write/i,
      );
    });

    // Charlie (non-member outsider) cannot see sharedHub via Objects or raw PostgreSQL RLS!
    await db.withOwner(charlie.owner, async () => {
      const access = await Access.load(db, charlie);
      const graph = new Objects(db, model, access);
      await assert.rejects(graph.read(sharedHub), NotFound);
      const rawRows = await db.readQuery(`SELECT id FROM ${db.schema}.objects WHERE id = $1`, [sharedHub.id]);
      assert.equal(rawRows.rowCount, 0);
    });

    // 3. Strict Private PA Isolation + Cross-Scope Links (Zero Reverse Leakage!):
    const aliceRoute = { type: 'Route', id: 'alice-private-route' };
    const bobRoute = { type: 'Route', id: 'bob-private-route' };
    const hubDest = { type: 'Place', id: 'shanghai-bund-office' };

    await db.withOwner(alice.owner, async () => {
      const access = await Access.load(db, alice);
      const graph = new Objects(db, model, access);
      await graph.create(
        hubDest,
        {
          id: hubDest.id,
          name: '外滩办公室',
          city: '上海',
          address: '中山东一路 18 号',
          coordinates: { lat: 31.239, lng: 121.49 },
          coordinateSystem: 'GCJ-02',
          sourceBinding: 'synthetic',
          observedAt: '2026-12-01T08:00:00.000Z',
        },
        { scope: orgScope },
      );
      await graph.create(aliceRoute, { id: aliceRoute.id, name: 'Alice Private Morning Transfer' });
      // Cross-scope link: private Route (owner = alice) -> shared Place (owner = org:travel-ops)!
      await graph.link({ type: 'RouteOrigin', from: aliceRoute, to: sharedHub });
      await graph.link({ type: 'RouteDestination', from: aliceRoute, to: hubDest });
    });

    await db.withOwner(bob.owner, async () => {
      const access = await Access.load(db, bob);
      const graph = new Objects(db, model, access);
      // Even though Bob is in the SAME Organization as Alice, Alice's private Route is 100% invisible to Bob!
      await assert.rejects(graph.read(aliceRoute), NotFound);
      assert.deepEqual((await graph.query({ type: 'Route' })).items, []);
      assert.equal(
        (await db.readQuery(`SELECT id FROM ${db.schema}.objects WHERE id = $1`, [aliceRoute.id])).rowCount,
        0,
      );

      // Bob links his own private Route to the SAME shared Place.
      await graph.create(bobRoute, { id: bobRoute.id, name: 'Bob Private Evening Transfer' });
      await graph.link({ type: 'RouteOrigin', from: bobRoute, to: sharedHub });

      // Forward traversal from Bob's private Route reaches the shared Place:
      const forward = await graph.follow(bobRoute, 'origin');
      assert.deepEqual(forward.map(item => item.ref), [sharedHub]);

      // Reverse traversal from the shared Place ONLY returns Bob's private Route (NEVER Alice's private Route!):
      const reverseForBob = await graph.follow(sharedHub, 'departingRoutes');
      assert.deepEqual(reverseForBob.map(item => item.ref), [bobRoute]);
    });

    // Reverse traversal for Alice returns ONLY Alice's private Route; for Dave (viewer with no private Routes), empty!
    await db.withOwner(alice.owner, async () => {
      const graph = new Objects(db, model, await Access.load(db, alice));
      const reverseForAlice = await graph.follow(sharedHub, 'departingRoutes');
      assert.deepEqual(reverseForAlice.map(item => item.ref), [aliceRoute]);
    });
    await db.withOwner(dave.owner, async () => {
      const graph = new Objects(db, model, await Access.load(db, dave));
      assert.deepEqual(await graph.follow(sharedHub, 'departingRoutes'), []);
    });

    // 4. Collaborative Organization Scenarios & Shared ObjectSets (Zero Cross-Owner `objects` Row Injection!):
    const scenarios = new Scenarios(db);
    const sets = new ObjectSets(db);
    let orgScenarioId = '';
    let sharedSetId = '';

    await db.withOwner(alice.owner, async () => {
      const access = await Access.load(db, alice);
      const createdScenario = await scenarios.create(access, model, {
        requestId: 'create-org-scenario-1',
        name: 'Q4 Hub Relocation What-If',
        kind: 'persisted',
        organizationId: orgId,
      });
      orgScenarioId = createdScenario.id;

      const savedSet = await sets.save(access, model, {
        requestId: 'save-org-set-1',
        name: 'Shanghai Shared Hubs',
        mode: 'dynamic',
        organizationId: orgId,
        set: { op: 'query', query: { type: 'Place', where: { city: '上海' } } },
      });
      sharedSetId = savedSet.id;
    });

    // Verify OntologyScenario is projected VIRTUALLY with zero rows injected into `objects`!
    const injectedScenarioRows = await f.db.query(
      `SELECT count(*)::int AS c FROM ${f.db.schema}.objects WHERE type = 'OntologyScenario'`,
    );
    assert.equal(injectedScenarioRows.rows[0]!.c, 0);

    // Bob (collaborating editor in travel-ops) stages an edit in the Organization Scenario, reads OntologyScenario virtually,
    // and evaluates the shared ObjectSet!
    await db.withOwner(bob.owner, async () => {
      const access = await Access.load(db, bob);
      const virtualScenario = await new Objects(db, model, access).read({ type: 'OntologyScenario', id: orgScenarioId });
      assert.equal(virtualScenario.properties.name, 'Q4 Hub Relocation What-If');

      const scenarioView = await scenarios.view(access, model, orgScenarioId);
      const scenarioGraph = new Objects(db, scenarioView, access);
      await scenarioGraph.edit(sharedHub, 1, { name: '虹桥综合交通枢纽（二号航站楼拟议）' });
      assert.equal((await scenarioGraph.read(sharedHub)).properties.name, '虹桥综合交通枢纽（二号航站楼拟议）');
      // Base graph remains untouched!
      assert.equal((await new Objects(db, model, access).read(sharedHub)).properties.name, '虹桥综合交通枢纽');

      const evaluatedSet = await sets.evaluate(access, model, { set: { op: 'saved', id: sharedSetId } });
      assert.deepEqual(
        evaluatedSet.items.map(i => i.ref.id).sort(),
        [hubDest.id, sharedHub.id].sort(),
      );
    });

    // Charlie (outsider) cannot read or inspect the Organization Scenario or shared ObjectSet!
    await db.withOwner(charlie.owner, async () => {
      const access = await Access.load(db, charlie);
      await assert.rejects(new Objects(db, model, access).read({ type: 'OntologyScenario', id: orgScenarioId }), NotFound);
      await assert.rejects(scenarios.view(access, model, orgScenarioId), NotFound);
      await assert.rejects(sets.evaluate(access, model, { set: { op: 'saved', id: sharedSetId } }), NotFound);
    });

    // 5. Security Regression F1 & F2:
    // F1: Sharing metadata of a private Scenario (`scenarios.share`) NEVER leaks Alice's private staged Route to Bob!
    let alicePrivateScenarioId = '';
    await db.withOwner(alice.owner, async () => {
      const access = await Access.load(db, alice);
      const privScn = await scenarios.create(access, model, {
        requestId: 'create-private-scn-f1',
        name: 'Alice Private Plan',
        kind: 'persisted',
      });
      alicePrivateScenarioId = privScn.id;
      const view = await scenarios.view(access, model, privScn.id);
      await new Objects(db, view, access).edit(aliceRoute, 1, { name: 'Alice Secret VIP Route' });
      const current = await scenarios.inspect(access, model, privScn.id);
      await scenarios.share(access, model, privScn.id, current.revision, [bob.owner]);
    });
    await db.withOwner(bob.owner, async () => {
      const access = await Access.load(db, bob);
      // Metadata read (`OntologyScenario`) is shared, while both `inspect` and `view` on Alice's private Scenario reject with NotFound!
      const sharedMeta = await new Objects(db, model, access).read({
        type: 'OntologyScenario',
        id: alicePrivateScenarioId,
      });
      assert.equal(sharedMeta.properties.name, 'Alice Private Plan');
      await assert.rejects(scenarios.inspect(access, model, alicePrivateScenarioId), NotFound);
      await assert.rejects(scenarios.view(access, model, alicePrivateScenarioId), NotFound);
    });

    // F2: Adding Dave to `readers` on an `org:<orgId>` Scenario and then removing Dave from `<orgId>` immediately revokes access!
    await db.withOwner(alice.owner, async () => {
      const access = await Access.load(db, alice);
      const current = await scenarios.inspect(access, model, orgScenarioId);
      await scenarios.share(access, model, orgScenarioId, current.revision, [dave.owner]);
      await orgs.removeMember(access, { organizationId: orgId, memberOwner: dave.owner });
    });
    await db.withOwner(dave.owner, async () => {
      const access = await Access.load(db, dave);
      await assert.rejects(scenarios.inspect(access, model, orgScenarioId), NotFound);
      await assert.rejects(scenarios.view(access, model, orgScenarioId), NotFound);
      await assert.rejects(sets.evaluate(access, model, { set: { op: 'saved', id: sharedSetId } }), NotFound);
    });
  } finally {
    await rlsDb?.close();
    await f.db.query(`REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA ${f.db.schema} FROM "${role}"`).catch(() => {});
    await f.db.query(`REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA ${f.db.schema} FROM "${role}"`).catch(() => {});
    await f.db.query(`REVOKE USAGE ON SCHEMA ${f.db.schema} FROM "${role}"`).catch(() => {});
    await f.db.query(`DROP ROLE IF EXISTS "${role}"`).catch(() => {});
    await f.close();
  }
});

test('Incremental & In-Place ontology:publish under Owner RLS preserves live writes, input-required tasks, bi-temporal asOf, time-series lineage, and multi-action Machinery', async () => {
  const f = await fixture();
  const role = 'vm_inc_' + randomUUID().replaceAll('-', '').slice(0, 20);
  let rlsDb: Database | undefined;
  try {
    // 0. Verify Multi-Action Machinery bindings restored in EIGOS v58!
    const eventTripEdges = f.model.object('EventTripStateLog').machinery!.transitions;
    assert.deepEqual(
      eventTripEdges.filter(e => e.from === 'authorized' && e.to === 'dispatched').map(e => e.action).sort(),
      ['ExecuteEventTrip', 'ExecuteHotelDependentTrip'],
    );
    const diningOfferEdges = f.model.object('DiningReservationStateLog').machinery!.transitions;
    assert.deepEqual(
      diningOfferEdges.filter(e => e.from === null && e.to === 'offered').map(e => e.action).sort(),
      ['PrepareDiningMiniProgramTestReservation', 'PrepareDiningTestReservation'],
    );
    const flightStartEdges = f.model.object('FlightWatchStateLog').machinery!.transitions;
    assert.deepEqual(
      flightStartEdges.filter(e => e.from === null && e.to === 'pending').map(e => e.action).sort(),
      ['StartBookedFlightWatch', 'StartFlightWatch'],
    );

    const alice = { ...principal, owner: digest('alice-inc-owner') };
    const bob = { ...principal, owner: digest('bob-inc-owner') };
    for (const actor of [alice, bob]) {
      await setGrants(f.db, actor.owner, [
        ...businessGrants(f.model, true),
        { resource: 'Eigos/timeseries/fr24-live-altitude', permission: 'ingest_source' },
      ]);
    }
    // Grant alice publish permissions so additive in-place publish can also be tested directly under RLS!
    await setGrants(f.db, alice.owner, [
      ...businessGrants(f.model, true),
      { resource: 'Eigos', permission: 'view_definition' },
      { resource: 'Eigos', permission: 'edit_definition' },
      { resource: 'Eigos', permission: 'manage_definition' },
      { resource: 'Eigos/timeseries/fr24-live-altitude', permission: 'ingest_source' },
    ]);

    // 1. Seed multi-tenant objects: bi-temporal FliggyHotelBooking (alice), FlightWatch + time_series_points (alice), and Route (bob).
    const bookingRef = { type: 'FliggyHotelBooking', id: 'htl-inc-1' };
    const watchRef = { type: 'FlightWatch', id: 'fw-inc-1' };
    const bobRoute = { type: 'Route', id: 'bob-inc-route-1' };

    const aliceGraphV58 = new Objects(f.db, f.model, await Access.load(f.db, alice));
    await aliceGraphV58.create(
      bookingRef,
      makeFliggyHotelBooking(bookingRef.id, 'pending_confirmation', '2026-12-01T09:00:00.000Z', null),
    );
    await delay(25);
    const tAfterCreate = new Date().toISOString();
    await delay(25);
    await aliceGraphV58.edit(bookingRef, 1, {
      state: 'confirmed',
      merchantOrderId: '99001122',
      observedAt: '2026-12-01T09:05:00.000Z',
    });

    await aliceGraphV58.create(watchRef, makeFlightWatch(watchRef.id));
    const tsSync = new TimeSeriesSync(f.db);
    await tsSync.ingest(await Access.load(f.db, alice), f.model, {
      sync: 'fr24-live-altitude',
      seriesId: 'MU5101-20261201',
      points: [
        { ts: '2026-12-01T08:00:00.000Z', value: 10000 },
        { ts: '2026-12-01T08:02:00.000Z', value: 20000 },
      ],
    });

    const bobGraphV58 = new Objects(f.db, f.model, await Access.load(f.db, bob));
    await bobGraphV58.create(bobRoute, { id: bobRoute.id, name: 'Bob Initial Route' });

    // Seed an input-required task on v58 for alice to verify seamless release continuation across prepare -> activate!
    const submittedTask = await new Tasks(f.db, f.metadata).submit(alice, {
      requestId: 'req-waiting-inc-1',
      message: '帮我估算虹桥到外滩打车费用',
    });
    const waitingTaskId = submittedTask.id;
    await f.db.query(`UPDATE ${f.db.schema}.tasks SET state = 'input-required' WHERE id = $1`, [waitingTaskId]);

    // Enable Owner RLS + unprivileged VM runtime role.
    await f.db.query(`CREATE ROLE "${role}" LOGIN PASSWORD 'synthetic-inc-pw'`);
    await f.db.transaction(client => grantVmRuntime(f.db, role, client));
    await installOwnerIsolation(f.db);

    const url = new URL(process.env.EIGOS_TEST_DATABASE_URL!);
    url.username = role;
    url.password = 'synthetic-inc-pw';
    const db = (rlsDb = new Database(url.href, f.schema, f.db.runtimeId, url.href, true));
    await assertOwnerIsolation(db);

    const beforeCounts = (
      await f.db.query<{ c: number }>(`SELECT count(*)::int AS c FROM ${f.db.schema}.objects`)
    ).rows[0]!.c;

    // 2. Additive Release v63 (`prepare` -> concurrent Bob write -> `activate`):
    //    Reuses `f.model.projection` IN-PLACE with zero row cloning!
    const v59Doc = structuredClone(businessDefinition);
    v59Doc.version = '63';
    v59Doc.objectTypes.find(t => t.apiName === 'Route')!.properties.operatorNote = {
      description: 'Optional additive note on Route',
      required: false,
      schema: { type: 'string' },
    };

    const preparedV59 = await f.metadata.prepare(v59Doc, f.capabilities, f.publisher);
    assert.equal(preparedV59.projection, f.model.projection, 'Additive release must reuse live projection in-place');

    // Concurrent write by Bob under active RLS between prepare() and activate():
    const bobConcurrentRoute = { type: 'Route', id: 'bob-concurrent-during-prepare' };
    await db.withOwner(bob.owner, async () => {
      const graph = new Objects(db, f.model, await Access.load(db, bob));
      await graph.create(bobConcurrentRoute, { id: bobConcurrentRoute.id, name: 'Bob Concurrent Write' });
    });

    const activeV59 = await f.metadata.activate(preparedV59.release, f.capabilities, f.publisher);
    assert.equal(activeV59.projection, f.model.projection);

    // Zero row duplication occurred (+1 row only for Bob's concurrent write)!
    const afterV59Counts = (
      await f.db.query<{ c: number }>(`SELECT count(*)::int AS c FROM ${f.db.schema}.objects`)
    ).rows[0]!.c;
    assert.equal(afterV59Counts, beforeCounts + 1);

    // Waiting input-required task upgraded cleanly to activeV59.release!
    const upgradedTask = (
      await f.db.query<{ release: string; state: string }>(
        `SELECT release, state FROM ${f.db.schema}.tasks WHERE id = $1`,
        [waitingTaskId],
      )
    ).rows[0]!;
    assert.equal(upgradedTask.release, activeV59.release);
    assert.equal(upgradedTask.state, 'input-required');

    // 3. Owner-restricted connection attempting a cross-tenant transform copy MUST fail closed with Conflict (never 0-row wipe!).
    const v60Doc = structuredClone(v59Doc);
    v60Doc.version = '64';
    const rlsMetadataNoCatalog = new Metadata(db, 'Eigos');
    await db.withOwner(alice.owner, async () => {
      const access = await Access.load(db, alice);
      await assert.rejects(
        rlsMetadataNoCatalog.prepare(
          v60Doc,
          f.capabilities,
          access,
          (_ref, props) => props,
          undefined,
          { affectedTypes: ['Route'] },
        ),
        Conflict,
      );
    });

    // 4. Catalog-backed Transform Release v60 (`prepare` -> concurrent delta -> `catchUp` -> `activate` -> `pruneRetiredProjections`):
    const catalogMetadata = new Metadata(db, 'Eigos', f.db);
    const preparedV60 = await catalogMetadata.prepare(
      v60Doc,
      f.capabilities,
      f.publisher,
      (ref, props) => (ref.type === 'Route' ? { ...props, operatorNote: 'migrated-v60' } : props),
      undefined,
      { affectedTypes: ['Route'] },
    );
    assert.notEqual(preparedV60.projection, activeV59.projection);

    // Concurrent edit by Bob on activeV59 while v60 is staged, then incremental `catchUp()`!
    await db.withOwner(bob.owner, async () => {
      const graph = new Objects(db, activeV59, await Access.load(db, bob));
      await graph.edit(bobRoute, 1, { name: 'Bob Updated Before CatchUp' });
    });
    const caughtUp = await catalogMetadata.catchUp(
      preparedV60.release,
      f.capabilities,
      f.publisher,
      undefined,
      undefined,
      (ref, props) => (ref.type === 'Route' ? { ...props, operatorNote: 'migrated-v60' } : props),
    );
    assert(caughtUp.objectsUpdated >= 1);

    // Non-in-place transform activation refuses to orphan unfinished tasks until they finish or cancel:
    await assert.rejects(
      catalogMetadata.activate(preparedV60.release, f.capabilities, f.publisher),
      /Complete or cancel unfinished tasks/,
    );
    await new Tasks(f.db, f.metadata).cancel(alice, waitingTaskId);

    const activeV60 = await catalogMetadata.activate(preparedV60.release, f.capabilities, f.publisher);

    // Verify BOTH Bob's transformed Routes AND Alice's bi-temporal `asOf` history + `time_series_points` lineage survive on v60 under RLS!
    await db.withOwner(bob.owner, async () => {
      const graph = new Objects(db, activeV60, await Access.load(db, bob));
      const r1 = await graph.read(bobRoute);
      assert.equal(r1.properties.name, 'Bob Updated Before CatchUp');
      assert.equal(r1.properties.operatorNote, 'migrated-v60');
      const r2 = await graph.read(bobConcurrentRoute);
      assert.equal(r2.properties.operatorNote, 'migrated-v60');
    });

    await db.withOwner(alice.owner, async () => {
      const access = await Access.load(db, alice);
      const graph = new Objects(db, activeV60, access);
      const currentBooking = await graph.read(bookingRef);
      assert.equal(currentBooking.properties.state, 'confirmed');

      // Bi-temporal `asOf` across projection lineage resolves pre-edit 'pending_confirmation' snapshot!
      const historicalBooking = await readObjectAsOf(graph, bookingRef, { knowledgeAt: tAfterCreate });
      assert.equal(historicalBooking.properties.state, 'pending_confirmation');
      assert.equal(historicalBooking.properties.merchantOrderId, null);

      // Time-series points ingested under v58 resolve seamlessly on v60 across `prepared_from` projection lineage!
      const rlsTs = new TimeSeriesSync(db);
      const altitudeRead = await rlsTs.read(access, activeV60, {
        object: watchRef,
        property: 'altitudeSeries',
        from: '2026-12-01T08:00:00.000Z',
        to: '2026-12-01T08:05:00.000Z',
        interpolation: 'none',
      });
      assert.deepEqual(
        altitudeRead.points?.map(p => p.value),
        [10000, 20000],
      );
    });
  } finally {
    await rlsDb?.close();
    await f.db.query(`REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA ${f.db.schema} FROM "${role}"`).catch(() => {});
    await f.db.query(`REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA ${f.db.schema} FROM "${role}"`).catch(() => {});
    await f.db.query(`REVOKE USAGE ON SCHEMA ${f.db.schema} FROM "${role}"`).catch(() => {});
    await f.db.query(`DROP ROLE IF EXISTS "${role}"`).catch(() => {});
    await f.close();
  }
});
