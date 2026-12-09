import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { digest } from '../packages/core/identity.js';
import {
  approveHotelSimulationAction,
  hotelSimulationApprovalType,
} from '../packages/ontology/hotel-simulation-approval.js';
import { Ontology } from '../packages/ontology/model.js';
import { networkContract } from '../packages/ontology/network-contract.js';
import { rideWatchType } from '../packages/ontology/ride-watch.js';
import type { ObjectRef } from '../packages/ontology/schema.js';
import {
  businessDefinition,
  EIGOS_PRIVACY_COMPARTMENTS,
  SENSITIVE_OBJECT_TYPES_REQUIRING_COMPARTMENTS,
} from '../packages/solutions/eigos/definition.js';
import { DidiOperations } from '../packages/capabilities/didi/operations.js';
import { HotelWorkflows } from '../packages/capabilities/services/hotel-workflows.js';
import { Access, businessGrants, setGrants } from '../packages/runtime/access.js';
import type { AgentDriver } from '../packages/runtime/agent.js';
import { Automation, initializeAutomation } from '../packages/runtime/automation.js';
import { ExecutionTrace } from '../packages/runtime/execution-trace.js';
import { setModelClearance } from '../packages/runtime/model-egress.js';
import { Objects } from '../packages/runtime/objects.js';
import { PARequests } from '../packages/runtime/pa.js';
import { ProcessNotifications } from '../packages/runtime/process-notifications.js';
import { ontologyServices } from '../packages/runtime/services.js';
import { publicTask, type Task } from '../packages/runtime/tasks.js';
import { assertOntologyGovernance, checkOntologyGovernance } from '../scripts/ontology-governance.js';
import { fixture, principal } from './fixture.js';
import { calendarAnswer, type planningInput } from './planning-fixture.js';
import { serviceProvider } from './service-fixture.js';

const at = (minutes = 0) => new Date(Date.now() + minutes * 60_000).toISOString();

test('P1-1: 4 Palantir privacy compartments cover all 14 sensitive ObjectTypes while preserving direct/Beta reads and enforcing LLM egress masking', async () => {
  const model = new Ontology(businessDefinition);
  assertOntologyGovernance(businessDefinition, model);

  // 1. Verify coverage lift across all 4 canonical privacy compartments and all 14 sensitive ObjectTypes.
  let nonLogProps = 0;
  let protectedProps = 0;
  const compartmentCounts = new Map<string, number>();
  for (const obj of businessDefinition.objectTypes) {
    const isLog = Boolean(obj.typeClasses?.some(tag => tag.kind === 'machinery-log'));
    for (const property of Object.values(obj.properties)) {
      if (!isLog) nonLogProps++;
      if (
        property.classification &&
        (property.classification.sensitivity !== 'INTERNAL' || property.classification.compartments.length > 0)
      ) {
        protectedProps++;
      }
      for (const comp of property.classification?.compartments ?? []) {
        compartmentCounts.set(comp, (compartmentCounts.get(comp) ?? 0) + 1);
      }
    }
  }
  const protectedPct = (protectedProps / nonLogProps) * 100;
  assert(protectedPct > 5, `Expected protected property coverage > 5%, got ${protectedPct.toFixed(2)}%`);
  for (const domain of Object.values(EIGOS_PRIVACY_COMPARTMENTS)) {
    assert((compartmentCounts.get(domain) ?? 0) >= 4, `Expected active properties in privacy compartment ${domain}`);
  }
  for (const objectType of SENSITIVE_OBJECT_TYPES_REQUIRING_COMPARTMENTS) {
    const obj = model.object(objectType);
    const tagged = Object.values(obj.properties).some(p => (p.classification?.compartments.length ?? 0) > 0);
    assert(tagged, `Expected ${objectType} to have compartment-classified sensitive properties`);
  }

  // 2. Governance catches unrecognized compartments and missing compartment coverage.
  const broken = structuredClone(businessDefinition);
  broken.objectTypes.find(t => t.apiName === 'FliggyHotelBooking')!.properties.amountMinor!.classification = {
    sensitivity: 'CONFIDENTIAL',
    compartments: ['UNREGISTERED_COMPARTMENT'],
  };
  for (const prop of Object.values(broken.objectTypes.find(t => t.apiName === 'MultiLegTrip')!.properties)) {
    if (prop.classification) prop.classification.compartments = [];
  }
  const violations = checkOntologyGovernance(broken, new Ontology(broken));
  const rules = new Set(violations.map(v => v.rule));
  assert(rules.has('privacy-compartment-recognized'));
  assert(rules.has('sensitive-object-compartment-required'));

  // 3. Live runtime proof: direct/Beta reads see unmasked fields; uncleared LLM masks them to null;
  //    cleared LLM (model_clearances with matching compartments) reads them unmasked.
  const observedByAgent: Record<string, { watch: Record<string, unknown>; hotel: Record<string, unknown>; trip: Record<string, unknown> }> = {};
  const driverModel = 'p1-compartment-test-model';
  const driver: AgentDriver = {
    model: driverModel,
    provider: 'openai-codex',
    async run(prompt, tools) {
      const { userRequest } = JSON.parse(prompt.split('\n').at(-1)!);
      const label = String(userRequest.message);
      const [watchRes, hotelRes, tripRes] = (await tools.get('query_ontology')!.invoke({
        queries: [
          { type: rideWatchType },
          { type: 'FliggyHotelBooking' },
          { type: 'MultiLegTrip' },
        ],
      })) as Array<{ items: Array<{ properties: Record<string, unknown> }> }>;
      observedByAgent[label] = {
        watch: watchRes!.items[0]!.properties,
        hotel: hotelRes!.items[0]!.properties,
        trip: tripRes!.items[0]!.properties,
      };
      await tools.get('complete_with_object_set')!.invoke({ set: { op: 'query', query: { type: 'MultiLegTrip' } } });
    },
  };
  const f = await fixture(driver);
  try {
    const graph = new Objects(f.db, f.model, f.access);
    const watchRef: ObjectRef = { type: rideWatchType, id: digest(['p1-comp-watch']) };
    await graph.create(watchRef, {
      id: watchRef.id,
      name: 'Compartment Ride Watch',
      state: 'driver_assigned',
      statusCode: 1,
      observedAt: at(0),
      contentDigest: digest(['watch-content']),
      driver: { name: '张师傅', carModel: '比亚迪汉', carPlate: '沪A88888' },
      distanceKm: 1.2,
      etaMinutes: 4,
      reason: 'provider_status',
      expiresAt: at(30),
      nextCheckAt: at(1),
      arrivalAt: null,
      arrivalVersion: 0,
      arrival: null,
      scheduleId: watchRef.id,
      sourceAuthority: digest(['didi-auth']),
      notifyArrival: false,
      failures: 0,
      trackSeries: { sync: 'didi-ride-track', seriesId: watchRef.id, crs: 'GCJ-02' },
    });

    const hotelRef: ObjectRef = { type: 'FliggyHotelBooking', id: digest(['p1-comp-hotel']) };
    await graph.create(hotelRef, {
      id: hotelRef.id,
      name: '上海静安香格里拉',
      selection: {
        standardHotelId: '10088',
        checkIn: '2028-09-01',
        checkOut: '2028-09-03',
        itemId: '20088',
        ratePlanId: '30088',
        arrivalTime: '18:00',
        checkOutTime: '12:00',
        rooms: 1,
        adultsPerRoom: 2,
        profileId: 'guest-profile-pii-01',
      },
      outOrderId: '777001',
      merchantOrderId: '888001',
      merchantHotelId: '10088',
      totalRoomPrice: 268000,
      amountMinor: 268000,
      currency: 'CNY',
      cancellation: { cancel_policy_type: 1 },
      approvalDigest: digest(['hotel-p1-approval']),
      expiresAt: at(60),
      observedAt: at(0),
      state: 'confirmed',
      evidence: 'synthetic',
      independentRead: true,
      authority: digest(['fliggy-auth']),
      profileDigest: digest(['guest-pii']),
      commitmentState: 'confirmed',
      termsDigest: digest(['hotel-p1-approval']),
      receipts: [],
      hotelName: '上海静安香格里拉',
      city: '上海',
      checkIn: '2028-09-01',
      checkOut: '2028-09-03',
      rooms: 1,
      guests: 2,
    });

    const tripRef = await f.capabilities.actions.apply(
      f.access,
      f.model,
      'CreateMultiLegTrip',
      {
        title: '上海出差行程',
        homeTimeZone: 'Asia/Shanghai',
        startDate: '2028-09-01',
        endDate: '2028-09-03',
        legs: [
          {
            legId: 'leg-1',
            kind: 'hotel',
            title: '入住静安香格里拉',
            startAt: '2028-09-01T15:00:00+08:00',
            endAt: '2028-09-03T12:00:00+08:00',
            city: '上海',
            bookingStatus: 'booked',
          },
        ],
      },
      'p1-comp-create-trip',
    );

    // Direct owner read (no modelClearance): unmasked!
    const directWatch = await graph.read(watchRef);
    assert.deepEqual(directWatch.properties.driver, { name: '张师傅', carModel: '比亚迪汉', carPlate: '沪A88888' });
    assert.deepEqual(directWatch.properties.trackSeries, { sync: 'didi-ride-track', seriesId: watchRef.id, crs: 'GCJ-02' });
    const directHotel = await graph.read(hotelRef);
    assert.equal(directHotel.properties.amountMinor, 268000);
    const directTrip = await graph.read(tripRef);
    assert.equal((directTrip.properties.legs as unknown[]).length, 1);

    // Uncleared LLM Agent.run (default INTERNAL, []): compartmented properties are masked to null!
    const unclearedTask = await f.tasks.submit(principal, { requestId: 'p1-agent-uncleared', message: 'uncleared' });
    assert.equal(await f.worker.runOne(), true);
    assert.equal((await f.tasks.get(principal, unclearedTask.id)).state, 'completed');
    assert.equal(observedByAgent.uncleared!.watch!.driver, null);
    assert.equal(observedByAgent.uncleared!.watch!.trackSeries, null);
    assert.equal(observedByAgent.uncleared!.hotel!.amountMinor, null);
    assert.equal(observedByAgent.uncleared!.hotel!.selection, null);
    assert.equal(observedByAgent.uncleared!.trip!.legs, null);
    assert.equal(observedByAgent.uncleared!.trip!.homeTimeZone, null);
    // Operational non-compartmented fields remain visible to the uncleared agent.
    assert.equal(observedByAgent.uncleared!.watch!.state, 'driver_assigned');
    assert.equal(observedByAgent.uncleared!.hotel!.state, 'confirmed');
    assert.equal(observedByAgent.uncleared!.trip!.title, '上海出差行程');

    // Cleared LLM Agent.run with all 4 privacy compartments: full unmasked access!
    await setModelClearance(f.db, {
      owner: principal.owner,
      provider: 'openai-codex',
      model: driverModel,
      clearance: {
        sensitivity: 'CONFIDENTIAL',
        compartments: Object.values(EIGOS_PRIVACY_COMPARTMENTS),
      },
      active: true,
    });
    const clearedTask = await f.tasks.submit(principal, { requestId: 'p1-agent-cleared', message: 'cleared' });
    assert.equal(await f.worker.runOne(), true);
    assert.equal((await f.tasks.get(principal, clearedTask.id)).state, 'completed');
    assert.deepEqual(observedByAgent.cleared!.watch!.driver, { name: '张师傅', carModel: '比亚迪汉', carPlate: '沪A88888' });
    assert.deepEqual(observedByAgent.cleared!.watch!.trackSeries, { sync: 'didi-ride-track', seriesId: watchRef.id, crs: 'GCJ-02' });
    assert.equal(observedByAgent.cleared!.hotel!.amountMinor, 268000);
    assert.equal((observedByAgent.cleared!.trip!.legs as unknown[]).length, 1);
  } finally {
    await f.close();
  }
});

test('P1-2: ApproveHotelItinerarySimulation routes hotelWorkflows.approve through Actions.apply with edit_history and execution_trace', async () => {
  const modelCheck = new Ontology(businessDefinition);
  const approvalAction = modelCheck.action(approveHotelSimulationAction);
  assert(
    approvalAction.typeClasses?.some(tag => tag.kind === 'effect' && tag.name === 'internal_state'),
    'ApproveHotelItinerarySimulation must declare effect:internal_state TypeClass',
  );

  const service = serviceProvider();
  const requested = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
  const originKeyword = 'Shanghai Hongqiao railway station';
  const destinationKeyword = 'Synthetic hotel';
  const title = requested + ' Hongqiao to the selected hotel';
  const goal = 'Plan my transfer from Hongqiao station to the same Shanghai hotel on ' + requested + ', one adult for one night.';
  const driver: AgentDriver = {
    model: 'p1-hotel-simulation-driver',
    async run(_prompt, tools) {
      const call = (name: string, input: unknown) => tools.get(name)!.invoke(input);
      const apply = (type: string, implementation: string, action: string, input: Record<string, unknown>) =>
        call('apply_action', { interface: { type, implementation, action }, input });
      const page = (await apply('HotelSearch', 'RollingGoHotelSearch', 'search', {
        place: '上海', checkIn: requested, adults: 1, nights: 1, currency: 'CNY', limit: 3,
      })) as ObjectRef;
      const [selection] = (await call('query_ontology', {
        queries: [{ type: 'HotelOffer', from: { object: page, link: 'results', as: 'ServiceSearchResult' }, where: { nativeId: 'hotel-1' } }],
      })) as Array<{ items: Array<{ ref: ObjectRef }> }>;
      const hotel = selection!.items[0]!.ref;
      const prepared = (await apply('SchedulablePlan', 'SchedulePlan', 'prepare', {
        title, start: requested + 'T14:00:00+08:00', end: requested + 'T19:00:00+08:00',
        timeZone: 'Asia/Shanghai', durationMinutes: 75,
      })) as ObjectRef & { waitingForPA?: boolean };
      if (prepared.waitingForPA) return;
      const [origin, destination] = (await call('refresh_sources', {
        sources: [originKeyword, destinationKeyword].map(keywords => ({
          source: 'DidiPlaces', input: { city: '上海', keywords }, view: { type: 'Location', link: 'places' },
        })),
      })) as Array<{ objects: ObjectRef[] }>;
      const travel = await apply('DrivingEstimate', 'DidiDrivingEstimate', 'observe', {
        origin: origin!.objects[0], destination: destination!.objects[0],
      });
      await call('evaluate_function', { function: 'readDrivingEstimate', input: { travel } });
      const { id: scenarioId } = (await call('create_scenario', { requestId: 'p1-hotel-proposal', name: title })) as { id: string };
      await call('apply_action', {
        scenarioId, interface: { type: 'HotelOffer', action: 'select', object: hotel }, input: { service: hotel, plan: prepared },
      });
      const { slots } = (await call('evaluate_function', {
        scenarioId, function: 'findScheduleSlots', input: { plan: prepared, limit: 1 },
      })) as { slots: Array<{ start: string; end: string }> };
      await call('apply_action', {
        scenarioId, action: 'SaveScheduleActivity', input: { plan: prepared, id: 'transfer', name: 'Hotel transfer', ...slots[0] },
      });
      await call('complete_with_function', { scenarioId, function: 'readSchedulePlan', input: { plan: prepared } });
    },
  };
  const f = await fixture(driver, service.resolve);
  f.provider.flags.related = false;
  try {
    const hotelWorkflows = new HotelWorkflows(f.db, f.metadata, f.capabilities.functions, f.capabilities.actions);
    const pa = new PARequests(f.tasks);
    const task = await f.tasks.submit(principal, { requestId: randomUUID(), message: goal, learnHotelWorkflow: true });
    await f.worker.runOne();
    const waiting = await f.tasks.get(principal, task.id);
    assert.equal(waiting.state, 'input-required', waiting.error ?? '');
    const ask = waiting.result as { requestId: string; capability: string; input: ReturnType<typeof planningInput> };
    await pa.respond(principal, task.id, { requestId: ask.requestId, response: calendarAnswer(ask.input) });
    await f.worker.runOne();
    const reviewed = await f.tasks.get(principal, task.id);
    assert.equal(reviewed.state, 'completed', reviewed.error ?? '');
    const review = (
      publicTask(reviewed as Task, f.capabilities.projectTaskResult).result as {
        hotelWorkflow: { scenarioId: string; revision: number; snapshot: string; plan: ObjectRef };
      }
    ).hotelWorkflow;
    const approvalInput = {
      taskId: reviewed.id,
      scenarioId: review.scenarioId,
      revision: review.revision,
      snapshot: review.snapshot,
      decision: 'approve-simulation' as const,
    };

    // Missing ApproveHotelItinerarySimulation permission MUST be rejected by Actions.apply!
    await setGrants(
      f.db,
      principal.owner,
      businessGrants(f.model).filter(g => g.resource !== `Eigos/action/${approveHotelSimulationAction}`),
    );
    await assert.rejects(hotelWorkflows.approve(principal, approvalInput), /Permission required: apply_action/);
    await setGrants(f.db, principal.owner, businessGrants(f.model));

    // Concurrent calls serialize cleanly via Actions.apply idempotent requestId lock.
    const [approved, concurrent] = await Promise.all([
      hotelWorkflows.approve(principal, approvalInput),
      hotelWorkflows.approve(principal, approvalInput),
    ]);
    assert.deepEqual(concurrent, approved);
    assert.equal(approved.status, 'simulated');
    assert.equal(approved.receipt?.mode, 'synthetic');
    assert.equal(approved.receipt?.executed, false);
    assert.equal(approved.receipt?.bookable, false);
    assert.ok(approved.workflowId);

    // 1. Governed receipt recorded in `actions` table.
    const actionRows = (
      await f.db.query<{ action: string; request_id: string; result: ObjectRef }>(
        `SELECT action, request_id, result FROM ${f.db.schema}.actions WHERE owner=$1 AND action=$2`,
        [principal.owner, approveHotelSimulationAction],
      )
    ).rows;
    assert.equal(actionRows.length, 1);
    assert.equal(actionRows[0]!.result.type, hotelSimulationApprovalType);

    // 2. Real `edit_history` entry recorded for `HotelSimulationApproval`!
    const historyRows = (
      await f.db.query<{ action: string; type: string; id: string; after_values: Record<string, unknown> }>(
        `SELECT action, type, id, after_values FROM ${f.db.schema}.edit_history
         WHERE owner=$1 AND action=$2 AND type=$3`,
        [principal.owner, approveHotelSimulationAction, hotelSimulationApprovalType],
      )
    ).rows;
    assert.equal(historyRows.length, 1);
    assert.equal(historyRows[0]!.after_values.taskId, reviewed.id);
    assert.equal(historyRows[0]!.after_values.snapshot, review.snapshot);

    // 3. Governed `HotelSimulationApproval` object linked to `SchedulePlan`.
    const graph = new Objects(f.db, f.model, f.access);
    const approvalObj = await graph.read(actionRows[0]!.result);
    assert.equal(approvalObj.properties.mode, 'synthetic');
    assert.equal(approvalObj.properties.workflowId, approved.workflowId);
    const linkedPlans = await graph.follow(approvalObj.ref, 'plan');
    assert.deepEqual(linkedPlans.map(p => p.ref), [review.plan]);

    // 4. Append-only `execution_trace` records the governed approval event!
    const trace = await new ExecutionTrace(f.db, f.metadata).read(f.access, 'Eigos', { taskId: reviewed.id });
    assert(
      trace.events.some(
        e => e.kind === 'approval' && e.snapshot === review.snapshot && e.revision === review.revision,
      ),
      'Expected execution_trace approval event anchored to the approved task',
    );
  } finally {
    await f.close();
  }
});

test('P1-3: DidiRideWatch.trackSeries records geotemporal points from checkDidiRideWatch and RecordDidiDriverPosition and reads back via read_time_series', async () => {
  // 1. Verify DidiOperations.observe extracts driver coordinates from taxi_query_order payload.
  const adapterClient = new DidiOperations(
    {
      bindingId: 'binding-1',
      keyFile: '/unused',
      keySha256: 'a'.repeat(64),
      environment: 'mock',
    },
    false,
    async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { id: number; method: string };
      if (body.method === 'initialize') {
        return Response.json({
          jsonrpc: '2.0', id: body.id,
          result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'didi-mock', version: '1' } },
        });
      }
      if (body.method === 'tools/list') {
        return Response.json({
          jsonrpc: '2.0', id: body.id,
          result: { tools: [{ name: 'taxi_query_order', inputSchema: { type: 'object', properties: { order_id: { type: 'string' } } } }] },
        });
      }
      if (body.method.startsWith('notifications/')) return new Response(null, { status: 202 });
      return Response.json({
        jsonrpc: '2.0', id: body.id,
        result: {
          structuredContent: {
            orderId: 'ord-geo-1',
            statusCode: 1,
            driver: { name: '李师傅', carModel: '荣威Ei5', carPlate: '沪AD12345' },
            map: { distanceKm: 1.4, eta: 5, driverLat: 31.2304, driverLng: 121.4737, speed: 28.5 },
          },
        },
      });
    },
    undefined,
    false,
    async () => 'tok',
  );
  const observedFromAdapter = await adapterClient.observe('ord-geo-1', AbortSignal.timeout(5000));
  assert.equal(observedFromAdapter.position?.latitude, 31.2304);
  assert.equal(observedFromAdapter.position?.longitude, 121.4737);
  assert.equal(observedFromAdapter.position?.crs, 'GCJ-02');
  assert.equal(observedFromAdapter.position?.speed, 28.5);

  // 2. End-to-end live time_series_points write + read_time_series verification.
  const f = await fixture();
  try {
    const graph = new Objects(f.db, f.model, f.access);
    const services = ontologyServices(
      f.db, f.metadata, f.capabilities, f.capabilities.functions, f.capabilities.effects, f.capabilities.actions, 'Eigos',
    );
    const trip: ObjectRef = { type: 'EventTrip', id: 'p1-track-trip' };
    const order: ObjectRef = { type: 'DidiRideOrder', id: 'p1-track-order' };
    await graph.create(trip, {
      id: trip.id, name: 'P1 Track Trip', eventStart: at(45), eventEnd: at(105), callAt: at(-10),
      departAt: at(-5), arriveAt: at(25), waitMinutes: 5, entryMinutes: 10,
      state: 'dispatched', permit: null, scheduleId: null, sourceTaskId: null,
      eventIdentity: 'p1-track-ev', eventBindingId: 'p1-track-bind', sourceAuthority: digest(f.provider.source.bindingId),
      venueAddress: '上海人民广场', nextCheckAt: null,
    });
    await graph.create(order, {
      id: order.id, name: 'P1 Track Order', orderId: 'p1-track-order-001', status: 'created', state: 'created',
      independentRead: false, evidence: 'synthetic', observedAt: at(0), contentDigest: 'a'.repeat(64),
      bindingId: f.provider.source.bindingId,
      commitmentState: 'confirmed', termsDigest: 'a'.repeat(64), receipts: [],
      originName: '上海虹桥站', destinationName: '上海人民广场', city: '上海',
    });
    await graph.link({ type: 'TripOrder', from: trip, to: order });

    const ts1 = new Date(Date.now() + 1_000).toISOString();
    const ts2 = new Date(Date.now() + 10_000).toISOString();
    f.provider.source.orders!.observe = async (orderId: string) => ({
      orderId,
      statusCode: 1,
      observedAt: ts1,
      contentDigest: digest(['track-poll-1']),
      driver: { name: '李师傅', carModel: '荣威Ei5', carPlate: '沪AD12345' },
      etaMinutes: 6,
      distanceKm: 1.8,
      position: { latitude: 31.2304, longitude: 121.4737, crs: 'GCJ-02' as const, observedAt: ts1, speed: 30 },
    });
    f.provider.source.orders!.driverPosition = async () => ({
      latitude: 31.235,
      longitude: 121.478,
      coordinateSystem: 'provider_unspecified' as const,
      observedAt: ts2,
    });

    const watchRef = await f.capabilities.actions.apply(
      f.access, f.model, 'StartDidiRideWatch', { order, expiresAt: at(30), notifyArrival: false }, 'p1-start-track-watch',
    );
    await f.db.query(
      `UPDATE ${f.db.schema}.tasks SET available_at=clock_timestamp()
       WHERE id=(SELECT task_id FROM ${f.db.schema}.scheduled_actions WHERE id=$1)`,
      [watchRef.id],
    );
    assert.equal(await f.worker.runOne('scheduled'), true);

    const afterPoll = await graph.read(watchRef);
    assert.deepEqual(afterPoll.properties.trackSeries, {
      sync: 'didi-ride-track',
      seriesId: watchRef.id,
      crs: 'GCJ-02',
    });
    assert.deepEqual(afterPoll.properties.etaSeries, {
      sync: 'didi-ride-eta',
      seriesId: watchRef.id,
      valueKind: 'numeric',
      unit: 'min',
    });

    // Also record an explicit driver-position observation via RecordDidiDriverPosition Action.
    await f.capabilities.actions.apply(
      f.access, f.model, 'RecordDidiDriverPosition', { watch: watchRef }, 'p1-record-driver-pos',
    );

    const trackRead = (await services.get('read_time_series')!.invoke(principal, {
      object: watchRef,
      property: 'trackSeries',
      spatialFilter: { op: 'withinDistanceMeters', crs: 'GCJ-02', lat: 31.232, lng: 121.476, meters: 2000 },
    })) as { points: Array<{ lat: number; lng: number; speed: number | null; crs: string }> };
    assert.equal(trackRead.points.length, 2);
    assert.equal(trackRead.points[0]!.lat, 31.2304);
    assert.equal(trackRead.points[0]!.lng, 121.4737);
    assert.equal(trackRead.points[0]!.speed, 30);
    assert.equal(trackRead.points[0]!.crs, 'GCJ-02');
    assert.equal(trackRead.points[1]!.lat, 31.235);
    assert.equal(trackRead.points[1]!.lng, 121.478);
    assert.equal(trackRead.points[1]!.crs, 'GCJ-02');
  } finally {
    await f.close();
  }
});

test('P1-4: provisionEigosAutomations idempotently provisions expanded SLA rules across all newly covered ProcessLogs in both non-sandbox and sandbox modes', async () => {
  // 1. Non-sandbox mode: provisions all 20 core rules cleanly (gating sandbox StripeLink cleanly).
  const prodFixture = await fixture(undefined, undefined, undefined, undefined, undefined, undefined, { sandbox: false });
  try {
    await initializeAutomation(prodFixture.db);
    const prodServices = ontologyServices(
      prodFixture.db, prodFixture.metadata, prodFixture.capabilities,
      prodFixture.capabilities.functions, prodFixture.capabilities.effects, prodFixture.capabilities.actions, 'Eigos',
    );
    const prodProvision = prodServices.get('provision_eigos_automations')!;
    const firstProd = (await prodProvision.invoke(principal, { includeSandbox: false, publishWorkflows: false })) as {
      rules: Array<{ id: string; name: string; revision: number }>;
    };
    assert.equal(firstProd.rules.length, 20);
    const secondProd = (await prodProvision.invoke(principal, { includeSandbox: false, publishWorkflows: false })) as {
      rules: Array<{ id: string; name: string; revision: number }>;
    };
    assert.deepEqual(secondProd.rules.map(r => r.id), firstProd.rules.map(r => r.id));
  } finally {
    await prodFixture.close();
  }

  // 2. Sandbox mode: provisions all 24 rules covering all 8 newly added ProcessLogs + fires live DidiRideWatch dwell alert.
  const f = await fixture(undefined, undefined, undefined, undefined, undefined, undefined, { sandbox: true });
  try {
    await initializeAutomation(f.db);
    const services = ontologyServices(
      f.db, f.metadata, f.capabilities, f.capabilities.functions, f.capabilities.effects, f.capabilities.actions, 'Eigos',
    );
    const provision = services.get('provision_eigos_automations')!;
    const first = (await provision.invoke(principal, { includeSandbox: true, publishWorkflows: false })) as {
      workflows: Array<{ id: string }>;
      rules: Array<{ id: string; name: string; revision: number }>;
    };
    assert.equal(first.rules.length, 24);

    const persistedBodies = (
      await f.db.query<{ body: { process?: { type: string; to?: string; dwellSeconds?: number } } }>(
        `SELECT body FROM ${f.db.schema}.object_rules WHERE owner=$1 AND ontology='Eigos'`,
        [principal.owner],
      )
    ).rows.map(row => row.body.process).filter((p): p is { type: string; to?: string; dwellSeconds?: number } => Boolean(p));

    const coveredProcessLogs = new Set(persistedBodies.map(p => p.type));
    for (const expectedLog of [
      'FliggyFlightBookingIssuanceStateLog',
      'FlightWatchStateLog',
      'DidiRideWatchStateLog',
      'EventRegistrationStateLog',
      'StripeLinkPaymentRequestStatusLog',
      'LuckinPickupOrderStateLog',
      'McDonaldsDeliveryOrderStateLog',
      'MerchantAgentBookingStateLog',
    ]) {
      assert(coveredProcessLogs.has(expectedLog), `Expected Automate SLA rule for ${expectedLog}`);
    }

    // Trigger live DidiRideWatchStateLog matching > 300s dwell alert end-to-end!
    const graph = new Objects(f.db, f.model, f.access);
    const watchRef: ObjectRef = { type: rideWatchType, id: digest(['sla-matching-watch']) };
    await graph.create(watchRef, {
      id: watchRef.id,
      name: 'SLA Matching Dwell Watch',
      state: 'matching',
      statusCode: 0,
      observedAt: at(0),
      contentDigest: digest(['matching-dwell']),
      driver: null,
      distanceKm: null,
      etaMinutes: null,
      reason: 'provider_status',
      expiresAt: at(30),
      nextCheckAt: at(1),
      arrivalAt: null,
      arrivalVersion: 0,
      arrival: null,
      scheduleId: watchRef.id,
      sourceAuthority: digest(['didi-sla-auth']),
      notifyArrival: false,
      failures: 0,
    });
    const tenMinAgo = new Date(Date.now() - 600_000).toISOString();
    await f.db.query(
      `UPDATE ${f.db.schema}.objects SET properties = jsonb_set(properties, '{recordedAt}', to_jsonb($1::text))
       WHERE owner=$2 AND type='DidiRideWatchStateLog'`,
      [tenMinAgo, principal.owner],
    );
    await f.db.query(`UPDATE ${f.db.schema}.object_rules SET last_scan=NULL WHERE owner=$1`, [principal.owner]);
    const automation = new Automation(f.db, f.metadata, f.capabilities.actions);
    while (await automation.scanProcessRules()) {
      // scan all due rules
    }
    await f.db.query(
      `UPDATE ${f.db.schema}.process_notifications SET available_at=now() WHERE owner=$1 AND state='pending'`,
      [principal.owner],
    );
    const notifier = new ProcessNotifications(f.db, f.metadata);
    while (await notifier.deliverOne()) {
      // deliver notifications
    }
    const alerts = await notifier.list(await Access.load(f.db, principal), { unread: true });
    assert(
      alerts.items.some(item => String(item.message).includes('滴滴打车匹配司机已超过 5 分钟')),
      'Expected DidiRideWatchStateLog matching dwell SLA notification',
    );

    // Repeat provisioning is 100% idempotent.
    const second = (await provision.invoke(principal, { includeSandbox: true, publishWorkflows: false })) as {
      workflows: Array<{ id: string }>;
      rules: Array<{ id: string; name: string; revision: number }>;
    };
    assert.deepEqual(second.workflows.map(w => w.id), first.workflows.map(w => w.id));
    assert.deepEqual(second.rules.map(r => r.id), first.rules.map(r => r.id));
  } finally {
    await f.close();
  }
});

test('P1-5: Zero 0-implementer Interfaces remain across Eigos Ontology and NetHotelStay / NetRideCommitment resolve and execute end-to-end', async () => {
  const model = new Ontology(businessDefinition);
  assert.equal(networkContract.version, '2');
  assert.equal(model.interfaces.size, 52);

  const orphans: string[] = [];
  for (const [ifaceName] of model.interfaces) {
    if (model.concreteTypes(ifaceName).length === 0) orphans.push(ifaceName);
  }
  assert.deepEqual(orphans, [], `Expected 0 orphan interfaces across all 52 Interfaces, found: ${orphans.join(', ')}`);

  assert.equal(model.implements('FliggyHotelBooking', 'NetHotelStay'), true);
  assert.equal(model.implements('FliggyHotelBooking', 'NetCommitment'), true);
  assert.equal(model.implements('DidiRideOrder', 'NetRideCommitment'), true);
  assert.equal(model.implements('DidiRideOrder', 'NetCommitment'), true);

  // Verify governance catches an orphan interface immediately.
  const withOrphan = structuredClone(businessDefinition);
  withOrphan.interfaceTypes.push({
    apiName: 'OrphanContract',
    description: 'Test orphan interface with zero implementers',
    properties: {},
    optionalProperties: [],
    links: {},
    actions: {},
    typeClasses: [{ kind: 'contract', name: 'provider_neutral' }],
  });
  const orphanViolations = checkOntologyGovernance(withOrphan, new Ontology(withOrphan));
  assert(orphanViolations.some(v => v.rule === 'no-orphan-interfaces' && v.resource === 'InterfaceType:OrphanContract'));

  // Live Actions.resolve + Actions.apply execution on NetHotelStay and NetRideCommitment!
  const f = await fixture();
  try {
    const hotelRef: ObjectRef = { type: 'FliggyHotelBooking', id: digest(['net-hotel-ref']) };
    const approval = { termsDigest: 'c'.repeat(64), approvedAt: at(0) };
    const contact = { name: '林女士', phone: 'relay-8801' };

    assert.deepEqual(
      f.capabilities.actions.resolve(f.access, f.model, {
        interface: { type: 'NetHotelStay', action: 'confirm', object: hotelRef },
        input: { commitment: hotelRef, approval, contact },
      }),
      { action: 'ConfirmFliggyHotelStay', input: { booking: hotelRef, approval, contact } },
    );
    assert.deepEqual(
      f.capabilities.actions.resolve(f.access, f.model, {
        interface: { type: 'NetHotelStay', action: 'cancel', object: hotelRef },
        input: { commitment: hotelRef, reason: 'Trip rescheduled' },
      }),
      { action: 'CancelFliggyHotelStay', input: { booking: hotelRef, reason: 'Trip rescheduled' } },
    );
    assert.deepEqual(
      f.capabilities.actions.resolve(f.access, f.model, {
        interface: { type: 'NetHotelStay', action: 'reconcile', object: hotelRef },
        input: { commitment: hotelRef },
      }),
      { action: 'RefreshFliggyHotelBooking', input: { booking: hotelRef } },
    );

    // Seed a live linked DidiRideOrder and execute NetRideCommitment.confirm -> reconcile -> cancel!
    const graph = new Objects(f.db, f.model, f.access);
    const tripRef: ObjectRef = { type: 'EventTrip', id: 'p1-net-ride-trip' };
    const orderRef: ObjectRef = { type: 'DidiRideOrder', id: 'p1-net-ride-order' };
    const rideTermsDigest = digest(['net-ride-terms-v2']);
    await graph.create(tripRef, {
      id: tripRef.id, name: 'NetRide Trip', eventStart: at(60), eventEnd: at(120), callAt: at(-5),
      departAt: at(0), arriveAt: at(30), waitMinutes: 5, entryMinutes: 10,
      state: 'dispatched', permit: null, scheduleId: null, sourceTaskId: null,
      eventIdentity: 'net-ride-ev', eventBindingId: 'net-ride-bind', sourceAuthority: digest(f.provider.source.bindingId),
      venueAddress: '静安寺', nextCheckAt: null,
    });
    await graph.create(orderRef, {
      id: orderRef.id,
      name: 'NetRide Original Order',
      orderId: 'net-didi-ord-1',
      status: '司机已接单',
      state: 'reported',
      independentRead: true,
      evidence: 'synthetic',
      observedAt: at(-1),
      contentDigest: rideTermsDigest,
      bindingId: f.provider.source.bindingId,
      commitmentState: 'held',
      termsDigest: rideTermsDigest,
      receipts: [],
      originName: '上海虹桥站',
      destinationName: '静安嘉里中心',
      city: '上海',
      vehicleClass: '快车',
      estimatedAmountMinor: 6800,
      currency: 'CNY',
    });
    await graph.link({ type: 'TripOrder', from: tripRef, to: orderRef });

    const ops = f.provider.source.orders!;
    ops.query = async (orderId: string) => ({
      orderId,
      status: '司机已接单',
      state: 'reported',
      independentRead: true,
      evidence: 'synthetic',
      observedAt: at(0),
      contentDigest: rideTermsDigest,
    });
    ops.cancel = async (orderId: string, _reason, _signal, guard) => {
      await guard();
      return {
        order: {
          orderId,
          status: '订单已取消',
          state: 'reported',
          independentRead: true,
          evidence: 'synthetic',
          observedAt: at(1),
          contentDigest: digest(['net-ride-canceled']),
        },
        acknowledgementDigest: digest(['net-ride-cancel-ack']),
      };
    };

    // 1. Tampered termsDigest MUST be rejected by ConfirmDidiRideCommitment!
    const badConfirm = f.capabilities.actions.resolve(f.access, f.model, {
      interface: { type: 'NetRideCommitment', action: 'confirm', object: orderRef },
      input: { commitment: orderRef, approval: { termsDigest: '0'.repeat(64), approvedAt: at(0) }, contact },
    });
    assert.equal(badConfirm.action, 'ConfirmDidiRideCommitment');
    await assert.rejects(
      f.capabilities.actions.apply(f.access, f.model, badConfirm.action, badConfirm.input, 'net-ride-bad-confirm'),
      /termsDigest/,
    );

    // 2. Valid NetRideCommitment.confirm -> commitmentState='confirmed' + confirm receipt.
    const goodConfirm = f.capabilities.actions.resolve(f.access, f.model, {
      interface: { type: 'NetRideCommitment', action: 'confirm', object: orderRef },
      input: { commitment: orderRef, approval: { termsDigest: rideTermsDigest, approvedAt: at(0) }, contact },
    });
    await f.capabilities.actions.apply(f.access, f.model, goodConfirm.action, goodConfirm.input, 'net-ride-good-confirm');
    const confirmedRide = await graph.read(orderRef);
    assert.equal(confirmedRide.properties.commitmentState, 'confirmed');
    assert.equal((confirmedRide.properties.receipts as Array<{ step: string }>).length, 1);
    assert.equal((confirmedRide.properties.receipts as Array<{ step: string }>)[0]!.step, 'confirm');

    // 3. NetRideCommitment.reconcile resolves to RefreshDidiRideOrderStatus and preserves commitment metadata.
    const reconcileCall = f.capabilities.actions.resolve(f.access, f.model, {
      interface: { type: 'NetRideCommitment', action: 'reconcile', object: orderRef },
      input: { commitment: orderRef },
    });
    assert.equal(reconcileCall.action, 'RefreshDidiRideOrderStatus');
    await f.capabilities.actions.apply(f.access, f.model, reconcileCall.action, reconcileCall.input, 'net-ride-reconcile');
    assert.equal((await graph.read(orderRef)).properties.commitmentState, 'confirmed');

    // 4. NetRideCommitment.cancel resolves to CancelDidiRideCommitment -> commitmentState='canceled' + cancel receipt.
    const cancelCall = f.capabilities.actions.resolve(f.access, f.model, {
      interface: { type: 'NetRideCommitment', action: 'cancel', object: orderRef },
      input: { commitment: orderRef, reason: 'Flight delayed' },
    });
    assert.equal(cancelCall.action, 'CancelDidiRideCommitment');
    await f.capabilities.actions.apply(f.access, f.model, cancelCall.action, cancelCall.input, 'net-ride-cancel');
    const canceledRide = await graph.read(orderRef);
    assert.equal(canceledRide.properties.commitmentState, 'canceled');
    const receipts = canceledRide.properties.receipts as Array<{ step: string; merchantRef: string }>;
    assert.equal(receipts.length, 2);
    assert.equal(receipts[1]!.step, 'cancel');
    assert.equal(receipts[1]!.merchantRef, 'net-didi-ord-1');
  } finally {
    await f.close();
  }
});
