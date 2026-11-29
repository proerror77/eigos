import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { businessDefinition } from '../packages/ontology/definition.js';
import { diningReservationRef, diningReservationType } from '../packages/ontology/dining-reservations.js';
import { merchantAgentBookingType } from '../packages/ontology/merchant-agents.js';
import { Ontology } from '../packages/ontology/model.js';
import { networkContract } from '../packages/ontology/network-contract.js';
import type { OntologyDocument } from '../packages/ontology/schema.js';
import { json } from '../packages/ontology/service-contracts.js';

const reservation = { type: diningReservationType, id: 'a'.repeat(64) };
const offer = { type: merchantAgentBookingType, id: 'nx-offer-8841' };
const approval = { termsDigest: 'b'.repeat(64), approvedAt: '2026-11-17T10:02:00+08:00' };
const contact = { name: '王', phone: 'relay-5821' };

type Gap = 'terms' | 'state' | 'cancel' | 'approval';
/** Mutates the published businessDefinition to re-introduce one contract gap and prove publication rejects it. */
function diningWithGap(gap: Gap): OntologyDocument {
  const body = structuredClone(businessDefinition);
  const type = body.objectTypes.find(object => object.apiName === diningReservationType)!;
  if (gap === 'terms') {
    delete type.properties.termsDigest;
  }
  if (gap === 'state') {
    type.properties.state = { description: 'Legacy state', required: true, schema: json(z.enum(['prepared', 'unknown', 'confirmed'])) };
  }
  if (gap === 'cancel') {
    delete type.interfaces.NetTableReservation!.actions.cancel;
  }
  if (gap === 'approval') {
    body.actionTypes.find(action => action.apiName === 'SubmitDiningTestReservation')!.parameters = json(diningReservationRef);
    delete type.interfaces.NetTableReservation!.actions.confirm!.parameters.approval;
    delete type.interfaces.NetTableReservation!.actions.confirm!.parameters.contact;
  }
  return body;
}

test('published DiningReservation natively implements NetTableReservation with all four gaps closed', () => {
  const failures: Record<Gap, RegExp> = {
    terms: /Invalid property mapping DiningReservation\.termsDigest$/,
    state: /Invalid property mapping DiningReservation\.state$/,
    cancel: /Missing action mapping DiningReservation\.cancel$/,
    approval: /Incompatible action parameters$/,
  };
  for (const [gap, failure] of Object.entries(failures)) {
    assert.throws(() => new Ontology(diningWithGap(gap as Gap)), failure, gap);
  }
  const model = new Ontology(businessDefinition);
  assert.equal(networkContract.version, '2');
  assert.equal(model.interfaces.has('NetHotelStay'), true);
  assert.equal(model.interfaces.has('NetRideCommitment'), true);
  assert.equal(model.implements(diningReservationType, 'NetCommitment'), true);
  assert.equal(model.implements(diningReservationType, 'NetTableReservation'), true);
  assert.deepEqual(
    model.resolveAction(reservation, 'NetTableReservation', 'confirm', { commitment: reservation, approval, contact }),
    { action: 'SubmitDiningTestReservation', input: { reservation, approval, contact } },
  );
  assert.deepEqual(
    model.resolveAction(reservation, 'NetTableReservation', 'cancel', { commitment: reservation, reason: 'Plans changed' }),
    { action: 'CancelDiningTestReservation', input: { reservation, reason: 'Plans changed' } },
  );
  assert.deepEqual(
    model.resolveAction(reservation, 'NetTableReservation', 'reconcile', { commitment: reservation }),
    { action: 'RefreshDiningTestReservation', input: { reservation } },
  );
  assert.throws(
    () => model.resolveAction(reservation, 'NetTableReservation', 'hold', { commitment: reservation }),
    /Interface action is unavailable/,
  );
});

test('published MerchantAgentBooking implements NetTableReservation alongside DiningReservation and TableCheckReservation', () => {
  const model = new Ontology(businessDefinition);
  assert.equal(model.implements(merchantAgentBookingType, 'NetTableReservation'), true);
  assert.deepEqual(
    model.resolveAction(offer, 'NetTableReservation', 'confirm', { commitment: offer, approval, contact }),
    { action: 'ConfirmMerchantAgentBooking', input: { booking: offer, approval, contact } },
  );
  assert.equal(
    model.resolveAction(offer, 'NetTableReservation', 'hold', { commitment: offer }).action,
    'HoldMerchantAgentBooking',
  );
  assert.equal(
    model.resolveAction(reservation, 'NetTableReservation', 'confirm', { commitment: reservation, approval, contact }).action,
    'SubmitDiningTestReservation',
  );
});

test('a commitment receipt claims a merchant signature only when it carries one', () => {
  const model = new Ontology(businessDefinition);
  const receipt = { step: 'confirm', merchantRef: 'NX-1121-0137', termsDigest: 'c'.repeat(64), observedAt: '2026-11-17T10:02:03+08:00' };
  const stored = (receipts: unknown[]) => ({
    id: offer.id,
    name: '南巷小馆',
    merchantAgentId: 'nanxiang',
    merchantAgentUrl: 'https://agent.nanxiang.example/a2a',
    state: 'confirmed',
    termsDigest: 'c'.repeat(64),
    receipts,
    restaurant: '南巷小馆',
    city: '上海',
    branch: '静安店',
    date: '2026-11-21',
    time: '19:00',
    partySize: 4,
  });
  assert.doesNotThrow(() => model.parseObject(offer, stored([{ ...receipt, evidence: 'merchant_signed', signature: 'eyJhbGciOiJFZERTQSJ9.e30.c2ln' }])));
  assert.throws(() => model.parseObject(offer, stored([{ ...receipt, evidence: 'merchant_signed' }])));
  assert.throws(() => model.parseObject(offer, stored([{ ...receipt, evidence: 'pa_reported', signature: 'eyJhbGciOiJFZERTQSJ9.e30.c2ln' }])));
});
