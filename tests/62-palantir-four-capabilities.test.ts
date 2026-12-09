import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { BUILDER_SERVICE_NAMES } from '../apps/gateway/mcp-consumer.js';
import { digest } from '../packages/core/identity.js';
import {
  localDeliveryCheckoutObservationLogType,
  localDeliveryCheckoutType,
} from '../packages/ontology/local-delivery-trade.js';
import { merchantAgentBookingLink, merchantAgentBookingType, merchantAgentType } from '../packages/ontology/merchant-agents.js';
import { Ontology } from '../packages/ontology/model.js';
import { tableReservationTerms } from '../packages/ontology/network-contract.js';
import { canonicalTermsDigest } from '../packages/ontology/network-federation.js';
import type { ObjectRef } from '../packages/ontology/schema.js';
import { businessDefinition } from '../packages/solutions/eigos/definition.js';
import { Access, setGrants } from '../packages/runtime/access.js';
import { Automation, initializeAutomation } from '../packages/runtime/automation.js';
import { analyzeMachinery, machineryAnalysisSchema } from '../packages/runtime/machinery-analysis.js';
import { MachineryExecution } from '../packages/runtime/machinery-execution.js';
import { Objects } from '../packages/runtime/objects.js';
import { ProcessNotifications } from '../packages/runtime/process-notifications.js';
import { ontologyServices } from '../packages/runtime/services.js';
import { assertOntologyGovernance, checkOntologyGovernance } from '../scripts/ontology-governance.js';
import { fixture, principal } from './fixture.js';

test('Pillar 1: EIGOS v61 publishes full Palantir TypeClasses across primitives, Objects, Properties, Interfaces, Actions & Functions with strict governance', () => {
  assert(Number(businessDefinition.version) >= 61);
  const model = new Ontology(businessDefinition);
  assertOntologyGovernance(businessDefinition, model);

  assert((businessDefinition.sharedProperties?.length ?? 0) >= 6);
  for (const sp of businessDefinition.sharedProperties ?? []) {
    assert((sp.typeClasses?.length ?? 0) > 0, `SharedProperty ${sp.apiName} missing typeClasses`);
  }
  for (const vt of businessDefinition.valueTypes ?? []) {
    assert((vt.typeClasses?.length ?? 0) > 0, `ValueType ${vt.apiName}@${vt.version} missing typeClasses`);
  }
  for (const st of businessDefinition.structTypes ?? []) {
    assert((st.typeClasses?.length ?? 0) > 0, `StructType ${st.apiName} missing typeClasses`);
  }
  for (const obj of businessDefinition.objectTypes) {
    const resolvedObj = model.object(obj.apiName);
    assert((obj.typeClasses?.length ?? 0) > 0, `ObjectType ${obj.apiName} missing typeClasses`);
    assert(
      resolvedObj.properties[obj.primaryKey]?.typeClasses?.some(tag => tag.kind === 'identity' && tag.name === 'primary_key'),
      `${obj.apiName}.${obj.primaryKey} missing identity:primary_key`,
    );
    assert(
      resolvedObj.properties[obj.titleProperty]?.typeClasses?.some(tag => tag.kind === 'hubble' && tag.name === 'title'),
      `${obj.apiName}.${obj.titleProperty} missing hubble:title`,
    );
  }
  for (const iface of businessDefinition.interfaceTypes) {
    assert((iface.typeClasses?.length ?? 0) > 0, `InterfaceType ${iface.apiName} missing typeClasses`);
  }
  const metricFns = businessDefinition.functionTypes.filter(fn =>
    fn.typeClasses?.some(tag => tag.kind === 'evaluation' && tag.name === 'scenario_metric'),
  );
  assert(metricFns.length >= 2, 'Expected Scenario evaluation metric FunctionTypes to carry evaluation:scenario_metric');
  const readbackActions = businessDefinition.actionTypes.filter(action =>
    action.typeClasses?.some(tag => tag.kind === 'observation' && tag.name === 'readback'),
  );
  assert(readbackActions.length >= 4, 'Expected readback ActionTypes to carry observation:readback');

  // Verify governance catches regressions immediately.
  const broken = structuredClone(businessDefinition);
  delete broken.sharedProperties![0]!.typeClasses;
  delete broken.objectTypes.find(t => t.apiName === 'TableCheckReservationStateLog')!.machinery!.metrics;
  for (const obj of broken.objectTypes) {
    for (const edge of obj.machinery?.transitions ?? []) {
      if (edge.execution) delete edge.execution.requires;
    }
  }
  const violations = checkOntologyGovernance(broken, new Ontology(broken));
  const rules = new Set(violations.map(v => v.rule));
  assert(rules.has('type-classes-required'));
  assert(rules.has('machinery-color-metrics-required'));
  assert(rules.has('machinery-cross-process-gates-required'));
});

test('Pillar 2: Machinery enforces cross-process & parallel requires gates and evaluates SLA dwellSeconds & green/amber/red color metrics', async () => {
  const f = await fixture();
  try {
    const graph = new Objects(f.db, f.model, f.access);
    const machinery = new MachineryExecution(f.db, f.capabilities.actions);

    // 1. Cross-object requires gate: MerchantAgentBooking.HoldMerchantAgentBooking requires MerchantAgent in 'verified'.
    const agentRef: ObjectRef = { type: merchantAgentType, id: 'agent-gate-1' };
    const bookingRef: ObjectRef = { type: merchantAgentBookingType, id: digest(['booking-gate-1']) };
    const terms = {
      restaurant: '外滩十九号餐厅',
      city: '上海',
      branch: '外滩店',
      date: '2028-06-12',
      time: '19:00',
      partySize: 6,
      seating: 'hall' as const,
    };
    const nowIso = new Date().toISOString();

    await graph.create(agentRef, {
      id: agentRef.id,
      name: 'Bund19Agent',
      agentCardUrl: 'https://agent.bund19.example/.well-known/agent.json',
      a2aEndpoint: 'https://agent.bund19.example/a2a',
      jwksUri: 'https://agent.bund19.example/.well-known/jwks.json',
      contractId: 'EigosNetworkContract',
      contractVersion: '1',
      contractDigest: 'a'.repeat(64),
      supportedInterfaces: ['TableReservation'],
      status: 'pending_verification',
      routable: false,
      verifiedSteps: [],
    });
    await graph.create(bookingRef, {
      id: bookingRef.id,
      name: terms.restaurant,
      merchantAgentId: agentRef.id,
      merchantAgentUrl: 'https://agent.bund19.example/a2a',
      state: 'offered',
      termsDigest: canonicalTermsDigest(terms),
      expiresAt: new Date(Date.now() + 1_800_000).toISOString(),
      receipts: [],
      ...terms,
    });
    await graph.link({ type: merchantAgentBookingLink, from: agentRef, to: bookingRef });

    const blockedActions = await machinery.nextActions(f.model, f.access, { object: bookingRef });
    const holdBlocked = blockedActions.items.find(item => item.action === 'HoldMerchantAgentBooking');
    assert.ok(holdBlocked, 'Expected HoldMerchantAgentBooking in machinery_next_actions');
    assert.equal(holdBlocked.status, 'blocked');

    await assert.rejects(
      f.capabilities.actions.apply(f.access, f.model, 'HoldMerchantAgentBooking', { booking: bookingRef }, 'blocked-hold'),
      /The published Machinery transition is not available/,
    );

    // Transition MerchantAgent -> 'verified': HoldMerchantAgentBooking immediately becomes ready!
    const currentAgent = await graph.read(agentRef);
    await graph.edit(agentRef, currentAgent.revision, { status: 'verified', routable: true, lastVerifiedAt: nowIso });
    const readyActions = await machinery.nextActions(f.model, f.access, { object: bookingRef });
    const holdReady = readyActions.items.find(item => item.action === 'HoldMerchantAgentBooking');
    assert.equal(holdReady?.status, 'ready');

    // 2. Same-object parallel process requires gate on LocalDeliveryCheckoutObservationLog.
    const checkoutRef: ObjectRef = { type: localDeliveryCheckoutType, id: digest(['checkout-parallel-gate']) };
    await graph.create(checkoutRef, {
      id: checkoutRef.id,
      name: '淘宝闪购即时结账单',
      provider: 'TaobaoInstantDelivery',
      channel: 'taobao_meal',
      state: 'declined',
      observation: 'watching',
      bindingId: 'b'.repeat(64),
      observedAt: nowIso,
      evidence: 'provider_mock',
      sourceTaskId: null,
      scope: { channel: 'taobao_meal', merchantId: '10001' },
      addressDigest: 'c'.repeat(64),
      version: 'd'.repeat(64),
      quoteRef: randomUUID(),
      expiresAt: new Date(Date.now() + 900_000).toISOString(),
      maxAmountMinor: 5000,
      totalMinor: 4200,
      currency: 'CNY',
      items: [{ lineId: 'line-1', name: '冰博克拿铁', specification: '大杯', quantity: 1, unitPriceMinor: 4200, lineTotalMinor: 4200 }],
      fees: [],
      discountMinor: null,
      deliveryTime: '30分钟送达',
      requiresDeliveryChoice: false,
      windows: [],
      orderIds: [],
      supplierOrders: [],
    });
    const parallelBlocked = await machinery.nextActions(f.model, f.access, {
      object: checkoutRef,
      process: localDeliveryCheckoutObservationLogType,
    });
    assert.equal(parallelBlocked.items.find(item => item.action === 'StopLocalDeliveryOrderObservation')?.status, 'blocked');

    const checkoutRow = await graph.read(checkoutRef);
    await graph.edit(checkoutRef, checkoutRow.revision, { state: 'payment_handoff' });
    const parallelReady = await machinery.nextActions(f.model, f.access, {
      object: checkoutRef,
      process: localDeliveryCheckoutObservationLogType,
    });
    assert.equal(parallelReady.items.find(item => item.action === 'StopLocalDeliveryOrderObservation')?.status, 'ready');

    // 3. Conditional color metrics (green -> amber -> red) & SLA dwellSeconds in machinery_analysis.
    // Walk conforming transitions (null -> offered -> held -> confirmed) so conformance=conforming!
    const makeTableCheck = async (idx: number, state: 'offered' | 'held' | 'confirmed', partySize: number) => {
      const ref: ObjectRef = { type: 'TableCheckReservation', id: digest(['tc-color', String(idx)]) };
      await graph.create(ref, {
        id: ref.id,
        name: `TableCheck 订座 #${idx}`,
        shopId: 'shanghai-bistro',
        binding: digest(['tc-binding', String(idx)]),
        restaurant: '上海小馆',
        city: '上海',
        date: '2028-06-15',
        time: '19:30',
        startsAt: '2028-06-15T19:30:00+08:00',
        expiresAt: new Date(Date.now() + 1_800_000).toISOString(),
        partySize,
        seating: 'hall',
        state: 'offered',
        termsDigest: digest(['tc-terms', String(idx)]),
        receipts: [],
      });
      if (state === 'held' || state === 'confirmed') {
        const offeredRow = await graph.read(ref);
        await graph.edit(ref, offeredRow.revision, { state: 'held' });
      }
      if (state === 'confirmed') {
        const heldRow = await graph.read(ref);
        await graph.edit(ref, heldRow.revision, { state: 'confirmed' });
      }
    };
    // Node metric sums partySize of conforming cases currently in each state:
    // offered: 4 (<8 -> green), held: 12 (>=8 -> amber), confirmed: 12+12=24 (>=20 -> red)
    await makeTableCheck(1, 'offered', 4);
    await makeTableCheck(2, 'held', 12);
    await makeTableCheck(3, 'confirmed', 12);
    await makeTableCheck(4, 'confirmed', 12);

    const windowFrom = new Date(Date.now() - 3_600_000).toISOString();
    const windowTo = new Date(Date.now() + 3_600_000).toISOString();
    const analysis = await analyzeMachinery(
      f.db,
      f.access,
      f.model,
      machineryAnalysisSchema.parse({
        type: 'TableCheckReservationStateLog',
        from: windowFrom,
        to: windowTo,
      }),
    );

    const heldState = analysis.states.find(s => s.name === 'held');
    assert.equal(heldState?.dwellSeconds, 600);
    assert.ok(analysis.metrics?.node, 'Expected node metric summary in machinery_analysis');
    assert.ok(analysis.metrics?.edge, 'Expected edge metric summary in machinery_analysis');

    const nodeValues = analysis.metrics!.node!.values as Array<{ state: string; value: number; color?: string }>;
    assert.equal(nodeValues.find(v => v.state === 'offered')?.color, 'green');
    assert.equal(nodeValues.find(v => v.state === 'held')?.color, 'amber');
    assert.equal(nodeValues.find(v => v.state === 'confirmed')?.color, 'red');

    const edgeValues = analysis.metrics!.edge!.values as Array<{ from: string | null; to: string | null; value: number; color?: string }>;
    assert.equal(edgeValues.find(v => v.from === 'offered' && v.to === 'held')?.color, 'amber');
    assert.equal(edgeValues.find(v => v.from === 'held' && v.to === 'confirmed')?.color, 'green');
  } finally {
    await f.close();
  }
});

test('Pillar 3: provision_scenario_evaluations runs multi-variant offline trials and side-by-side Scenario comparison metrics', async () => {
  assert(BUILDER_SERVICE_NAMES.has('provision_scenario_evaluations'));
  const f = await fixture();
  try {
    const services = ontologyServices(
      f.db,
      f.metadata,
      f.capabilities,
      f.capabilities.functions,
      f.capabilities.effects,
      f.capabilities.actions,
      'Eigos',
    );
    const provision = services.get('provision_scenario_evaluations');
    assert.ok(provision, 'Expected provision_scenario_evaluations service to be registered');

    const result = (await provision.invoke(principal, {
      requestId: 'eval-e2e-run-1',
      namespace: 'exec-travel',
      runNow: true,
    })) as {
      scenarios: Array<{ id: string; name: string; revision: number }>;
      suite: { id: string; revision: number; name: string };
      comparison: {
        baseline: {
          metrics: Record<string, unknown>;
          aggregates: Array<{ items: Array<{ metrics: Record<string, number | null> }> }>;
        };
        scenarios: Array<{
          id: string;
          name: string;
          metrics: Record<string, unknown>;
          aggregates: Array<{ items: Array<{ metrics: Record<string, number | null> }> }>;
        }>;
      };
      suiteRun: {
        mode: string;
        cases: Array<{
          name: string;
          variants: Array<{ name: string; status: string; metrics?: Record<string, unknown> }>;
        }>;
        summary: Array<{ name: string; completed: number; rejected: number }>;
      };
    };

    assert.equal(result.scenarios.length, 3);
    assert.equal(result.comparison.baseline.metrics.valid, true);
    assert.equal(result.comparison.baseline.metrics.activityCount, 3);
    assert.equal(result.comparison.baseline.metrics.minGapMinutes, 15);
    assert.equal(result.comparison.baseline.metrics.riskTier, 'tight');

    const [compact, safeBuffer, debrief] = result.comparison.scenarios;
    assert.equal(compact!.metrics.valid, true);
    assert.equal(compact!.metrics.minGapMinutes, 5);
    assert.equal(compact!.metrics.makespanMinutes, 335);
    assert.equal(compact!.metrics.riskTier, 'tight');

    assert.equal(safeBuffer!.metrics.valid, true);
    assert.equal(safeBuffer!.metrics.minGapMinutes, 25);
    assert.equal(safeBuffer!.metrics.makespanMinutes, 390);
    assert.equal(safeBuffer!.metrics.riskTier, 'optimal');

    assert.equal(debrief!.metrics.valid, true);
    assert.equal(debrief!.metrics.activityCount, 4);
    assert.equal(debrief!.aggregates[0]!.items[0]!.metrics.scheduledActivities, 4);
    assert(Number(debrief!.metrics.utilizationRatio) > Number(result.comparison.baseline.metrics.utilizationRatio));

    assert.equal(result.suiteRun.mode, 'offline');
    assert.equal(result.suiteRun.cases.length, 2);
    for (const summaryItem of result.suiteRun.summary) {
      assert.equal(summaryItem.completed, 2, `Variant ${summaryItem.name} should pass both pinned cases`);
      assert.equal(summaryItem.rejected, 0);
    }

    // Re-running with the same namespace is idempotent on scenario and suite IDs.
    const second = (await provision.invoke(principal, {
      requestId: 'eval-e2e-run-1',
      namespace: 'exec-travel',
      runNow: false,
    })) as {
      scenarios: Array<{ id: string }>;
      suite: { id: string; revision: number };
    };
    assert.deepEqual(
      second.scenarios.map(s => s.id),
      result.scenarios.map(s => s.id),
    );
    assert.equal(second.suite.id, result.suite.id);
    assert.equal(second.suite.revision, result.suite.revision + 1);

    // Direct invocation of evaluateTripBufferMetrics on an EventTrip.
    const graph = new Objects(f.db, f.model, f.access);
    const planRef: ObjectRef = { type: 'SchedulePlan', id: result.comparison.scenarios[0] ? digest(['trip-buffer-plan']) : 'plan-1' };
    await graph.create(planRef, {
      id: planRef.id,
      name: '参会专车缓冲评估计划',
      start: new Date(Date.now() + 3_600_000).toISOString(),
      end: new Date(Date.now() + 18_000_000).toISOString(),
      timeZone: 'Asia/Shanghai',
      durationMinutes: 60,
      state: 'confirmed',
    });
    const routeRef: ObjectRef = { type: 'DidiDrivingEstimate', id: digest(['trip-buffer-route']) };
    const nowMs = Date.now();
    await graph.create(routeRef, {
      id: routeRef.id,
      name: '静安嘉里中心 -> 世博中心',
      distanceMeters: 11_200,
      durationSeconds: 1500, // 25 min
      bindingId: digest(['route-binding']),
      authorityId: digest(['route-auth']),
      receiptDigest: digest(['route-receipt']),
      observedAt: new Date(nowMs - 30_000).toISOString(),
      expiresAt: new Date(nowMs + 900_000).toISOString(),
      evidence: 'provider_mock',
    });
    const eventStartMs = nowMs + 7_200_000;
    const callAtMs = eventStartMs - 55 * 60_000; // 55 min before event: 25m drive + 8m wait -> 22m slack
    const tripRef: ObjectRef = { type: 'EventTrip', id: digest(['trip-buffer-1']) };
    await graph.create(tripRef, {
      id: tripRef.id,
      name: '前往世博中心主题峰会',
      state: 'authorized',
      callAt: new Date(callAtMs).toISOString(),
      departAt: new Date(callAtMs + 8 * 60_000).toISOString(),
      arriveAt: new Date(callAtMs + 33 * 60_000).toISOString(),
      eventStart: new Date(eventStartMs).toISOString(),
      eventEnd: new Date(eventStartMs + 3_600_000).toISOString(),
      venueAddress: '世博大道1500号',
      eventIdentity: 'evt-expo-1',
      eventBindingId: digest(['evt-bind']),
      sourceAuthority: digest(['route-auth']),
      waitMinutes: 8,
      entryMinutes: 12,
      permit: null,
      scheduleId: randomUUID(),
      sourceTaskId: randomUUID(),
      nextCheckAt: null,
    });
    await graph.linkBatch([
      { type: 'TripPlan', from: tripRef, to: planRef },
      { type: 'TripTravel', from: tripRef, to: routeRef },
    ]);

    const tripMetrics = (await f.capabilities.functions.invoke(
      f.model,
      'evaluateTripBufferMetrics',
      { trip: tripRef },
      { principal, objects: graph, signal: AbortSignal.timeout(5000) },
    )) as {
      travelMinutes: number;
      totalLeadMinutes: number;
      arrivalSlackMinutes: number;
      routeFresh: boolean;
      planConfirmed: boolean;
      riskScore: number;
    };
    assert.equal(tripMetrics.travelMinutes, 25);
    assert.equal(tripMetrics.totalLeadMinutes, 45);
    assert.equal(tripMetrics.arrivalSlackMinutes, 22);
    assert.equal(tripMetrics.routeFresh, true);
    assert.equal(tripMetrics.planConfirmed, true);
    assert.equal(tripMetrics.riskScore, 20);
  } finally {
    await f.close();
  }
});

test('Pillar 4: provision_eigos_automations configures Workflows & Monitoring Rules and executes dwell Actions, notifications & published workflows', async () => {
  assert(BUILDER_SERVICE_NAMES.has('provision_eigos_automations'));
  const f = await fixture(undefined, undefined, undefined, undefined, undefined, undefined, { sandbox: true });
  try {
    await initializeAutomation(f.db);
    // Grant manage_definition so workflow publication onto target ObjectTypes is exercised too.
    await f.db.query(
      `INSERT INTO ${f.db.schema}.resource_grants(subject,resource,permission)
       VALUES($1,'Eigos','manage_definition') ON CONFLICT DO NOTHING`,
      [principal.owner],
    );
    const services = ontologyServices(
      f.db,
      f.metadata,
      f.capabilities,
      f.capabilities.functions,
      f.capabilities.effects,
      f.capabilities.actions,
      'Eigos',
    );
    const provision = services.get('provision_eigos_automations');
    assert.ok(provision, 'Expected provision_eigos_automations service to be registered');

    const provisioned = (await provision.invoke(principal, {
      includeSandbox: true,
      publishWorkflows: true,
    })) as {
      workflows: Array<{ id: string; name: string; revision: number; published: boolean; targetType: string | null }>;
      rules: Array<{ id: string; name: string; revision: number }>;
    };

    assert.equal(provisioned.workflows.length, 4);
    assert.equal(provisioned.workflows.filter(wf => wf.published).length, 3);
    assert.equal(provisioned.rules.length, 24); // 20 core EIGOS rules + 4 sandbox rules (2 syntheticPartnerRide + 2 StripeLink)

    const access = await Access.load(f.db, principal);
    const graph = new Objects(f.db, f.model, access);
    const automation = new Automation(f.db, f.metadata, f.capabilities.actions);

    const tableCheckTermsDigest = (fields: {
      restaurant: string;
      city: string;
      date: string;
      time: string;
      partySize: number;
      seating: 'hall' | 'private_room';
      shopId: string;
      startsAt: string;
      binding: string;
    }) =>
      digest([
        tableReservationTerms.parse({
          restaurant: fields.restaurant,
          city: fields.city,
          date: fields.date,
          time: fields.time,
          partySize: fields.partySize,
          seating: fields.seating,
        }),
        fields.shopId,
        fields.startsAt,
        fields.binding,
      ]);

    // 1. Trigger Process dwell -> Action rule: TableCheckReservation 'held' > 600s -> 'expired'.
    const heldReservation: ObjectRef = { type: 'TableCheckReservation', id: digest(['auto-tc-held']) };
    const heldFields = {
      restaurant: '外滩法餐厅',
      city: '上海',
      date: '2028-06-20',
      time: '19:00',
      partySize: 2,
      seating: 'hall' as const,
      shopId: 'bund-brasserie',
      startsAt: '2028-06-20T19:00:00+08:00',
      binding: digest(['auto-tc-binding-1']),
    };
    await graph.create(heldReservation, {
      id: heldReservation.id,
      name: '超时留座测试单',
      ...heldFields,
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
      holdExpiresAt: new Date(Date.now() - 60_000).toISOString(),
      state: 'held',
      termsDigest: tableCheckTermsDigest(heldFields),
      receipts: [],
    });
    // Backdate the recorded transition timestamp past the 600s dwell threshold.
    const pastIso = new Date(Date.now() - 900_000).toISOString();
    await f.db.query(
      `UPDATE ${f.db.schema}.objects
       SET properties = jsonb_set(properties, '{recordedAt}', to_jsonb($1::text))
       WHERE owner=$2 AND type='TableCheckReservationStateLog'`,
      [pastIso, principal.owner],
    );
    await f.db.query(`UPDATE ${f.db.schema}.object_rules SET last_scan=NULL WHERE owner=$1`, [principal.owner]);
    while (await automation.scanProcessRules()) {
      // scan all due process rules
    }
    await f.db.query(`UPDATE ${f.db.schema}.workflow_runs SET available_at=now() WHERE owner=$1 AND state='pending'`, [principal.owner]);
    while (await automation.runOne()) {
      // execute due runs
    }
    assert.equal((await graph.read(heldReservation)).properties.state, 'expired');

    // 2. Trigger Process dwell -> Notification rule: FliggyHotelBooking 'pending_confirmation' > 3600s.
    const pendingHotel: ObjectRef = { type: 'FliggyHotelBooking', id: digest(['auto-hotel-pending']) };
    await graph.create(pendingHotel, {
      id: pendingHotel.id,
      name: '杭州西湖国宾馆待确认单',
      selection: {
        standardHotelId: '10001',
        checkIn: '2028-07-01',
        checkOut: '2028-07-02',
        itemId: '20001',
        ratePlanId: '30001',
        arrivalTime: '18:00',
        checkOutTime: '12:00',
        rooms: 1,
        adultsPerRoom: 2,
        profileId: 'prof-1',
      },
      outOrderId: '900001',
      merchantOrderId: '900002',
      merchantHotelId: '10001',
      totalRoomPrice: 188000,
      amountMinor: 188000,
      currency: 'CNY',
      cancellation: { cancel_policy_type: 1 },
      approvalDigest: digest(['hotel-approval-1']),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      observedAt: new Date().toISOString(),
      state: 'pending_confirmation',
      evidence: 'synthetic',
      independentRead: true,
      authority: digest(['hotel-authority-1']),
      profileDigest: digest(['profile-1']),
      commitmentState: 'held',
      termsDigest: digest(['hotel-approval-1']),
      receipts: [],
      hotelName: '杭州西湖国宾馆',
      city: '杭州',
      checkIn: '2028-07-01',
      checkOut: '2028-07-02',
      rooms: 1,
      guests: 2,
    });
    const twoHoursAgoIso = new Date(Date.now() - 7_500_000).toISOString();
    await f.db.query(
      `UPDATE ${f.db.schema}.objects
       SET properties = jsonb_set(properties, '{recordedAt}', to_jsonb($1::text))
       WHERE owner=$2 AND type='FliggyHotelBookingStateLog'`,
      [twoHoursAgoIso, principal.owner],
    );
    await f.db.query(`UPDATE ${f.db.schema}.object_rules SET last_scan=NULL WHERE owner=$1`, [principal.owner]);
    while (await automation.scanProcessRules()) {
      // scan all due process rules
    }
    await f.db.query(
      `UPDATE ${f.db.schema}.process_notifications SET available_at=now() WHERE owner=$1 AND state='pending'`,
      [principal.owner],
    );
    const notifier = new ProcessNotifications(f.db, f.metadata);
    while (await notifier.deliverOne()) {
      // deliver due process notifications
    }
    const notifications = await notifier.list(await Access.load(f.db, principal), { unread: true });
    assert(
      notifications.items.some(item => String(item.message).includes('酒店订单待商家确认已超过 1 小时')),
      'Expected unread process dwell notification for pending_confirmation FliggyHotelBooking',
    );

    // 3. Execute published workflow directly on an offered TableCheckReservation.
    const publishedList = await automation.listPublishedWorkflows(await Access.load(f.db, principal), f.model);
    const expirePublished = publishedList.items.find(item => item.targetType === 'TableCheckReservation');
    assert.ok(expirePublished, 'Expected published workflow for TableCheckReservation');

    const offeredReservation: ObjectRef = { type: 'TableCheckReservation', id: digest(['auto-tc-offered']) };
    const offeredFields = {
      restaurant: '外滩法餐厅',
      city: '上海',
      date: '2028-06-21',
      time: '20:00',
      partySize: 4,
      seating: 'hall' as const,
      shopId: 'bund-brasserie',
      startsAt: '2028-06-21T20:00:00+08:00',
      binding: digest(['auto-tc-binding-2']),
    };
    await graph.create(offeredReservation, {
      id: offeredReservation.id,
      name: '手动运行已发布释放流程测试单',
      ...offeredFields,
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
      state: 'offered',
      termsDigest: tableCheckTermsDigest(offeredFields),
      receipts: [],
    });
    await automation.runPublishedWorkflow(await Access.load(f.db, principal), f.model, {
      workflow: expirePublished.id,
      revision: expirePublished.revision,
      object: offeredReservation,
      requestId: randomUUID(),
    });
    assert.equal(await automation.runOne(), true);
    assert.equal((await graph.read(offeredReservation)).properties.state, 'expired');

    // 4. Re-provisioning is idempotent (same IDs, incremented revisions, no duplicate rows).
    const second = (await provision.invoke(principal, {
      includeSandbox: true,
      publishWorkflows: true,
    })) as {
      workflows: Array<{ id: string; revision: number }>;
      rules: Array<{ id: string; revision: number }>;
    };
    assert.deepEqual(
      second.workflows.map(w => w.id),
      provisioned.workflows.map(w => w.id),
    );
    assert.deepEqual(
      second.rules.map(r => r.id),
      provisioned.rules.map(r => r.id),
    );
  } finally {
    await setGrants(f.db, principal.owner, []);
    await f.close();
  }
});
