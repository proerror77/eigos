import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { diningReservationData, diningReservationReadResult } from '../packages/ontology/dining-reservations.js';
import { restaurantVenueType, restaurantVisitLink, restaurantVisitType } from '../packages/ontology/restaurant-services.js';
import { Objects } from '../packages/runtime/objects.js';
import { fixture, principal } from './fixture.js';
import { startDiningTestMerchant } from './dining-web-fixture.js';

const iso = () => new Date().toISOString();

test('a lost web confirmation and cancellation reconcile the original test order via NetTableReservation without repeating form submission', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'eigos-dining-web-test-'));
  const merchant = await startDiningTestMerchant();
  const diningWeb = join(directory, 'connection.json'), timeZone = 'Asia/Singapore';
  const terms = {
    restaurant: 'Fixture Dining Bar', city: 'Singapore', time: '19:00', partySize: 2,
    date: new Intl.DateTimeFormat('sv-SE', { dateStyle: 'short', timeZone }).format(new Date(Date.now() + 86400000)),
  };
  const contact = { name: 'Synthetic Guest', phone: 'relay-5821' };
  let active: Awaited<ReturnType<typeof fixture>> | undefined;
  try {
    await writeFile(diningWeb, JSON.stringify({
      owner: principal.owner, restaurant: terms.restaurant, city: terms.city, timeZone, sandboxOrigin: merchant.origin,
    }), { mode: 0o600 });
    const f = active = await fixture(undefined, undefined, undefined, undefined, { diningWeb }, {}, { sandbox: true });
    const apply = (action: string, input: Record<string, unknown>, requestId: string) =>
      f.capabilities.actions.apply(f.access, f.model, action, input, requestId);
    const objects = new Objects(f.db, f.model, f.access);
    const now = iso(), later = new Date(Date.now() + 300000).toISOString();
    const venue = { type: restaurantVenueType, id: 'a'.repeat(64) };
    const visit = { type: restaurantVisitType, id: 'b'.repeat(64) };
    await objects.create(venue, {
      id: venue.id, provider: 'Amap', nativeId: 'amap-venue-1', name: terms.restaurant, city: terms.city,
      observedAt: now, evidence: 'provider_mock',
    });
    await objects.create(visit, {
      id: visit.id, name: terms.restaurant, date: terms.date, partySize: terms.partySize, channel: 'official_web',
      status: 'observed', evidence: 'live_readonly', availableTimes: [terms.time], observedAt: now, expiresAt: later,
    });
    await objects.link({ type: restaurantVisitLink, from: visit, to: venue });

    const reservation = await apply('PrepareDiningTestReservation', { ...terms, visit }, 'prepare');
    const read = async () => diningReservationData.parse((await objects.read(reservation)).properties);
    const offered = await read();
    assert.equal(offered.state, 'offered');
    assert.equal(offered.restaurant, terms.restaurant);
    assert.equal(offered.city, terms.city);
    assert.equal(offered.date, terms.date);
    assert.equal(offered.time, terms.time);
    assert.equal(offered.partySize, terms.partySize);
    assert.deepEqual(offered.receipts, []);
    assert(offered.expiresAt);
    assert.deepEqual((await objects.follow(reservation, 'venue'))[0]?.ref, venue);
    assert.deepEqual((await objects.follow(reservation, 'visit'))[0]?.ref, visit);

    const resolveNet = (action: string, fields: Record<string, unknown> = {}) => f.capabilities.actions.resolve(f.access, f.model, {
      interface: { type: 'NetTableReservation', action, object: reservation }, input: { commitment: reservation, ...fields },
    });
    const badConfirm = resolveNet('confirm', { approval: { termsDigest: '0'.repeat(64), approvedAt: iso() }, contact });
    await assert.rejects(apply(badConfirm.action, badConfirm.input, 'wrong-digest'), /current exact dining reservation terms/);
    await assert.rejects(apply('RefreshDiningTestReservation', { reservation }, 'before-submit'), /no original submission/);

    const confirmCall = resolveNet('confirm', { approval: { termsDigest: offered.termsDigest, approvedAt: iso() }, contact });
    assert.equal(confirmCall.action, 'SubmitDiningTestReservation');

    merchant.flags.formUnavailable = true;
    await assert.rejects(apply(confirmCall.action, confirmCall.input, 'first-submit'), /form is unavailable/);
    assert.equal(merchant.submissions, 0);
    assert.equal((await read()).state, 'offered');
    await assert.rejects(apply('RefreshDiningTestReservation', { reservation }, 'after-unavailable-form'), /no original submission/);

    merchant.flags.formUnavailable = false;
    merchant.flags.hideOrder = true;
    assert.deepEqual(await apply(confirmCall.action, confirmCall.input, 'first-submit'), reservation);
    assert.equal(merchant.submissions, 1);
    assert.equal(merchant.lostReplies, 1);
    assert.deepEqual(merchant.lookups, [reservation.id]);
    assert.equal((await read()).state, 'unknown');
    assert.deepEqual((await read()).receipts, []);

    // Same Action request returns its prior result. A new request ID still refers to the same external operation.
    await apply(confirmCall.action, confirmCall.input, 'first-submit');
    merchant.flags.hideOrder = false;
    merchant.flags.mismatched = true;
    await apply(confirmCall.action, confirmCall.input, 'new-submit-request');
    assert.equal(merchant.submissions, 1);
    assert.equal((await read()).state, 'unknown');

    merchant.flags.mismatched = false;
    const reconcileCall = resolveNet('reconcile');
    assert.equal(reconcileCall.action, 'RefreshDiningTestReservation');
    await Promise.all([
      apply(reconcileCall.action, reconcileCall.input, 'original-readback'),
      apply(confirmCall.action, confirmCall.input, 'concurrent-submit'),
    ]);
    const confirmed = await read();
    assert.equal(confirmed.state, 'confirmed');
    assert.equal(confirmed.bookingId, merchant.orders[0]!.bookingId);
    assert.equal(confirmed.verifiedBy, 'original-order-lookup');
    assert.equal(confirmed.receipts.length, 1);
    assert.deepEqual(confirmed.receipts[0], {
      step: 'confirm', merchantRef: merchant.orders[0]!.bookingId, termsDigest: offered.termsDigest,
      observedAt: confirmed.receipts[0]?.observedAt, evidence: 'synthetic',
    });
    assert.equal(merchant.submissions, 1);
    assert.equal(merchant.orders.length, 1);
    assert(merchant.lookups.length >= 3 && merchant.lookups.every(id => id === reservation.id));
    const technical = (await f.db.query(
      `SELECT state, result FROM ${f.schema}.external_operations WHERE owner=$1 AND operation_key=$2`,
      [principal.owner, reservation.id],
    )).rows;
    assert.equal(technical.length, 1);
    assert.equal(technical[0]!.state, 'confirmed');
    assert.equal(technical[0]!.result.bookingId, merchant.orders[0]!.bookingId);

    // Cancel via NetTableReservation.cancel with a lost reply and reconcile via NetTableReservation.reconcile.
    const cancelCall = resolveNet('cancel', { reason: 'guest plans changed' });
    assert.equal(cancelCall.action, 'CancelDiningTestReservation');
    merchant.flags.loseCancelReply = true;
    merchant.flags.hideCancel = true;
    assert.deepEqual(await apply(cancelCall.action, cancelCall.input, 'first-cancel'), reservation);
    assert.equal(merchant.cancellations, 1);
    assert.equal(merchant.lostCancelReplies, 1);
    assert.equal((await read()).state, 'unknown');

    merchant.flags.hideCancel = false;
    await apply(reconcileCall.action, reconcileCall.input, 'reconcile-cancel');
    await apply(cancelCall.action, cancelCall.input, 'duplicate-cancel');
    assert.equal(merchant.cancellations, 1);
    const view = diningReservationReadResult.parse(await f.capabilities.functions.invoke(
      f.model, 'readDiningReservation', { reservation },
      { principal, objects, signal: AbortSignal.timeout(10000) },
    ));
    assert.equal(view.state, 'canceled');
    assert.equal(view.receipts.length, 2);
    assert.equal(view.receipts[1]?.step, 'cancel');
    assert.equal(view.receipts[1]?.merchantRef, merchant.orders[0]!.bookingId);
    assert.equal(view.receipts[1]?.termsDigest, offered.termsDigest);
    assert.deepEqual(view.venue, venue);
    assert.deepEqual(view.visit, visit);
    assert(!JSON.stringify(view).includes(contact.phone));

    const logs = (await objects.follow(reservation, 'stateLogs'))
      .map(({ properties: { newState, action } }) => [newState, action]);
    assert.equal(logs.length, 5);
    assert.deepEqual(logs.slice(0, 2), [
      ['offered', 'PrepareDiningTestReservation'],
      ['unknown', 'SubmitDiningTestReservation'],
    ]);
    assert.equal(logs[2]![0], 'confirmed');
    assert(logs[2]![1] === 'RefreshDiningTestReservation' || logs[2]![1] === 'SubmitDiningTestReservation');
    assert.deepEqual(logs.slice(3), [
      ['unknown', 'CancelDiningTestReservation'],
      ['canceled', 'RefreshDiningTestReservation'],
    ]);
  } finally {
    await active?.close();
    await merchant.close();
    await rm(directory, { recursive: true, force: true });
  }
});
