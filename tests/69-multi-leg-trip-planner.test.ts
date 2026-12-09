import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { eigosAgentCard } from '../apps/gateway/a2a-eigos.js';
import { createCapabilities } from '../packages/capabilities/index.js';
import {
  analyzeMultiLegTrip,
  buildMultiLegTripIcs,
  generateMultiLegTripHandoffs,
  simulateTripLegShift,
} from '../packages/capabilities/scheduling/multi-leg-trip.js';
import { Conflict, NotFound, digest } from '../packages/core/identity.js';
import { Ontology } from '../packages/ontology/model.js';
import {
  buildMultiLegTripHandoffsResultSchema,
  exportMultiLegTripIcsResultSchema,
  multiLegTripAccountResources,
  multiLegTripActions,
  multiLegTripFunctionNames,
  multiLegTripRecordSchema,
  multiLegTripStatusLogType,
  multiLegTripType,
  simulateMultiLegTripDelayResultSchema,
  validateMultiLegTripResultSchema,
  type CreateMultiLegTripInput,
  type TripLegInput,
} from '../packages/ontology/multi-leg-trip.js';
import { Access, businessGrants, syncAccountGrants } from '../packages/runtime/access.js';
import { Accounts, emailDigest } from '../packages/runtime/accounts.js';
import { discoverOntology, ontologyIndex } from '../packages/runtime/agent-catalogue.js';
import { Database } from '../packages/runtime/database.js';
import { Objects } from '../packages/runtime/objects.js';
import { assertOwnerIsolation, installOwnerIsolation } from '../packages/runtime/owner-isolation.js';
import { businessDefinition } from '../packages/solutions/eigos/definition.js';
import { syncMultiLegTripAccountGrants } from '../packages/solutions/eigos/installation.js';
import { grantVmRuntime } from '../packages/solutions/eigos/vm-role.js';
import { assertOntologyGovernance } from '../scripts/ontology-governance.js';
import { fixture, principal } from './fixture.js';

/** Realistic 3-day, 2-city trip: Tokyo -> Osaka -> Tokyo (2 flights, 2 hotels, 3 DiDi transfers, 1 confirmed Peer A2A dinner). */
function tokyoOsakaTokyoTripInput(id = 'trip-tokyo-osaka-3d'): CreateMultiLegTripInput {
  const peerDinnerDigest = digest({ session: 'coord-osaka-sushi-01', venue: 'Sushi Harasho', start: '2027-05-10T19:30:00+09:00' });
  const legs: TripLegInput[] = [
    {
      legId: 'flight-1',
      kind: 'flight',
      title: 'ANA NH985 Tokyo HND -> Osaka ITM',
      city: 'Osaka',
      originCity: 'Tokyo',
      destinationCity: 'Osaka',
      startAt: '2027-05-10T16:00:00+09:00',
      endAt: '2027-05-10T17:15:00+09:00',
      minBufferAfterMinutes: 45,
      bookingStatus: 'booked',
      externalRef: {
        provider: 'Fliggy',
        flightNumber: 'NH985',
        departureAirport: 'HND',
        arrivalAirport: 'ITM',
        bookingReference: 'ANA-NH985-2027',
      },
    },
    {
      legId: 'transfer-1',
      kind: 'transfer',
      title: 'DiDi Transfer ITM Airport -> Conrad Osaka',
      city: 'Osaka',
      originCity: 'Osaka',
      destinationCity: 'Osaka',
      startAt: '2027-05-10T18:00:00+09:00',
      endAt: '2027-05-10T18:45:00+09:00',
      minBufferAfterMinutes: 15,
      bookingStatus: 'handoff_ready',
      externalRef: {
        provider: 'Didi',
        originPlace: 'Osaka Itami Airport Terminal',
        destinationPlace: 'Conrad Osaka Nakanoshima',
      },
    },
    {
      legId: 'hotel-osaka',
      kind: 'hotel',
      title: 'Conrad Osaka (1 night)',
      city: 'Osaka',
      startAt: '2027-05-10T15:00:00+09:00',
      endAt: '2027-05-11T11:00:00+09:00',
      bookingStatus: 'planned',
      externalRef: {
        provider: 'Fliggy',
        hotelName: 'Conrad Osaka',
        address: '3-2-4 Nakanoshima, Kita-ku, Osaka',
        latestCheckInAt: '2027-05-10T20:30:00+09:00',
      },
    },
    {
      legId: 'dinner-osaka-a2a',
      kind: 'dinner',
      title: 'Peer A2A Omakase Dinner at Sushi Harasho',
      city: 'Osaka',
      startAt: '2027-05-10T19:30:00+09:00',
      endAt: '2027-05-10T21:30:00+09:00',
      minBufferAfterMinutes: 15,
      bookingStatus: 'booked',
      externalRef: {
        provider: 'PeerA2A',
        venueName: 'Sushi Harasho',
        address: 'Uehonmachi, Tennoji-ku, Osaka',
        coordinationSessionId: 'coord-osaka-sushi-01',
        termsDigest: peerDinnerDigest,
      },
    },
    {
      legId: 'transfer-2',
      kind: 'transfer',
      title: 'DiDi Transfer Conrad Osaka -> ITM Airport',
      city: 'Osaka',
      originCity: 'Osaka',
      destinationCity: 'Osaka',
      startAt: '2027-05-11T11:30:00+09:00',
      endAt: '2027-05-11T12:15:00+09:00',
      minBufferAfterMinutes: 15,
      bookingStatus: 'planned',
      externalRef: {
        provider: 'Didi',
        originPlace: 'Conrad Osaka',
        destinationPlace: 'Osaka Itami Airport',
      },
    },
    {
      legId: 'flight-2',
      kind: 'flight',
      title: 'JAL JL118 Osaka ITM -> Tokyo HND',
      city: 'Tokyo',
      originCity: 'Osaka',
      destinationCity: 'Tokyo',
      startAt: '2027-05-11T13:30:00+09:00',
      endAt: '2027-05-11T14:45:00+09:00',
      minBufferAfterMinutes: 45,
      bookingStatus: 'planned',
      externalRef: {
        provider: 'Fliggy',
        flightNumber: 'JL118',
        departureAirport: 'ITM',
        arrivalAirport: 'HND',
      },
    },
    {
      legId: 'transfer-3',
      kind: 'transfer',
      title: 'DiDi Transfer Haneda Airport -> Park Hyatt Tokyo',
      city: 'Tokyo',
      originCity: 'Tokyo',
      destinationCity: 'Tokyo',
      startAt: '2027-05-11T15:30:00+09:00',
      endAt: '2027-05-11T16:15:00+09:00',
      minBufferAfterMinutes: 15,
      bookingStatus: 'handoff_ready',
      externalRef: {
        provider: 'Didi',
        originPlace: 'Tokyo Haneda Airport Terminal 1',
        destinationPlace: 'Park Hyatt Tokyo Shinjuku',
      },
    },
    {
      legId: 'hotel-tokyo',
      kind: 'hotel',
      title: 'Park Hyatt Tokyo (1 night)',
      city: 'Tokyo',
      startAt: '2027-05-11T15:00:00+09:00',
      endAt: '2027-05-12T11:00:00+09:00',
      bookingStatus: 'planned',
      externalRef: {
        provider: 'Fliggy',
        hotelName: 'Park Hyatt Tokyo',
        address: '3-7-1-2 Nishi-Shinjuku, Shinjuku-ku, Tokyo',
        latestCheckInAt: '2027-05-11T22:00:00+09:00',
      },
    },
  ];

  return {
    id,
    title: 'Tokyo -> Osaka -> Tokyo 3-Day Executive Trip',
    homeTimeZone: 'Asia/Tokyo',
    startDate: '2027-05-10',
    endDate: '2027-05-12',
    status: 'active',
    legs,
  };
}

test('3-day 2-city MultiLegTrip creation, daytime activity inside hotel stay, Route 1 handoffs, and cancellation', async () => {
  const model = new Ontology(businessDefinition);
  assertOntologyGovernance(businessDefinition, model);

  const f = await fixture();
  try {
    const graph = new Objects(f.db, f.model, f.access);
    const input = tokyoOsakaTokyoTripInput();
    const tripRef = await f.capabilities.actions.apply(
      f.access,
      f.model,
      multiLegTripActions.create,
      input,
      'create-tokyo-osaka-trip',
    );
    assert.deepEqual(tripRef, { type: multiLegTripType, id: input.id });

    const stored = await graph.read(tripRef);
    const trip = multiLegTripRecordSchema.parse(stored.properties);
    assert.equal(trip.status, 'active');
    assert.equal(trip.legs.length, 8);
    assert.deepEqual(trip.warnings, []);

    // Validate through Ontology Function
    const validated = validateMultiLegTripResultSchema.parse(
      await f.capabilities.functions.invoke(
        f.model,
        multiLegTripFunctionNames.validate,
        { trip: tripRef },
        { principal, objects: graph, signal: AbortSignal.timeout(5000) },
      ),
    );
    assert.equal(validated.valid, true);
    assert.equal(validated.errorCount, 0);
    assert.equal(validated.warningCount, 0);
    assert.equal(validated.activeLegCount, 8);
    assert.deepEqual(validated.citiesVisited, ['Tokyo', 'Osaka']);

    // Upsert a daytime morning activity inside hotel-osaka stay span — must produce ZERO overlap warnings!
    await f.capabilities.actions.apply(
      f.access,
      f.model,
      multiLegTripActions.upsertLeg,
      {
        trip: tripRef,
        revision: stored.revision,
        leg: {
          legId: 'activity-osaka-morning',
          kind: 'activity',
          title: 'Client Coffee Meeting in Nakanoshima',
          city: 'Osaka',
          startAt: '2027-05-11T09:00:00+09:00',
          endAt: '2027-05-11T10:15:00+09:00',
          bookingStatus: 'booked',
        },
      },
      'upsert-morning-activity',
    );
    const afterUpsert = validateMultiLegTripResultSchema.parse(
      await f.capabilities.functions.invoke(
        f.model,
        multiLegTripFunctionNames.validate,
        { trip: tripRef },
        { principal, objects: graph, signal: AbortSignal.timeout(5000) },
      ),
    );
    assert.equal(afterUpsert.valid, true);
    assert.equal(afterUpsert.errorCount, 0);
    assert.equal(afterUpsert.activeLegCount, 9);

    // Build Route 1 handoffs: unbooked flight-2, 2 unbooked hotels, 3 DiDi transfers; confirmed booked flight-1 & Peer A2A dinner omitted by default
    const handoffs = buildMultiLegTripHandoffsResultSchema.parse(
      await f.capabilities.functions.invoke(
        f.model,
        multiLegTripFunctionNames.buildHandoffs,
        { trip: tripRef },
        { principal, objects: graph, signal: AbortSignal.timeout(5000) },
      ),
    );
    assert.equal(handoffs.flights.length, 1);
    assert.equal(handoffs.flights[0]!.legId, 'flight-2');
    assert.equal(handoffs.flights[0]!.handoff.kind, 'flyai_flight_search');
    if (handoffs.flights[0]!.handoff.kind === 'flyai_flight_search') {
      assert.equal(handoffs.flights[0]!.handoff.action, 'SearchFliggyFlights');
      assert.equal(handoffs.flights[0]!.handoff.params.origin, 'ITM');
      assert.equal(handoffs.flights[0]!.handoff.params.destination, 'HND');
      assert.equal(handoffs.flights[0]!.handoff.params.departureDate, '2027-05-11');
      assert.ok(handoffs.flights[0]!.handoff.searchUrl?.startsWith('https://www.fliggy.com/flight/?'));
    }

    assert.equal(handoffs.hotels.length, 2);
    assert.deepEqual(handoffs.hotels.map((h) => h.legId), ['hotel-osaka', 'hotel-tokyo']);
    if (handoffs.hotels[0]!.handoff.kind === 'flyai_hotel_search') {
      assert.equal(handoffs.hotels[0]!.handoff.action, 'SearchFliggyHotels');
      assert.equal(handoffs.hotels[0]!.handoff.params.checkIn, '2027-05-10');
      assert.equal(handoffs.hotels[0]!.handoff.params.nights, 1);
      assert.ok(handoffs.hotels[0]!.handoff.params.place.includes('Conrad Osaka'));
    }

    assert.equal(handoffs.transfers.length, 3);
    assert.deepEqual(handoffs.transfers.map((t) => t.legId), ['transfer-1', 'transfer-2', 'transfer-3']);
    if (handoffs.transfers[0]!.handoff.kind === 'didi_ride_estimate') {
      assert.equal(handoffs.transfers[0]!.handoff.action, 'EstimateRide');
      assert.equal(handoffs.transfers[0]!.handoff.params.city, 'Osaka');
      assert.equal(handoffs.transfers[0]!.handoff.params.origin, 'Osaka Itami Airport Terminal');
      assert.equal(handoffs.transfers[0]!.handoff.params.destination, 'Conrad Osaka Nakanoshima');
    }
    assert.equal(handoffs.dinners.length, 0);

    // includeBooked=true includes confirmed flight-1 and Peer A2A dinner handoff
    const allHandoffs = generateMultiLegTripHandoffs(
      multiLegTripRecordSchema.parse((await graph.read(tripRef)).properties),
      { includeBooked: true },
    );
    assert.equal(allHandoffs.flights.length, 2);
    assert.equal(allHandoffs.dinners.length, 1);
    if (allHandoffs.dinners[0]!.handoff.kind === 'restaurant_booking_handoff') {
      assert.equal(allHandoffs.dinners[0]!.handoff.params.coordinationSessionId, 'coord-osaka-sushi-01');
    }

    // Cancel trip and verify subsequent edits are rejected
    await f.capabilities.actions.apply(
      f.access,
      f.model,
      multiLegTripActions.cancel,
      { trip: tripRef, reason: 'Executive schedule changed' },
      'cancel-tokyo-osaka-trip',
    );
    const canceled = multiLegTripRecordSchema.parse((await graph.read(tripRef)).properties);
    assert.equal(canceled.status, 'canceled');

    await assert.rejects(
      f.capabilities.actions.apply(
        f.access,
        f.model,
        multiLegTripActions.upsertLeg,
        {
          trip: tripRef,
          leg: {
            legId: 'late-edit',
            kind: 'activity',
            title: 'Should fail on canceled trip',
            city: 'Tokyo',
            startAt: '2027-05-12T09:00:00+09:00',
            endAt: '2027-05-12T10:00:00+09:00',
          },
        },
        'upsert-on-canceled-trip',
      ),
      Conflict,
    );
  } finally {
    await f.close();
  }
});

test('timeline validator catches insufficient post-flight buffer, overlapping non-hotel legs, city discontinuity, and hotel gaps while allowing hotel-wrapped daytime events', () => {
  const analysis = analyzeMultiLegTrip({
    homeTimeZone: 'Asia/Tokyo',
    startDate: '2027-06-01',
    endDate: '2027-06-03',
    legs: [
      {
        legId: 'hotel-shanghai',
        kind: 'hotel',
        title: 'Waldorf Astoria Shanghai',
        city: 'Shanghai',
        startAt: '2027-06-01T15:00:00+09:00',
        endAt: '2027-06-02T11:00:00+09:00',
        minBufferAfterMinutes: 0,
        bookingStatus: 'booked',
      },
      {
        legId: 'flight-tokyo-shanghai',
        kind: 'flight',
        title: 'MU538 Tokyo HND -> Shanghai PVG',
        city: 'Shanghai',
        originCity: 'Tokyo',
        destinationCity: 'Shanghai',
        startAt: '2027-06-01T12:00:00+09:00',
        endAt: '2027-06-01T15:00:00+09:00',
        minBufferAfterMinutes: 45,
        bookingStatus: 'booked',
      },
      {
        // Only 20 min after flight arrival (< 45 min required!)
        legId: 'transfer-pvg-tight',
        kind: 'transfer',
        title: 'DiDi PVG Airport -> Bund',
        city: 'Shanghai',
        originCity: 'Shanghai',
        destinationCity: 'Shanghai',
        startAt: '2027-06-01T15:20:00+09:00',
        endAt: '2027-06-01T16:20:00+09:00',
        minBufferAfterMinutes: 15,
        bookingStatus: 'planned',
      },
      {
        // Overlaps with transfer-pvg-tight by 20 min! (Also inside hotel-shanghai span, which must NOT add hotel overlap)
        legId: 'dinner-shanghai-overlap',
        kind: 'dinner',
        title: 'Early Dinner at The Bund',
        city: 'Shanghai',
        startAt: '2027-06-01T16:00:00+09:00',
        endAt: '2027-06-01T18:00:00+09:00',
        minBufferAfterMinutes: 15,
        bookingStatus: 'planned',
      },
      {
        // City discontinuity: still in Shanghai, but next leg is in Tokyo with NO inter-city flight!
        legId: 'transfer-tokyo-discontinuous',
        kind: 'transfer',
        title: 'DiDi Ginza -> Shibuya',
        city: 'Tokyo',
        originCity: 'Tokyo',
        destinationCity: 'Tokyo',
        startAt: '2027-06-02T10:00:00+09:00',
        endAt: '2027-06-02T10:40:00+09:00',
        minBufferAfterMinutes: 15,
        bookingStatus: 'planned',
      },
    ],
  });

  assert.equal(analysis.valid, false);
  const codes = new Set(analysis.warnings.map((w) => w.code));
  assert.ok(codes.has('insufficient_post_flight_buffer'), `Expected insufficient_post_flight_buffer in ${[...codes]}`);
  assert.ok(codes.has('leg_overlap'), `Expected leg_overlap in ${[...codes]}`);
  assert.ok(codes.has('city_continuity_mismatch'), `Expected city_continuity_mismatch in ${[...codes]}`);
  // Night of 2027-06-02 has no hotel coverage
  assert.ok(codes.has('hotel_overnight_gap'), `Expected hotel_overnight_gap in ${[...codes]}`);

  // Confirm hotel-shanghai was NEVER flagged in any leg_overlap warning
  const overlapWarnings = analysis.warnings.filter((w) => w.code === 'leg_overlap');
  assert.equal(overlapWarnings.length, 1);
  assert.deepEqual(overlapWarnings[0]!.legIds, ['transfer-pvg-tight', 'dinner-shanghai-overlap']);

  // Also confirm a hotel in a mismatched city after arrival is caught as city_continuity_mismatch
  const wrongHotelCity = analyzeMultiLegTrip({
    homeTimeZone: 'Asia/Tokyo',
    startDate: '2027-06-01',
    endDate: '2027-06-02',
    legs: [
      {
        legId: 'f1',
        kind: 'flight',
        title: 'Flight Tokyo -> Shanghai',
        city: 'Shanghai',
        originCity: 'Tokyo',
        destinationCity: 'Shanghai',
        startAt: '2027-06-01T10:00:00+09:00',
        endAt: '2027-06-01T13:00:00+09:00',
        minBufferAfterMinutes: 45,
        bookingStatus: 'booked',
      },
      {
        legId: 'h-wrong',
        kind: 'hotel',
        title: 'Park Hyatt Tokyo',
        city: 'Tokyo',
        startAt: '2027-06-01T15:00:00+09:00',
        endAt: '2027-06-02T11:00:00+09:00',
        minBufferAfterMinutes: 0,
        bookingStatus: 'planned',
      },
    ],
  });
  assert.ok(
    wrongHotelCity.warnings.some((w) => w.code === 'city_continuity_mismatch' && w.legIds.includes('h-wrong')),
    'Expected city_continuity_mismatch when arriving in Shanghai but hotel is in Tokyo',
  );
});

test('cascading delay simulation (+120m flight delay), SHA-256 termsDigest binding, tampered digest rejection, atomic apply, and cancellation simulation', async () => {
  const f = await fixture();
  try {
    const graph = new Objects(f.db, f.model, f.access);
    const input = tokyoOsakaTokyoTripInput('trip-cascade-delay');
    const tripRef = await f.capabilities.actions.apply(
      f.access,
      f.model,
      multiLegTripActions.create,
      input,
      'create-cascade-trip',
    );
    const beforeObj = await graph.read(tripRef);
    const beforeTrip = multiLegTripRecordSchema.parse(beforeObj.properties);

    // Simulate Flight 1 delayed by +120 min (16:00-17:15 -> 18:00-19:15 +09:00)
    const simInput = {
      trip: tripRef,
      legId: 'flight-1',
      newStartAt: '2027-05-10T18:00:00+09:00',
      newEndAt: '2027-05-10T19:15:00+09:00',
      reason: 'NH985 delayed +120m due to typhoon ATC hold',
    };
    const sim1 = simulateMultiLegTripDelayResultSchema.parse(
      await f.capabilities.functions.invoke(
        f.model,
        multiLegTripFunctionNames.simulateDelay,
        simInput,
        { principal, objects: graph, signal: AbortSignal.timeout(5000) },
      ),
    );
    const sim2 = simulateMultiLegTripDelayResultSchema.parse(
      await f.capabilities.functions.invoke(
        f.model,
        multiLegTripFunctionNames.simulateDelay,
        simInput,
        { principal, objects: graph, signal: AbortSignal.timeout(5000) },
      ),
    );

    // Pure read-only simulation: deterministic SHA-256 termsDigest and zero DB mutation
    assert.match(sim1.proposal.termsDigest, /^[a-f0-9]{64}$/);
    assert.equal(sim1.proposal.termsDigest, sim2.proposal.termsDigest);
    assert.equal(sim1.proposal.deltaMinutes, 120);
    assert.equal((await graph.read(tripRef)).revision, beforeObj.revision);

    // Cascading impacts: airport transfer shifted, hotel late check-in notified, evening Peer A2A dinner rescheduled
    const remediationByLeg = new Map(sim1.proposal.remediations.map((r) => [r.legId, r]));
    assert.equal(remediationByLeg.get('transfer-1')?.action, 'shift_transfer');
    assert.equal(remediationByLeg.get('transfer-1')?.minutesShifted, 120);
    assert.equal(remediationByLeg.get('transfer-1')?.proposedStartAt, '2027-05-10T11:00:00.000Z'); // 20:00+09:00
    assert.equal(remediationByLeg.get('transfer-1')?.proposedEndAt, '2027-05-10T11:45:00.000Z'); // 20:45+09:00
    assert.equal(remediationByLeg.get('transfer-1')?.handoff?.kind, 'didi_ride_estimate');

    assert.equal(remediationByLeg.get('hotel-osaka')?.action, 'notify_hotel_late_checkin');
    assert.equal(remediationByLeg.get('hotel-osaka')?.estimatedArrivalAt, '2027-05-10T11:45:00.000Z'); // 20:45+09:00 > 20:30+09:00
    assert.equal(remediationByLeg.get('hotel-osaka')?.latestCheckInAt, '2027-05-10T11:30:00.000Z');

    assert.equal(remediationByLeg.get('dinner-osaka-a2a')?.action, 'reschedule_dinner');
    assert.equal(remediationByLeg.get('dinner-osaka-a2a')?.minutesShifted, 90);
    assert.equal(remediationByLeg.get('dinner-osaka-a2a')?.proposedStartAt, '2027-05-10T12:00:00.000Z'); // 21:00+09:00
    assert.equal(remediationByLeg.get('dinner-osaka-a2a')?.proposedEndAt, '2027-05-10T14:00:00.000Z'); // 23:00+09:00

    // Day 2 legs unaffected
    for (const unaffected of ['transfer-2', 'flight-2', 'transfer-3', 'hotel-tokyo']) {
      assert.equal(remediationByLeg.has(unaffected), false, `Expected ${unaffected} to remain unaffected`);
    }
    assert.equal(sim1.proposal.warningsAfter.filter((w) => w.severity === 'error').length, 0);

    // Tampered termsDigest MUST be rejected by ApplyTripReplanProposal
    const tamperedDigest = (sim1.proposal.termsDigest.startsWith('a') ? 'b' : 'a') + sim1.proposal.termsDigest.slice(1);
    await assert.rejects(
      f.capabilities.actions.apply(
        f.access,
        f.model,
        multiLegTripActions.applyReplanProposal,
        {
          ...simInput,
          revision: sim1.revision,
          termsDigest: tamperedDigest,
        },
        'apply-tampered-digest',
      ),
      /termsDigest|revision|Approve/i,
    );
    // Trip state and revision unchanged after tampered rejection
    assert.equal((await graph.read(tripRef)).revision, beforeObj.revision);

    // Applying with exact matching termsDigest updates all impacted legs atomically
    await f.capabilities.actions.apply(
      f.access,
      f.model,
      multiLegTripActions.applyReplanProposal,
      {
        ...simInput,
        revision: sim1.revision,
        termsDigest: sim1.proposal.termsDigest,
      },
      'apply-valid-digest',
    );
    const afterObj = await graph.read(tripRef);
    assert.equal(afterObj.revision, beforeObj.revision + 1);
    const afterTrip = multiLegTripRecordSchema.parse(afterObj.properties);
    assert.equal(afterTrip.status, 'active');
    assert.equal(afterTrip.replanProposals.length, 1);
    assert.equal(afterTrip.replanProposals[0]!.termsDigest, sim1.proposal.termsDigest);
    assert.equal(afterTrip.replanProposals[0]!.status, 'applied');
    assert.ok(afterTrip.replanProposals[0]!.appliedAt);

    const legsById = new Map(afterTrip.legs.map((l) => [l.legId, l]));
    assert.equal(legsById.get('flight-1')?.bookingStatus, 'delayed');
    assert.equal(legsById.get('flight-1')?.endAt, '2027-05-10T10:15:00.000Z');
    assert.equal(legsById.get('transfer-1')?.startAt, '2027-05-10T11:00:00.000Z');
    assert.equal(legsById.get('transfer-1')?.bookingStatus, 'handoff_ready');
    assert.equal(legsById.get('dinner-osaka-a2a')?.startAt, '2027-05-10T12:00:00.000Z');
    assert.equal(legsById.get('dinner-osaka-a2a')?.bookingStatus, 'planned');
    // Hotel stay dates preserved untouched
    assert.equal(legsById.get('hotel-osaka')?.startAt, beforeTrip.legs.find((l) => l.legId === 'hotel-osaka')!.startAt);
    assert.equal(legsById.get('hotel-osaka')?.endAt, beforeTrip.legs.find((l) => l.legId === 'hotel-osaka')!.endAt);

    // Also test pure flight cancellation simulation producing rebook_flight_handoff + downstream remediations
    const cancelProposal = simulateTripLegShift({
      trip: beforeTrip,
      legId: 'flight-1',
      canceled: true,
      reason: 'Airline canceled NH985',
    });
    assert.equal(cancelProposal.canceled, true);
    const cancelActions = new Set(cancelProposal.remediations.map((r) => r.action));
    assert.ok(cancelActions.has('rebook_flight_handoff'));
    assert.ok(cancelActions.has('shift_transfer'));
    assert.ok(cancelActions.has('notify_hotel_late_checkin'));
    assert.ok(cancelActions.has('reschedule_dinner'));
    const rebookRem = cancelProposal.remediations.find((r) => r.action === 'rebook_flight_handoff');
    assert.equal(rebookRem?.handoff?.kind, 'flyai_flight_search');
  } finally {
    await f.close();
  }
});

test('unified multi-event RFC 5545 .ics exporter produces valid VCALENDAR with CRLF, 75-octet folding, deterministic UIDs, and excludes canceled legs', async () => {
  const f = await fixture();
  try {
    const graph = new Objects(f.db, f.model, f.access);
    const input = tokyoOsakaTokyoTripInput('trip-ics-export');
    // Add one canceled leg (must be excluded from .ics) and one long multibyte title to test 75-octet folding
    input.legs.push(
      {
        legId: 'canceled-side-trip',
        kind: 'activity',
        title: 'Canceled Kyoto Side Excursion',
        city: 'Kyoto',
        startAt: '2027-05-11T08:00:00+09:00',
        endAt: '2027-05-11T09:00:00+09:00',
        bookingStatus: 'canceled',
      },
      {
        legId: 'activity-long-cjk',
        kind: 'activity',
        title: '大阪中之岛商务合作闭门交流会与全球供应链多城出行方案评审会议（无外部日历写入）',
        city: 'Osaka',
        startAt: '2027-05-11T09:00:00+09:00',
        endAt: '2027-05-11T10:15:00+09:00',
        bookingStatus: 'booked',
        externalRef: {
          venueName: '大阪中之岛国际会议中心主楼贵宾厅',
          address: '大阪府大阪市北区中之岛5-3-51',
        },
      },
    );

    const tripRef = await f.capabilities.actions.apply(
      f.access,
      f.model,
      multiLegTripActions.create,
      input,
      'create-ics-trip',
    );

    const fixedStamp = '2027-05-01T00:00:00.000Z';
    const export1 = exportMultiLegTripIcsResultSchema.parse(
      await f.capabilities.functions.invoke(
        f.model,
        multiLegTripFunctionNames.exportIcs,
        { trip: tripRef, generatedAt: fixedStamp },
        { principal, objects: graph, signal: AbortSignal.timeout(5000) },
      ),
    );
    const export2 = exportMultiLegTripIcsResultSchema.parse(
      await f.capabilities.functions.invoke(
        f.model,
        multiLegTripFunctionNames.exportIcs,
        { trip: tripRef, generatedAt: fixedStamp },
        { principal, objects: graph, signal: AbortSignal.timeout(5000) },
      ),
    );

    // Deterministic output & digest
    assert.equal(export1.contentDigest, export2.contentDigest);
    assert.equal(export1.icsContent, export2.icsContent);
    assert.equal(export1.eventCount, 9); // 8 base legs + 1 active CJK activity (canceled leg excluded!)
    assert.equal(export1.excludedCanceledCount, 1);

    const ics = export1.icsContent;
    assert.ok(ics.startsWith('BEGIN:VCALENDAR\r\n'));
    assert.ok(ics.endsWith('END:VCALENDAR\r\n'));
    // Strict CRLF everywhere (zero bare LF)
    assert.equal(ics.replace(/\r\n/g, '').includes('\n'), false, 'ICS must use CRLF exclusively');

    // RFC 5545 Section 3.1: every physical line <= 75 UTF-8 octets
    const physicalLines = ics.split('\r\n').slice(0, -1);
    for (const line of physicalLines) {
      assert.ok(
        Buffer.byteLength(line, 'utf8') <= 75,
        `ICS line exceeded 75 octets (${Buffer.byteLength(line, 'utf8')}): ${line}`,
      );
    }

    // Unfold logical lines and check VEVENT count, UIDs, TRANSP, and zero canceled leg leakage
    const unfolded = ics.replace(/\r\n /g, '');
    const eventMatches = unfolded.match(/BEGIN:VEVENT\r\n/g) ?? [];
    assert.equal(eventMatches.length, 9);
    assert.ok(unfolded.includes('UID:multileg-trip-ics-export-flight-1@eigos.mandonothing.com\r\n'));
    assert.ok(unfolded.includes('UID:multileg-trip-ics-export-dinner-osaka-a2a@eigos.mandonothing.com\r\n'));
    assert.ok(!unfolded.includes('canceled-side-trip'), 'Canceled leg must not appear in ICS export');
    assert.ok(unfolded.includes('TRANSP:TRANSPARENT\r\n'), 'Hotel stays should be TRANSP:TRANSPARENT');
    assert.ok(unfolded.includes('TRANSP:OPAQUE\r\n'), 'Timed legs should be TRANSP:OPAQUE');
    assert.ok(!unfolded.includes(principal.owner), 'ICS must never embed owner identifiers / PII');

    // Direct pure helper matches Ontology Function output byte-for-byte
    const storedTrip = multiLegTripRecordSchema.parse((await graph.read(tripRef)).properties);
    const pureIcs = buildMultiLegTripIcs(storedTrip, fixedStamp);
    assert.equal(pureIcs.icsContent, export1.icsContent);
  } finally {
    await f.close();
  }
});

test('member-scoped Ontology execution, strict single-owner RLS isolation, /mcp describe_ontology & AgentCard discovery', async () => {
  const f = await fixture();
  const role = 'vm_multileg_' + randomUUID().replaceAll('-', '').slice(0, 18);
  let rlsDb: Database | undefined;
  try {
    // 1. Account resource set matches published businessGrants 1-to-1
    const matchedGrants = businessGrants(f.model).filter((g) => multiLegTripAccountResources.has(g.resource));
    assert.equal(matchedGrants.length, multiLegTripAccountResources.size);

    // 2. Provision two distinct Beta member accounts (User A and User B) and sync member grants
    const accounts = new Accounts(f.db, 'open');
    const ownerA = digest('member-multileg-user-a');
    const ownerB = digest('member-multileg-user-b');
    await accounts.provision(ownerA, emailDigest('alice-trip@example.test'));
    await accounts.approve(ownerA);
    await accounts.provision(ownerB, emailDigest('bob-trip@example.test'));
    await accounts.approve(ownerB);

    await syncAccountGrants(f.db, f.model);
    await syncMultiLegTripAccountGrants(f.db, f.model);

    // 3. Enable active PostgreSQL owner RLS with restricted non-BYPASSRLS runtime role
    await f.db.query(`CREATE ROLE "${role}" LOGIN PASSWORD 'synthetic-mlt-pw' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
    await f.db.transaction((client) => grantVmRuntime(f.db, role, client));
    await installOwnerIsolation(f.db);

    const url = new URL(process.env.EIGOS_TEST_DATABASE_URL!);
    url.username = role;
    url.password = 'synthetic-mlt-pw';
    const db = (rlsDb = new Database(url.href, f.schema, f.db.runtimeId, url.href, true));
    await assertOwnerIsolation(db);

    const principalA = { owner: ownerA, scopes: ['tasks:read', 'tasks:write'], memberAccess: true as const };
    const principalB = { owner: ownerB, scopes: ['tasks:read', 'tasks:write'], memberAccess: true as const };

    // 4. Member User A discovers MultiLegTrip in describe_ontology and creates/simulates/exports via memberAccess under active RLS
    const memberCapabilities = createCapabilities(db, f.source);
    const accessA = await db.withOwner(ownerA, () => Access.load(db, principalA));
    const describedA = accessA.describe(f.model, true);
    const indexA = ontologyIndex(f.model, describedA);
    assert.ok(indexA.catalogue.object?.includes(multiLegTripType));
    assert.ok(indexA.catalogue.object?.includes(multiLegTripStatusLogType));
    for (const action of Object.values(multiLegTripActions)) {
      assert.ok(indexA.catalogue.action?.includes(action), `Member describe_ontology missing action ${action}`);
    }
    for (const fn of [
      multiLegTripFunctionNames.validate,
      multiLegTripFunctionNames.simulateDelay,
      multiLegTripFunctionNames.exportIcs,
      multiLegTripFunctionNames.buildHandoffs,
    ]) {
      assert.ok(indexA.catalogue.function?.includes(fn), `Member describe_ontology missing function ${fn}`);
    }
    const discovered = discoverOntology(f.model, describedA, { query: 'MultiLegTrip' });
    assert.ok(discovered.resources.some((r) => r.kind === 'object' && r.apiName === multiLegTripType));

    // User A creates a trip using memberAccess under active RLS
    const tripInputA = tokyoOsakaTokyoTripInput('trip-alice-private');
    const tripRefA = await db.withOwner(ownerA, () =>
      memberCapabilities.actions.apply(
        accessA,
        f.model,
        multiLegTripActions.create,
        tripInputA,
        'member-a-create-trip',
      ),
    );
    assert.deepEqual(tripRefA, { type: multiLegTripType, id: 'trip-alice-private' });

    const validatedA = await db.withOwner(ownerA, async () => {
      const graphA = new Objects(db, f.model, accessA);
      const readTrip = await graphA.read(tripRefA);
      assert.equal(readTrip.properties.title, tripInputA.title);
      return validateMultiLegTripResultSchema.parse(
        await memberCapabilities.functions.invoke(
          f.model,
          multiLegTripFunctionNames.validate,
          { trip: tripRefA },
          { principal: principalA, objects: graphA, signal: AbortSignal.timeout(5000) },
        ),
      );
    });
    assert.equal(validatedA.valid, true);

    // Verify ProcessLog recorded the initial active status transition for User A
    const statusLogsA = await db.withOwner(ownerA, () =>
      new Objects(db, f.model, accessA).follow(tripRefA, 'statusLogs'),
    );
    assert.equal(statusLogsA.length, 1);
    assert.equal(statusLogsA[0]!.properties.newState, 'active');

    // 5. Strict single-owner isolation: Member User B CANNOT read, query, validate, export, or mutate User A's trip!
    const accessB = await db.withOwner(ownerB, () => Access.load(db, principalB));
    await db.withOwner(ownerB, async () => {
      const graphB = new Objects(db, f.model, accessB);
      const queriedB = await graphB.query({ type: multiLegTripType });
      assert.equal(queriedB.items.length, 0, 'User B must see zero MultiLegTrip objects owned by User A');

      await assert.rejects(graphB.read(tripRefA), NotFound);
      await assert.rejects(
        memberCapabilities.functions.invoke(
          f.model,
          multiLegTripFunctionNames.validate,
          { trip: tripRefA },
          { principal: principalB, objects: graphB, signal: AbortSignal.timeout(5000) },
        ),
        NotFound,
      );
      await assert.rejects(
        memberCapabilities.functions.invoke(
          f.model,
          multiLegTripFunctionNames.exportIcs,
          { trip: tripRefA },
          { principal: principalB, objects: graphB, signal: AbortSignal.timeout(5000) },
        ),
        NotFound,
      );
      await assert.rejects(
        memberCapabilities.actions.apply(
          accessB,
          f.model,
          multiLegTripActions.cancel,
          { trip: tripRefA, reason: 'Cross-owner attempt' },
          'member-b-cross-owner-cancel',
        ),
        NotFound,
      );
      await assert.rejects(
        memberCapabilities.actions.apply(
          accessB,
          f.model,
          multiLegTripActions.upsertLeg,
          {
            trip: tripRefA,
            leg: {
              legId: 'injected-leg',
              kind: 'activity',
              title: 'Cross-owner injection',
              city: 'Tokyo',
              startAt: '2027-05-12T08:00:00+09:00',
              endAt: '2027-05-12T09:00:00+09:00',
            },
          },
          'member-b-cross-owner-upsert',
        ),
        NotFound,
      );
    });

    // 6. A2A AgentCard advertises `multiLegTripPlanning` automatically
    const card = eigosAgentCard('https://eigos.example');
    const multiLegSkill = card.skills.find((skill) => skill.id === 'multiLegTripPlanning');
    assert.ok(multiLegSkill, `Expected multiLegTripPlanning in AgentCard skills: ${card.skills.map((s) => s.id).join(', ')}`);
    assert.equal(multiLegSkill.name, 'Multi-Leg Trip Planner');
    assert.ok(multiLegSkill.description.includes('.ics'));
  } finally {
    await rlsDb?.close();
    await f.db.query(`DROP OWNED BY "${role}" CASCADE`).catch(() => {});
    await f.db.query(`DROP ROLE IF EXISTS "${role}"`).catch(() => {});
    await f.close();
  }
});
