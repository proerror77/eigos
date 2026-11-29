import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, principal } from './fixture.js';
import { Access, businessGrants, setGrants } from '../packages/runtime/access.js';
import { ObjectSets, initializeObjectSets, type SetExpression } from '../packages/runtime/object-sets.js';
import { Objects } from '../packages/runtime/objects.js';
import { Scenarios } from '../packages/runtime/scenarios.js';

const routes: SetExpression = { op: 'query', query: { type: 'Route' } };
const refs = (...ids: string[]): SetExpression => ({ op: 'refs', objects: ids.map(id => ({ type: 'Route', id })) });
async function setup() {
  const f = await fixture();
  await initializeObjectSets(f.db);
  return { ...f, sets: new ObjectSets(f.db), objects: new Objects(f.db, f.model, f.access) };
}

test('sets compose complete paginated memberships with deterministic cursors and explicit bounds', async () => {
  const f = await setup();
  try {
    await f.db.transaction(async client => {
      const objects = new Objects(f.db, f.model, f.access, client);
      for (let index = 0; index < 105; index++) await objects.create({ type: 'Route', id: String(index) }, { id: String(index), name: index < 103 ? 'local' : 'other' });
    });
    const union: SetExpression = { op: 'union', sets: [routes, refs('1', '2', 'missing')] };
    const first = await f.sets.evaluate(f.access, f.model, { set: union, limit: 100 });
    assert.equal(first.total, 105); assert.equal(first.items.length, 100); assert(first.cursor);
    const second = await f.sets.evaluate(f.access, f.model, { set: union, limit: 100, cursor: first.cursor });
    assert.equal(second.items.length, 5); assert.equal(second.cursor, undefined);
    assert.equal(new Set([...first.items, ...second.items].map(object => object.ref.id)).size, 105);
    const composed: SetExpression = { op: 'difference', left: { op: 'intersection', sets: [routes, refs('1', '2', '104')] }, right: refs('104') };
    assert.equal((await f.sets.evaluate(f.access, f.model, { set: composed })).total, 2);
    const aggregate = await f.sets.aggregate(f.access, f.model, { set: routes, groupBy: ['name'], metrics: { total: { op: 'count' } } });
    assert.deepEqual(aggregate.items.map(item => item.metrics.total).sort((a,b) => Number(a) - Number(b)), [2, 103]);
    await assert.rejects(new ObjectSets(f.db, 100).aggregate(f.access, f.model, { set: routes, metrics: { total: { op: 'count' } } }), /complete evaluation limit/);
    await f.objects.edit({ type: 'Route', id: '1' }, 1, { name: 'changed' });
    await assert.rejects(f.sets.evaluate(f.access, f.model, { set: union, cursor: first.cursor }));
  } finally { await f.close(); }
});

test('multi-hop sets navigate Interfaces and honor Scenario views', async () => {
  const f = await setup();
  try {
    const request = { type: 'RideRequest', id: 'request' }, route = { type: 'Route', id: 'route' };
    const place = { type: 'Place', id: 'place' };
    await f.objects.create(request, { id: request.id, name: 'Inquiry', status: 'requested', requestedAt: new Date().toISOString() });
    await f.objects.create(route, { id: route.id, name: 'Route' });
    await f.objects.create(place, { id: place.id, name: 'Place', city: 'Shanghai', address: 'A', coordinates: { lat: 31, lng: 121 }, coordinateSystem: 'GCJ02', sourceBinding: 'test', observedAt: new Date().toISOString() });
    await f.objects.link({ type: 'RequestRoute', from: request, to: route });
    await f.objects.link({ type: 'RouteOrigin', from: route, to: place });
    const set: SetExpression = { op: 'traverse', set: { op: 'refs', objects: [request] }, path: [{ link: 'route' }, { link: 'origin', as: 'RideEstimatable' }] };
    const result = await f.sets.evaluate(f.access, f.model, { set, view: 'Location' });
    assert.equal(result.total, 1); assert.equal(result.items[0]!.properties.name, 'Place');
    const scenario = await new Scenarios(f.db).create(f.access, f.model, { requestId: 'set-scenario', name: 'Alternative' });
    const view = await new Scenarios(f.db).view(f.access, f.model, scenario.id);
    await new Objects(f.db, view, f.access).edit(route, 1, { name: 'Proposal' });
    const scenarioResult = await f.sets.evaluate(f.access, view, { set: routes, view: 'RideEstimatable' });
    assert.equal(scenarioResult.items[0]!.properties.name, 'Proposal');
    assert.equal((await f.sets.evaluate(f.access, f.model, { set: routes })).items[0]!.properties.name, 'Route');
  } finally { await f.close(); }
});

test('aggregates compute numeric values and mask hidden properties before grouping or reduction', async () => {
  const f = await setup();
  try {
    for (const [index, duration] of [10, 20, 30].entries()) {
      const id = String(index);
      await f.objects.create({ type: 'SchedulePlan', id }, { id, name: index < 2 ? 'A' : 'B', start: '2026-11-20T01:00:00Z', end: '2026-11-20T03:00:00Z', timeZone: 'Asia/Shanghai', durationMinutes: duration });
    }
    const set: SetExpression = { op: 'query', query: { type: 'SchedulePlan' } };
    const metrics = { count: { op: 'count' }, total: { op: 'sum', property: 'durationMinutes' }, minimum: { op: 'min', property: 'durationMinutes' }, maximum: { op: 'max', property: 'durationMinutes' }, average: { op: 'avg', property: 'durationMinutes' } };
    assert.deepEqual((await f.sets.aggregate(f.access, f.model, { set, metrics })).items[0]!.metrics, { count: 3, total: 60, minimum: 10, maximum: 30, average: 20 });
    await f.db.query(`INSERT INTO ${f.db.schema}.property_security VALUES('Eigos','SchedulePlan','durationMinutes')`);
    const access = await Access.load(f.db, principal);
    const result = await f.sets.aggregate(access, f.model, { set, groupBy: ['durationMinutes'], metrics });
    assert.deepEqual(result.items, [{ group: { durationMinutes: null }, metrics: { count: 3, total: null, minimum: null, maximum: null, average: null } }]);
    await assert.rejects(f.sets.aggregate(access, f.model, { set, metrics: { wrong: { op: 'sum', property: 'name' } } }), /finite numeric/);
  } finally { await f.close(); }
});

test('saved static membership stays fixed while dynamic membership changes and shared readers keep their data permissions', async () => {
  const f = await setup();
  try {
    await f.objects.create({ type: 'Route', id: 'private' }, { id: 'private', name: 'Private route' });
    const staticSet = await f.sets.save(f.access, f.model, { requestId: 'static', name: 'Static', mode: 'static', set: routes, readers: ['reader'] });
    const dynamicSet = await f.sets.save(f.access, f.model, { requestId: 'dynamic', name: 'Dynamic', mode: 'dynamic', set: routes, readers: ['reader'] });
    await f.objects.create({ type: 'Route', id: 'new' }, { id: 'new', name: 'New route' });
    assert.equal((await f.sets.evaluate(f.access, f.model, { set: { op: 'saved', id: staticSet.id } })).total, 1);
    assert.equal((await f.sets.evaluate(f.access, f.model, { set: { op: 'saved', id: dynamicSet.id } })).total, 2);
    await setGrants(f.db, 'reader', businessGrants(f.model));
    const reader = await Access.load(f.db, { owner: 'reader', scopes: [] });
    assert.equal((await f.sets.list(reader, f.model)).items.length, 2);
    assert.equal((await f.sets.get(reader, f.model, staticSet.id)).set, undefined);
    assert.equal((await f.sets.evaluate(reader, f.model, { set: { op: 'saved', id: staticSet.id } })).total, 0);
    await new Objects(f.db, f.model, reader).create({ type: 'Route', id: 'reader-route' }, { id: 'reader-route', name: 'Reader route' });
    const shared = await f.sets.evaluate(reader, f.model, { set: { op: 'saved', id: dynamicSet.id } });
    assert.deepEqual(shared.items.map(object => object.ref.id), ['reader-route']);
    await assert.rejects(f.sets.remove(reader, f.model, dynamicSet.id, 1), /Only (the|an authorized) owner/);
    await f.sets.save(f.access, f.model, { id: dynamicSet.id, revision: 1, requestId: 'update', name: 'Dynamic', mode: 'dynamic', set: routes, readers: [] });
    await assert.rejects(f.sets.get(reader, f.model, dynamicSet.id), /unavailable/);
  } finally { await f.close(); }
});

test('saved set mutations enforce retries, revisions, ownership and acyclic references', async () => {
  const f = await setup();
  try {
    const input = { requestId: 'idempotent', name: 'Set A', mode: 'dynamic', set: routes };
    const [a, duplicate] = await Promise.all([f.sets.save(f.access, f.model, input), f.sets.save(await Access.load(f.db, principal), f.model, input)]);
    assert.equal(a.id, duplicate.id);
    assert.equal((await f.sets.save(f.access, f.model, input)).id, a.id);
    await assert.rejects(f.sets.save(f.access, f.model, { ...input, name: 'Different' }), /different input/);
    const b = await f.sets.save(f.access, f.model, { requestId: 'b', name: 'Set B', mode: 'dynamic', set: { op: 'saved', id: a.id } });
    await assert.rejects(f.sets.save(f.access, f.model, { ...input, id: a.id, revision: 1, set: { op: 'saved', id: b.id } }), /cycle/);
    const updated = await f.sets.save(f.access, f.model, { ...input, id: a.id, revision: 1, name: 'Updated' });
    assert.equal(updated.revision, 2);
    await assert.rejects(f.sets.save(f.access, f.model, { ...input, id: a.id, revision: 1, name: 'Stale' }), /revision changed/);
    await assert.rejects(f.sets.remove(f.access, f.model, a.id, 1), /revision changed/);
    await f.sets.remove(f.access, f.model, a.id, 2);
    await assert.rejects(f.sets.evaluate(f.access, f.model, { set: { op: 'saved', id: b.id } }), /unavailable/);
  } finally { await f.close(); }
});

test('publication checks dynamic set dependencies at preparation and again at activation', async () => {
  const f = await setup();
  try {
    const ref = { type: 'Route', id: 'versioned' };
    await f.objects.create(ref, { id: ref.id, name: 'Route' });
    const oldBody = structuredClone(f.model.document);
    oldBody.version = 'sets-with-legacy-filter';
    oldBody.objectTypes.find(type => type.apiName === 'Route')!.properties.region =
      { description: 'Filter used by saved sets', schema: { type: 'string' }, required: false };
    const old = await f.metadata.publish(oldBody, f.capabilities, f.publisher);
    const oldGraph = new Objects(f.db, old, f.access);
    await oldGraph.edit(ref, 1, { region: 'east' });
    const next = structuredClone(oldBody);
    next.version = 'sets-without-legacy-filter';
    delete next.objectTypes.find(type => type.apiName === 'Route')!.properties.region;
    const candidate = await f.metadata.prepare(next, f.capabilities, f.publisher);

    const expression: SetExpression = { op: 'query', query: { type: 'Route', where: { region: 'east' } } };
    const fixed = await f.sets.save(f.access, old, { requestId: 'fixed-v1', name: 'Fixed', mode: 'static', set: expression });
    const dynamic = await f.sets.save(f.access, old, { requestId: 'dynamic-v1', name: 'Dynamic', mode: 'dynamic', set: expression });
    const saved = (id: string) => ({ op: 'saved', id });
    const composed = await f.sets.save(f.access, old, { requestId: 'composed-v1', name: 'Composed', mode: 'dynamic', set: saved(dynamic.id) });
    await assert.rejects(f.metadata.prepare(next, f.capabilities, f.publisher), /break 2 saved dynamic object set.*Route.region/);
    await assert.rejects(f.metadata.activate(candidate.release, f.capabilities, f.publisher), /break 2 saved dynamic object set/);
    assert.equal((await f.metadata.active()).release, old.release);
    assert.equal((await f.sets.evaluate(f.access, old, { set: saved(composed.id) })).total, 1);

    const changedType = structuredClone(oldBody);
    changedType.objectTypes.find(type => type.apiName === 'Route')!.properties.region!.schema = { type: 'number' };
    await assert.rejects(f.metadata.prepare(changedType, f.capabilities, f.publisher), /Property type changed: Route.region/);
    await f.sets.save(f.access, old, { id: dynamic.id, revision: 1, requestId: 'update-filter', name: 'Dynamic', mode: 'dynamic', set: routes });
    await f.metadata.activate(candidate.release, f.capabilities, f.publisher);
    assert.equal((await f.sets.evaluate(f.access, candidate, { set: saved(fixed.id) })).total, 1);
    assert.equal((await f.sets.evaluate(f.access, candidate, { set: saved(composed.id) })).total, 1);
    await assert.rejects(f.sets.save(f.access, old, { requestId: 'late-old-save', name: 'Old', mode: 'dynamic', set: expression }), /publication changed/);
  } finally { await f.close(); }
});

test('an Object Set save waiting on publication cannot commit against the retired release', async () => {
  const f = await setup();
  let releasePublication = () => {};
  let publication: Promise<unknown> | undefined;
  let save: Promise<unknown> | undefined;
  try {
    const body = structuredClone(f.model.document);
    body.version = 'concurrent-set-publication';
    const candidate = await f.metadata.prepare(body, f.capabilities, f.publisher);
    let activated = () => {};
    const activationReady = new Promise<void>(resolve => { activated = resolve; });
    const finish = new Promise<void>(resolve => { releasePublication = resolve; });
    publication = f.db.transaction(async client => {
      await f.metadata.activate(candidate.release, f.capabilities, f.publisher, client);
      activated();
      await finish;
    });
    await Promise.race([activationReady, publication]);
    save = assert.rejects(f.sets.save(f.access, f.model, {
      requestId: 'waiting-old-release', name: 'Concurrent set', mode: 'dynamic', set: routes,
    }), /publication changed/);
    let waiting = false;
    for (let attempt = 0; attempt < 100 && !waiting; attempt++) {
      const locks = await f.db.query('SELECT 1 FROM pg_locks WHERE relation=$1::regclass AND mode=$2 AND NOT granted',
        [f.db.schema + '.object_sets', 'RowExclusiveLock']);
      waiting = locks.rows.length > 0;
      if (!waiting) await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert(waiting, 'the save must wait for the candidate publication lock');
    releasePublication();
    await publication;
    await save;
    assert.equal((await f.sets.list(f.access, candidate)).items.length, 0);
  } finally {
    releasePublication();
    await Promise.allSettled([publication, save]);
    await f.close();
  }
});

test('stored scalar filters and aggregations run before application candidate limits', async () => {
  const f = await setup();
  try {
    const projection = f.model.projection;
    await f.db.query(`INSERT INTO ${f.db.schema}.objects(projection, owner, type, id, properties)
      SELECT $1, $2, 'SchedulePlan', 'plan-' || i,
        jsonb_build_object('id', 'plan-' || i, 'name', 'Plan', 'durationMinutes', i, 'timeZone', 'UTC',
          'start', '2026-11-20T01:00:00Z', 'end', '2026-11-20T03:00:00Z')
      FROM generate_series(1, 10005) i`, [projection, principal.owner]);
    const filter = { op: 'gt', property: 'durationMinutes', value: 10000 } as const;
    const query = { type: 'SchedulePlan', filter, orderBy: [{ property: 'durationMinutes', direction: 'desc' as const }], limit: 3 };
    const first = await f.objects.query(query);
    assert.deepEqual(first.items.map(item => item.properties.durationMinutes), [10005, 10004, 10003]);
    assert.ok(first.cursor);
    const second = await f.objects.query({ ...query, cursor: first.cursor });
    assert.deepEqual(second.items.map(item => item.properties.durationMinutes), [10002, 10001]);

    const set = { op: 'query', query: { type: 'SchedulePlan' } };
    const metrics = { count: { op: 'count' }, values: { op: 'count', property: 'durationMinutes' },
      sum: { op: 'sum', property: 'durationMinutes' } };
    assert.deepEqual(await f.sets.aggregate(f.access, f.model, { set, groupBy: ['timeZone'], metrics }), {
      count: 10005, items: [{ group: { timeZone: 'UTC' }, metrics: { count: 10005, values: 10005, sum: 50055015 } }],
    });
    assert.deepEqual((await f.sets.evaluate(f.access, f.model, { set: { ...set, query: { ...set.query, filter } } })).total, 5);

    await f.db.query(`INSERT INTO ${f.db.schema}.property_security VALUES ('Eigos', 'SchedulePlan', 'durationMinutes')`);
    const restricted = await Access.load(f.db, principal);
    assert.deepEqual((await new Objects(f.db, f.model, restricted).query(query)).items, []);
    assert.deepEqual(await f.sets.aggregate(restricted, f.model, { set, groupBy: ['durationMinutes'], metrics }), {
      count: 10005, items: [{ group: { durationMinutes: null }, metrics: { count: 10005, values: 0, sum: null } }],
    });
  } finally { await f.close(); }
});

test('saved high-risk order sets aggregate and follow two deduplicated links in the Scenario overlay', async () => {
  const f = await setup();
  try {
    const body = structuredClone(f.model.document);
    const text = { description: 'Fixture text', schema: { type: 'string' }, required: true };
    const number = { description: 'Fixture number', schema: { type: 'number' }, required: true };
    const order = 'FixtureOrder', courier = 'FixtureCourier', depot = 'FixtureDepot';
    for (const [apiName, fields] of [
      [order, { region: text, risk: text, delayDays: number, exposure: number }],
      [courier, {}],
      [depot, { region: text, capacity: number }],
    ] as const) {
      body.objectTypes.push({ apiName, displayName: apiName, description: 'Synthetic order planning data',
        primaryKey: 'id', titleProperty: 'id', properties: { id: text, ...fields }, interfaces: {} });
    }
    body.linkTypes.push(
      { apiName: 'OrderCourier', description: 'Assigned courier', from: { type: order, name: 'courier', cardinality: 'one' },
        to: { type: courier, name: 'orders', cardinality: 'many' } },
      { apiName: 'CourierDepot', description: 'Current depot', from: { type: courier, name: 'depot', cardinality: 'one' },
        to: { type: depot, name: 'couriers', cardinality: 'many' } },
    );
    const model = await f.metadata.publish(body, f.capabilities, f.publisher);
    await setGrants(f.db, principal.owner, businessGrants(model));
    const access = await Access.load(f.db, principal), graph = new Objects(f.db, model, access);
    await f.db.query(`INSERT INTO ${f.db.schema}.objects(projection,owner,type,id,properties)
      SELECT $1,$2,$3,'order-'||i,jsonb_build_object('id','order-'||i,
        'region',CASE WHEN i=10006 THEN 'west' ELSE 'east' END,
        'risk',CASE WHEN i=10007 THEN 'low' ELSE 'high' END,'delayDays',4,'exposure',10)
      FROM generate_series(1,10007) i
      UNION ALL SELECT $1,'another-owner',$3,'foreign',
        '{"id":"foreign","region":"east","risk":"high","delayDays":20,"exposure":1000}'::jsonb`,
      [model.projection, principal.owner, order]);
    for (const id of ['courier-0', 'courier-1', 'courier-2']) await graph.create({ type: courier, id }, { id });
    const west = { type: depot, id: 'depot-west' }, east = { type: depot, id: 'depot-east' };
    await graph.create(west, { id: west.id, region: 'west', capacity: 20 });
    await graph.create(east, { id: east.id, region: 'east', capacity: 30 });
    for (const id of ['courier-0', 'courier-1', 'courier-2']) await graph.link({ type: 'CourierDepot', from: { type: courier, id }, to: west });
    await f.db.query(`INSERT INTO ${f.db.schema}.links(projection,owner,type,from_type,from_id,to_type,to_id,single_from,single_to)
      SELECT $1,$2,'OrderCourier',$3,'order-'||i,$4,'courier-'||(i%3),true,false
      FROM generate_series(1,10007) i`, [model.projection, principal.owner, order, courier]);

    const forSelection: SetExpression = { op: 'query', query: { type: order, filter: { op: 'all', predicates: [
      { op: 'eq', property: 'region', value: 'east' },
      { op: 'eq', property: 'risk', value: 'high' },
      { op: 'gt', property: 'delayDays', value: 3 },
    ] } } };
    const registered = await f.sets.save(access, model, {
      requestId: 'overdue-east-orders', name: 'High risk overdue orders', mode: 'dynamic', set: forSelection,
    });
    const set = { op: 'saved', id: registered.id };
    const metrics = { orders: { op: 'count' }, exposure: { op: 'sum', property: 'exposure' } };
    const args = { set, groupBy: ['region'], metrics };
    assert.deepEqual(await f.sets.aggregate(access, model, args), {
      count: 10005, items: [{ group: { region: 'east' }, metrics: { orders: 10005, exposure: 100050 } }],
    });
    const depots = { set: { op: 'traverse', set, path: [{ link: 'courier' }, { link: 'depot' }] },
      groupBy: ['region'], metrics: { depots: { op: 'count' }, capacity: { op: 'sum', property: 'capacity' } } };
    const savedTraversal = await f.sets.save(access, model, {
      requestId: 'affected-depots', name: 'Affected depots', mode: 'dynamic', set: depots.set,
    });
    assert.deepEqual(await f.sets.aggregate(access, model, depots), {
      count: 1, items: [{ group: { region: 'west' }, metrics: { depots: 1, capacity: 20 } }],
    });

    const scenarios = new Scenarios(f.db), scene = await scenarios.create(access, model, { requestId: 'overdue-proposal', name: 'Reroute' });
    const view = await scenarios.view(access, model, scene.id), proposal = new Objects(f.db, view, access);
    await proposal.edit({ type: order, id: 'order-1' }, 1, { delayDays: 1 });
    await proposal.remove({ type: order, id: 'order-2' }, 1);
    const extra = { type: order, id: 'proposed-order' };
    await proposal.create(extra, { id: extra.id, region: 'east', risk: 'high', delayDays: 5, exposure: 75 });
    const proposedCourier = { type: courier, id: 'proposed-courier' };
    await proposal.create(proposedCourier, { id: proposedCourier.id });
    await proposal.link({ type: 'OrderCourier', from: extra, to: proposedCourier });
    await proposal.link({ type: 'CourierDepot', from: proposedCourier, to: east });
    const moved = { type: courier, id: 'courier-2' };
    await proposal.unlink({ type: 'CourierDepot', from: moved, to: west });
    await proposal.link({ type: 'CourierDepot', from: moved, to: east });
    const reader = await Access.load(f.db, principal);
    assert.deepEqual(await f.sets.aggregate(reader, view, args), {
      count: 10004, items: [{ group: { region: 'east' }, metrics: { orders: 10004, exposure: 100105 } }],
    });
    assert.deepEqual(await f.sets.aggregate(reader, view, depots), {
      count: 2, items: [
        { group: { region: 'east' }, metrics: { depots: 1, capacity: 30 } },
        { group: { region: 'west' }, metrics: { depots: 1, capacity: 20 } },
      ],
    });
    const navigation = await f.sets.evaluate(reader, view, { set: { op: 'saved', id: savedTraversal.id }, limit: 1 });
    assert.equal(navigation.total, 2);
    assert.deepEqual(navigation.items.map(object => object.ref), [east]);
    assert(await reader.canReturn(reader.dataRequirements()));
    const membership = reader.dataRequirements();
    assert(membership.some(requirement => requirement.scenario?.id === scene.id));
    const inspected = await scenarios.inspect(access, model, scene.id);
    await scenarios.discard(access, model, scene.id, inspected.revision);
    assert.equal(await reader.canReturn(membership), false);

    const reviewed = await scenarios.create(access, model, { requestId: 'reviewed-depot', name: 'Reviewed depot change' });
    const reviewedView = await scenarios.view(access, model, reviewed.id);
    await new Objects(f.db, reviewedView, access).edit(west, 1, { capacity: 25 });
    const reviewer = await Access.load(f.db, principal);
    assert.deepEqual(await f.sets.aggregate(reviewer, reviewedView, depots), {
      count: 1, items: [{ group: { region: 'west' }, metrics: { depots: 1, capacity: 25 } }],
    });
    const review = await scenarios.inspect(access, model, reviewed.id);
    await f.db.transaction(client => scenarios.mergeInto(new Objects(f.db, model, access, client), reviewed.id, review.revision,
      { objects: [depot], links: [] }));
    assert.equal(await reviewer.canReturn(reviewer.dataRequirements()), false);
    const merged = await reviewer.finalDataRequirements();
    assert(merged.some(requirement => requirement.scenario?.id === reviewed.id && requirement.scenario.merged));
    assert(await reviewer.canReturn(merged));
    await f.db.query(`INSERT INTO ${f.db.schema}.property_security VALUES ('Eigos', $1, 'capacity')`, [depot]);
    assert.equal(await reviewer.canReturn(merged), false);
    assert.deepEqual(await f.sets.aggregate(await Access.load(f.db, principal), model, depots), {
      count: 1, items: [{ group: { region: 'west' }, metrics: { depots: 1, capacity: null } }],
    });
  } finally { await f.close(); }
});

test('linked derived properties and set traversal read relationships in batches instead of once per object', async () => {
  const f = await fixture();
  try {
    await initializeObjectSets(f.db);
    const document = structuredClone(f.model.document);
    document.objectTypes.find(type => type.apiName === 'Route')!.properties.originCity = { description: 'City of the linked origin',
      schema: { type: 'string' }, required: false, derived: { op: 'linked', path: [{ link: 'origin' }], aggregate: 'select', property: 'city' } };
    const model = await f.metadata.publish(document, f.capabilities, f.publisher);
    await setGrants(f.db, principal.owner, businessGrants(model));
    const access = await Access.load(f.db, principal), graph = new Objects(f.db, model, access), sets = new ObjectSets(f.db);
    const scope = [model.projection, principal.owner], observedAt = new Date().toISOString(), schema = f.db.schema;
    const seed = async (from: number, to: number) => {
      await f.db.query(`INSERT INTO ${schema}.objects(projection,owner,type,id,properties) SELECT $1,$2,'Route','r'||g,jsonb_build_object('id','r'||g,'name','Route')
        FROM generate_series($3::int,$4::int) g`, [...scope, from, to]);
      await f.db.query(`INSERT INTO ${schema}.objects(projection,owner,type,id,properties) SELECT $1,$2,'Place','p'||g,jsonb_build_object('id','p'||g,'name','Place',
        'city','City-'||g,'address','A','coordinates',jsonb_build_object('lat',31,'lng',121),'coordinateSystem','GCJ02','sourceBinding','test','observedAt',$5::text)
        FROM generate_series($3::int,$4::int) g`, [...scope, from, to, observedAt]);
      // Every tenth route has no origin, so its derived city stays null.
      await f.db.query(`INSERT INTO ${schema}.links(projection,owner,type,from_type,from_id,to_type,to_id,single_from,single_to)
        SELECT $1,$2,'RouteOrigin','Route','r'||g,'Place','p'||g,true,false FROM generate_series($3::int,$4::int) g WHERE g % 10 <> 0`, [...scope, from, to]);
    };
    const measured = <T>(run: () => Promise<T>) => f.db.measureQueries(async count => ({ result: await run(), statements: count() }));
    const city = (id: string) => Number(id.slice(1)) % 10 === 0 ? null : 'City-' + id.slice(1);
    await seed(1, 100);
    const page = await measured(() => graph.query({ type: 'Route', limit: 100 }));
    assert(page.statements < 20, `${page.statements} statements to read 100 routes with a linked derived property`);
    assert.equal(page.result.items.length, 100);
    for (const item of page.result.items) assert.equal(item.properties.originCity, city(item.ref.id));
    for (const id of ['r7', 'r10']) assert.equal((await graph.read({ type: 'Route', id })).properties.originCity, city(id));
    const traverse = await measured(() => sets.evaluate(access, model, {
      set: { op: 'traverse', set: { op: 'query', query: { type: 'Route' } }, path: [{ link: 'origin' }] }, limit: 100 }));
    assert(traverse.statements < 20, `${traverse.statements} statements to traverse from 100 routes`);
    assert.equal(traverse.result.total, 90);
    await seed(101, 1000);
    const larger = await measured(() => graph.query({ type: 'Route', where: { originCity: 'City-999' } }));
    assert(larger.statements < 40, `${larger.statements} statements to filter 1000 routes by a linked derived property`);
    assert.deepEqual(larger.result.items.map(item => item.ref.id), ['r999']);
    const wider = await measured(() => sets.evaluate(access, model, {
      set: { op: 'traverse', set: { op: 'query', query: { type: 'Route' } }, path: [{ link: 'origin' }] }, limit: 100 }));
    assert(wider.statements <= traverse.statements + 2, `${wider.statements} statements to traverse from 1000 routes, ${traverse.statements} from 100`);
    assert.equal(wider.result.total, 900);
  } finally { await f.close(); }
});
